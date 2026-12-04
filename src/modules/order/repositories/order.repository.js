const { attachRequestLocks } = require("../../../shared/domain/order-request-lock");
const { ReturnModel } = require("../../returns/models/return.model");
const {
  ReferralCommissionLedgerModel,
  InfluencerProfileModel,
  InfluencerAccountModel,
} = require("../../referral/models/referral.model");
const { orderPresentation } = require("../../../shared/domain/order-presentation");
const { forwardDeliveryProgress, isForwardShipment } = require("../../../shared/domain/order-fulfillment");
const { knex, postgresPool } = require("../../../infrastructure/postgres/postgres-client");
const { v4: uuidv4 } = require("uuid");
const { OutboxRepository } = require("../../../infrastructure/postgres/outbox.repository");
const { PAYMENT_STATUS } = require("../../../shared/domain/commerce-constants");
const { DELIVERY_STATUS } = require("../../delivery/models/delivery.model");
const { UserModel } = require("../../user/models/user.model");
const { withTransientDatabaseRetry } = require("../../../shared/errors/database-error");
const {
  calculateInclusiveShippingTax,
  resolveShippingPolicy,
} = require("../../../shared/domain/seller-payout-rules");

class OrderRepository {
  constructor({ outboxRepository = new OutboxRepository() } = {}) {
    this.outboxRepository = outboxRepository;
  }

  jsonb(value, fallback = {}) {
    let normalized = value;
    if (normalized === undefined || normalized === null || normalized === "") {
      normalized = fallback;
    }
    if (typeof normalized === "string") {
      try {
        normalized = JSON.parse(normalized);
      } catch {
        normalized = fallback;
      }
    }
    return knex.raw("?::jsonb", [JSON.stringify(normalized)]);
  }

  async withCheckoutLocks(keys, callback) {
    const lockKeys = [...new Set((keys || []).filter(Boolean).map(String))].sort();
    return knex.transaction(async (trx) => {
      for (const key of lockKeys) {
        await trx.raw("SELECT pg_advisory_xact_lock(hashtext(?))", [`checkout:${key}`]);
      }
      return callback();
    });
  }

  async createOrder(payload, event) {
    const orderId = payload.id || uuidv4();
    const trx = await knex.transaction();

    try {
      const orderNumber = payload.orderNumber || this.generateOrderNumber();
      await trx("orders").insert({
        id: orderId,
        order_number: orderNumber,
        buyer_id: payload.buyerId,
        checkout_idempotency_key: payload.idempotencyKey || null,
        status: payload.status,
        payment_status: payload.paymentStatus || PAYMENT_STATUS.INITIATED,
        delivery_status: payload.deliveryStatus || null,
        currency: payload.currency,
        subtotal_amount: payload.subtotalAmount,
        discount_amount: payload.discountAmount,
        tax_amount: payload.taxAmount,
        total_amount: payload.totalAmount,
        shipping_fee_amount: payload.shippingFeeAmount || payload.deliveryChargeAmount || 0,
        shipping_address: this.jsonb(payload.shippingAddress),
        coupon_code: payload.couponCode || null,
        wallet_discount_amount: payload.walletDiscountAmount || 0,
        payable_amount: payload.payableAmount ?? payload.totalAmount,
        tax_breakup: this.jsonb(payload.taxBreakup),
        platform_fee_amount: payload.platformFeeAmount || 0,
        platform_fee_breakup: this.jsonb(payload.platformFeeBreakup, []),
        payment_provider: payload.paymentProvider || null,
        cod_charge_amount: payload.codChargeAmount || 0,
        metadata: this.jsonb(payload.metadata),
        created_by: payload.createdBy || payload.buyerId,
        updated_by: payload.updatedBy || payload.buyerId,
      });
      const items = payload.items.map((item) => {
        const returnPolicy = item.productSnapshot?.returnPolicy || item.productSnapshot?.commercialPolicy?.returnPolicy || {};
        const isNonReturnable = String(returnPolicy.type || "").toLowerCase() === "non_returnable";
        const returnable = isNonReturnable
          ? false
          : returnPolicy.returnable ?? returnPolicy.eligible ?? true;
        const returnWindowDays = returnable
          ? Math.max(Number((returnPolicy.returnWindowDays ?? returnPolicy.days ?? 7) || 7), 0)
          : 0;
        return {
        id: uuidv4(),
        order_id: orderId,
        product_id: item.productId,
        product_title: item.title || item.productTitle || null,
        product_slug: item.slug || item.productSlug || null,
        product_sku: item.sku || item.productSku || null,
        product_image: item.image || item.productImage || null,
        brand: item.brand || null,
        category: item.category || null,
        hsn_code: item.hsnCode || null,
        gst_rate: item.gstRate ?? null,
        variant_id: item.variantId || null,
        variant_sku: item.variantSku || null,
        variant_title: item.variantTitle || null,
        attributes: this.jsonb(item.attributes),
        seller_id: item.sellerId,
        organization_id: item.organizationId || null,
        store_id: item.storeId || null,
        warehouse_id: item.warehouseId || null,
        seller_snapshot: this.jsonb(item.sellerSnapshot || { sellerId: item.sellerId }),
        organization_snapshot: this.jsonb(item.organizationSnapshot || {
          organizationId: item.organizationId || null,
          sellerId: item.sellerId || null,
        }),
        quantity: item.quantity,
        unit_price: item.unitPrice,
        discount_amount: item.discountAmount || 0,
        tax_amount: item.taxAmount || 0,
        tax_breakup: this.jsonb(item.taxBreakup),
        platform_fee_amount: item.platformFeeAmount || 0,
        pricing_snapshot: this.jsonb(item.pricingSnapshot),
        product_snapshot: this.jsonb(item.productSnapshot),
        returnable,
        return_window_days: returnWindowDays,
        return_policy_snapshot: this.jsonb({
          ...returnPolicy,
          returnable,
          eligible: returnable,
          returnWindowDays,
          days: returnWindowDays,
          source: returnPolicy.source || "product_snapshot",
        }),
        payout_status: "pending",
        deal_id: item.dealId || null,
        deal_snapshot: this.jsonb(item.dealSnapshot),
        fulfillment_snapshot: this.jsonb(item.fulfillmentSnapshot),
        line_total: item.lineTotal,
        };
      });

      await trx("order_items").insert(items);
      await this.insertStatusHistory(trx, {
        orderId,
        fromStatus: null,
        toStatus: payload.status,
        actorId: payload.createdBy || payload.buyerId,
        actorRole: payload.actorRole || "buyer",
        reason: "order_created",
        metadata: {
          orderNumber,
          paymentStatus: payload.paymentStatus || PAYMENT_STATUS.INITIATED,
        },
      });

      if (event) {
        await this.outboxRepository.enqueue(trx, {
          ...event,
          aggregateId: orderId,
        });
      }

      await trx.commit();
      return { id: orderId, orderNumber, ...payload };
    } catch (error) {
      await trx.rollback();
      if (error?.code === "23505" && payload.idempotencyKey) {
        const existing = await this.findByBuyerIdempotencyKey(payload.buyerId, payload.idempotencyKey);
        if (existing) return existing;
      }
      throw error;
    }
  }

  async findByBuyerIdempotencyKey(buyerId, idempotencyKey) {
    if (!buyerId || !idempotencyKey) return null;
    const [order] = await knex("orders")
      .where("buyer_id", buyerId)
      .where("checkout_idempotency_key", idempotencyKey)
      .orderBy("created_at", "desc")
      .limit(1);
    if (!order) return null;
    return this.findByIdWithItems(order.id);
  }

  async findOrderNumbersByIds(orderIds = []) {
    const ids = [...new Set(orderIds.filter(Boolean).map(String))];
    if (!ids.length) return [];
    return knex("orders").select("id", "order_number").whereIn("id", ids);
  }

  async listPaymentReconciliationCandidates(limit = 100) {
    return knex("orders as o")
      .leftJoin(
        knex("payments").select("order_id", "status", "id")
          .distinctOn("order_id")
          .orderBy("order_id")
          .orderBy("created_at", "desc")
          .as("p"),
        "p.order_id", "o.id",
      )
      .select("o.*", "p.status as latest_payment_status", "p.id as latest_payment_id")
      .whereIn("o.status", ["pending_payment", "confirmed", "payment_failed"])
      .where((builder) => builder
        .whereIn("p.status", ["captured", "authorized"])
        .orWhereIn("o.payment_status", ["captured", "authorized"]))
      .orderBy("o.updated_at", "asc")
      .limit(Math.min(Math.max(Number(limit) || 100, 1), 500));
  }

  generateOrderNumber(date = new Date()) {
    // Keep the public reference compact while preserving the previous
    // generator's 40 bits of randomness. The database UUID remains the
    // canonical internal identifier.
    const datePart = date.toISOString().slice(2, 10).replace(/-/g, "");
    const randomHex = uuidv4().replace(/-/g, "").slice(0, 10);
    const randomPart = BigInt(`0x${randomHex}`)
      .toString(36)
      .toUpperCase()
      .padStart(8, "0");
    return `ORD-${datePart}-${randomPart}`;
  }

  async listOrdersByBuyer(buyerId, filters = {}) {
    return withTransientDatabaseRetry(async () => {
      const orders = await this.listOrders({ ...filters, buyerId });
      return this.attachOrderRelations(orders);
    }, { attempts: 3, delayMs: 150 });
  }

  async listOrdersBySeller(sellerId, productIds = null, filters = {}) {
    const values = [sellerId];
    const clauses = ["oi.seller_id = $1"];
    let index = 2;
    const productFilter = Array.isArray(productIds)
      ? `oi.product_id = ANY($${index++}::text[])`
      : "";
    if (Array.isArray(productIds)) values.push(productIds);
    if (productFilter) clauses.push(productFilter);
    if (filters.organizationId) {
      clauses.push(`oi.organization_id = $${index++}::uuid`);
      values.push(filters.organizationId);
    }
    this.applyOrderFilters(clauses, values, { ...filters, sellerId }, () => index++);
    const sortMap = {
      createdAt: "o.created_at",
      created_at: "o.created_at",
      order_number: "o.order_number",
      orderNumber: "o.order_number",
      total_amount: "o.total_amount",
      totalAmount: "o.total_amount",
      status: "o.status",
      payment_status: "o.payment_status",
      paymentStatus: "o.payment_status",
      delivery_status: "o.delivery_status",
      deliveryStatus: "o.delivery_status",
    };
    const sortColumn = sortMap[filters.sortBy] || sortMap.created_at;
    const sortDirection = filters.sortDir === "asc" || filters.sortOrder === "asc"
      ? "ASC"
      : "DESC";
    const limit = Number(filters.limit || 50);
    const offset = Number(filters.offset || 0);
    const fromSql = `FROM orders o
       INNER JOIN order_items oi ON oi.order_id = o.id
       WHERE ${clauses.join(" AND ")}`;
    const [countResult, rowsResult] = await Promise.all([
      postgresPool.query(
        `SELECT COUNT(DISTINCT o.id)::int AS total ${fromSql}`,
        values,
      ),
      postgresPool.query(
        `SELECT DISTINCT o.*
         ${fromSql}
         ORDER BY ${sortColumn} ${sortDirection} NULLS LAST, o.created_at DESC, o.id ASC
         LIMIT $${index++}
         OFFSET $${index}`,
        [...values, limit, offset],
      ),
    ]);
    return {
      items: await this.attachOrderRelations(rowsResult.rows),
      total: Number(countResult.rows?.[0]?.total || 0),
      limit,
      offset,
    };
  }

  async updateStatus(orderId, status, metadata = {}) {
    const trx = await knex.transaction();

    try {
      const [current] = await trx("orders").where("id", orderId).limit(1).forUpdate();
      if (!current) {
        await trx.commit();
        return null;
      }

      if (metadata.expectedStatuses && !metadata.expectedStatuses.includes(current.status)) {
        await trx.commit();
        return current;
      }
      const [order] = await trx("orders")
      .where("id", orderId)
        .update({
          status,
          payment_status: metadata.paymentStatus || current.payment_status,
          delivery_status: metadata.deliveryStatus || current.delivery_status,
          metadata: metadata.orderMetadata
            ? knex.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(metadata.orderMetadata)])
            : current.metadata,
          updated_by: metadata.actorId || current.updated_by,
          updated_at: knex.fn.now(),
        })
      .returning("*");

      await this.insertStatusHistory(trx, {
        orderId,
        fromStatus: current.status,
        toStatus: status,
        actorId: metadata.actorId || null,
        actorRole: metadata.actorRole || null,
        reason: metadata.reason || null,
        note: metadata.note || null,
        metadata: metadata.metadata || {},
      });

      await trx.commit();
      return order || null;
    } catch (error) {
      await trx.rollback();
      throw error;
    }
  }

  async findById(orderId) {
    const [order] = await knex("orders").where("id", orderId).limit(1);
    return order || null;
  }

  async findByIdWithItems(orderId) {
    return withTransientDatabaseRetry(async () => {
      const order = await this.findById(orderId);
      if (!order) return null;
      const [hydrated] = await this.attachOrderRelations([order], {
        includeTimeline: true,
        includeNotes: true,
      });
      return hydrated || null;
    }, { attempts: 3, delayMs: 150 });
  }

  async findItemsByOrderId(orderId) {
    const { rows } = await postgresPool.query(
      "SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC",
      [orderId],
    );
    return rows;
  }

  async listCancellationsByOrderId(orderId) {
    return this.optionalTableRows("order_cancellations", (query) =>
      query.where("order_id", orderId).orderBy("created_at", "desc"),
    );
  }

  async findByIdAndBuyer(orderId, buyerId) {
    const [order] = await knex("orders")
      .where({ id: orderId, buyer_id: buyerId })
      .limit(1);
    return order || null;
  }

  async deleteById(orderId) {
    return knex("orders").where("id", orderId).del();
  }

  async isSellerInOrder(orderId, sellerId) {
    const { rows } = await postgresPool.query(
      `SELECT 1
       FROM order_items
       WHERE order_id = $1 AND seller_id = $2
       LIMIT 1`,
      [orderId, sellerId],
    );
    return rows.length > 0;
  }

  async hasBuyerPurchasedProduct(buyerId, productId, orderId) {
    const item = await this.findReviewableOrderItem({ buyerId, productId, orderId });
    return Boolean(item);
  }

  async findReviewableOrderItem({ buyerId, productId, orderId, orderItemId = null }) {
    const order = await this.findByIdWithItems(orderId);
    if (!order || String(order.buyer_id) !== String(buyerId)) return null;

    const items = order.items || [];
    const matched = items.find((item) => {
      if (String(item.product_id || "") !== String(productId || "")) return false;
      if (orderItemId && String(item.id || "") !== String(orderItemId)) return false;
      return true;
    });

    if (!matched || !this.isOrderItemDelivered(order, matched)) return null;

    return {
      order_id: order.id,
      buyer_id: order.buyer_id,
      order_status: order.status,
      payment_status: order.payment_status,
      order_delivery_status: order.delivery_status,
      order_item_id: matched.id,
      product_id: matched.product_id,
      seller_id: matched.seller_id,
      organization_id: matched.organization_id,
      product_title: matched.product_title,
      product_image: matched.product_image,
      item_delivery_status: matched.delivery_status || null,
      item_delivered_at: matched.delivered_at || null,
    };
  }

  isOrderItemDelivered(order = {}, orderItem = {}) {
    const deliveredStatuses = ["delivered", "fulfilled", "completed", "delivered_verified"];
    if (
      orderItem.delivered_at ||
      deliveredStatuses.includes(String(orderItem.delivery_status || orderItem.deliveryStatus || "").toLowerCase())
    ) {
      return true;
    }

    const itemId = String(orderItem.id || "");
    const sellerId = String(orderItem.seller_id || orderItem.sellerId || "platform");
    const organizationId = String(orderItem.organization_id || orderItem.organizationId || "");
    const shipments = order.relations?.shipments || order.shipments || [];
    const forwardShipment = shipments.find((shipment) => {
      if (!this.isForwardShipment(shipment)) return false;
      if (!deliveredStatuses.includes(String(shipment.status || "").toLowerCase())) return false;

      const metadata = this.parseJson(shipment.metadata, {});
      const shipmentItemIds = Array.isArray(metadata.orderItemIds)
        ? metadata.orderItemIds.map(String)
        : [];
      if (shipmentItemIds.length) return shipmentItemIds.includes(itemId);

      return String(shipment.seller_id || shipment.sellerId || "platform") === sellerId &&
        (!organizationId ||
          String(
            shipment.organization_id ||
              shipment.organizationId ||
              metadata.organizationId ||
              "",
          ) === organizationId);
    });

    if (forwardShipment) return true;

    return deliveredStatuses.includes(String(order.status || "").toLowerCase()) ||
      deliveredStatuses.includes(String(order.delivery_status || order.deliveryStatus || "").toLowerCase());
  }

  async hasNonCancellableShipment(orderId) {
    const rows = await this.optionalTableRows("shipments", (query) => query
      .where("order_id", orderId)
      .whereNotIn("status", ["initiated", "manifested", "cancelled", "failed"])
      .limit(1));
    return rows.length > 0;
  }

  advanceShipmentStatus(currentStatus, requestedStatus) {
    if (!requestedStatus) return currentStatus || "initiated";
    if (!currentStatus) return requestedStatus;
    if (currentStatus === "delivered") return "delivered";
    const rank = new Map([
      ["initiated", 1],
      ["manifested", 2],
      ["picked_up", 3],
      ["in_transit", 4],
      ["out_for_delivery", 5],
      ["delivered", 6],
    ]);
    return (rank.get(requestedStatus) || 0) >= (rank.get(currentStatus) || 0)
      ? requestedStatus
      : currentStatus;
  }

  async createShipment(payload = {}) {
    if (!payload.orderId || !payload.sellerId) return null;

    const trx = await knex.transaction();
    try {
      const organizationId = payload.organizationId ||
        payload.organization_id ||
        payload.metadata?.organizationId ||
        null;
      const [existing] = await trx("shipments")
        .where("order_id", payload.orderId)
        .where("seller_id", String(payload.sellerId))
        .where((builder) => {
          builder.where("direction", "forward").orWhereNull("direction");
        })
        .where((builder) => {
          if (organizationId) {
            builder.whereRaw("metadata->>'organizationId' = ?", [String(organizationId)]);
          } else {
            builder.whereRaw("COALESCE(metadata->>'organizationId', '') = ''");
          }
        })
        .orderBy("created_at", "desc")
        .limit(1)
        .forUpdate();

      const requestedStatus = payload.status || "initiated";
      const trackingNumber = payload.trackingNumber || payload.awbNumber || null;
      const courierName = payload.carrierName || payload.courierName || payload.provider || null;
      const now = new Date();

      if (existing) {
        const nextStatus = this.advanceShipmentStatus(existing.status, requestedStatus);
        const shouldWriteEvent = nextStatus !== existing.status;
        const [updated] = await trx("shipments")
          .where("id", existing.id)
          .update({
            status: nextStatus,
            organization_id: organizationId || existing.organization_id || null,
            delivered_at: nextStatus === "delivered" ? existing.delivered_at || now : existing.delivered_at,
            provider: payload.provider || existing.provider || "manual",
            courier_name: courierName || existing.courier_name,
            awb_number: trackingNumber || existing.awb_number,
            tracking_number: trackingNumber || existing.tracking_number,
            ship_to_snapshot: payload.shipToSnapshot || existing.ship_to_snapshot || {},
            package_snapshot: payload.packageSnapshot
              ? knex.raw("COALESCE(package_snapshot, '{}'::jsonb) || ?::jsonb", [JSON.stringify(payload.packageSnapshot)])
              : existing.package_snapshot || {},
            metadata: knex.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [
              JSON.stringify({
                ...(payload.metadata || {}),
                ...(payload.carrierUrl ? { carrierUrl: payload.carrierUrl } : {}),
              }),
            ]),
            updated_by: payload.updatedBy || payload.createdBy || existing.updated_by,
            updated_at: knex.fn.now(),
          })
          .returning("*");

        if (shouldWriteEvent) {
          await trx("shipment_tracking_events").insert({
            id: uuidv4(),
            shipment_id: existing.id,
            order_id: payload.orderId,
            status: nextStatus,
            event_time: payload.eventTime || now,
            location: payload.location || null,
            note: payload.note || `Order moved to ${payload.orderStatus || nextStatus}`,
            source: payload.source || "order_status_sync",
            raw_payload: payload.rawPayload || {},
            actor_id: payload.createdBy || payload.updatedBy || null,
            idempotency_key: payload.idempotencyKey
              ? `${payload.idempotencyKey}:${nextStatus}`
              : null,
          }).catch((error) => {
            if (!String(error?.message || "").includes("duplicate")) throw error;
          });
        }

        await trx.commit();
        return updated || null;
      }

      const id = uuidv4();
      const [row] = await trx("shipments")
        .insert({
          id,
          order_id: payload.orderId,
          seller_id: String(payload.sellerId),
          organization_id: organizationId || null,
          provider: payload.provider || "manual",
          courier_name: courierName,
          awb_number: trackingNumber,
          tracking_number: trackingNumber,
          status: requestedStatus,
          shipping_mode: payload.shippingMode || "standard",
          cod: Boolean(payload.cod),
          package_snapshot: payload.packageSnapshot || {},
          pickup_address_snapshot: payload.pickupAddressSnapshot || {},
          ship_to_snapshot: payload.shipToSnapshot || {},
          rate_snapshot: payload.rateSnapshot || {},
          label_data: payload.labelData || {},
          shipment_type: payload.shipmentType || "forward",
          direction: payload.direction || "forward",
          return_id: payload.returnId || null,
          deal_id: payload.dealId || null,
          fulfillment_model: payload.fulfillmentModel || null,
          delivery_proof_snapshot: payload.deliveryProofSnapshot || {},
          delivered_at: requestedStatus === "delivered" ? now : null,
          manifest_id: payload.manifestId || null,
          expected_delivery_at: payload.expectedDeliveryAt || null,
          idempotency_key: payload.idempotencyKey || null,
          metadata: {
            ...(payload.metadata || {}),
            organizationId: organizationId || payload.metadata?.organizationId || null,
            ...(payload.carrierUrl ? { carrierUrl: payload.carrierUrl } : {}),
          },
          created_by: payload.createdBy || null,
          updated_by: payload.updatedBy || payload.createdBy || null,
          created_at: now,
          updated_at: now,
        })
        .returning("*");

      await trx("shipment_tracking_events").insert({
        id: uuidv4(),
        shipment_id: id,
        order_id: payload.orderId,
        status: requestedStatus,
        event_time: payload.eventTime || now,
        location: payload.location || null,
        note: payload.note || `Shipment created from order ${payload.orderStatus || requestedStatus}`,
        source: payload.source || "order_status_sync",
        raw_payload: payload.rawPayload || {},
        actor_id: payload.createdBy || null,
        idempotency_key: payload.idempotencyKey ? `${payload.idempotencyKey}:${requestedStatus}` : null,
      }).catch((error) => {
        if (!String(error?.message || "").includes("duplicate")) throw error;
      });

      await trx.commit();
      return row || null;
    } catch (error) {
      await trx.rollback();
      throw error;
    }
  }

  async findLatestPaymentByOrderId(orderId) {
    const [payment] = await knex("payments")
      .where("order_id", orderId)
      .orderBy("created_at", "desc")
      .limit(1);
    return payment || null;
  }

  async findRefundablePaymentByOrderId(orderId) {
    const [payment] = await knex("payments")
      .where("order_id", orderId)
      .whereIn("status", ["captured", "paid", "approved", "authorized", "completed"])
      .orderByRaw("CASE WHEN provider = 'razorpay' AND provider_payment_id IS NOT NULL THEN 0 ELSE 1 END")
      .orderBy("created_at", "desc")
      .limit(1);
    return payment || this.findLatestPaymentByOrderId(orderId);
  }

  async updatePaymentsForOrderCancellation(orderId, payload = {}) {
    const trx = await knex.transaction();

    try {
      const payments = await trx("payments")
        .where("order_id", orderId)
        .whereNotIn("status", [PAYMENT_STATUS.REFUNDED, PAYMENT_STATUS.CANCELLED])
        .forUpdate();

      if (!payments.length) {
        await trx.commit();
        return [];
      }

      const updated = [];
      for (const payment of payments) {
        const metadata = {
          ...(typeof payment.metadata === "object" && payment.metadata ? payment.metadata : {}),
          cancellation: payload.metadata || {},
        };
        const [row] = await trx("payments")
          .where("id", payment.id)
          .update({
            status: payload.status || payment.status,
            metadata: knex.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(metadata)]),
            failed_reason: payload.failedReason || payment.failed_reason,
            updated_at: knex.fn.now(),
          })
          .returning("*");
        if (row) updated.push(row);
      }

      await trx.commit();
      return updated;
    } catch (error) {
      await trx.rollback();
      throw error;
    }
  }

  async updatePaymentsForOrderReturnRefund(orderId, payload = {}) {
    const trx = await knex.transaction();

    try {
      const payments = await trx("payments")
        .where("order_id", orderId)
        .whereNotIn("status", [PAYMENT_STATUS.CANCELLED, PAYMENT_STATUS.FAILED])
        .forUpdate();

      if (!payments.length) {
        await trx.commit();
        return [];
      }

      const updated = [];
      for (const payment of payments) {
        const existingMetadata = typeof payment.metadata === "object" && payment.metadata
          ? payment.metadata
          : {};
        const refundMetadata = payload.metadata || {};
        const [row] = await trx("payments")
          .where("id", payment.id)
          .update({
            status: payload.status || payment.status,
            metadata: knex.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [
              JSON.stringify({
                ...existingMetadata,
                returnRefund: {
                  ...(existingMetadata.returnRefund || {}),
                  ...refundMetadata,
                },
              }),
            ]),
            updated_at: knex.fn.now(),
          })
          .returning("*");
        if (row) updated.push(row);
      }

      await trx.commit();
      return updated;
    } catch (error) {
      await trx.rollback();
      throw error;
    }
  }

  applyOrderFilters(clauses, values, filters = {}, nextIndex) {
    const {
      status = null,
      paymentStatus = null,
      paymentProvider = null,
      deliveryStatus = null,
      buyerId = null,
      organizationId = null,
      fromDate = null,
      toDate = null,
      search = null,
    } = filters;

    if (status) {
      clauses.push(`o.status = $${nextIndex()}`);
      values.push(status);
    }
    if (paymentStatus) {
      clauses.push(`o.payment_status = $${nextIndex()}`);
      values.push(paymentStatus);
    }
    if (paymentProvider) {
      clauses.push(`o.payment_provider = $${nextIndex()}`);
      values.push(paymentProvider);
    }
    if (deliveryStatus) {
      const statusParameter = `$${nextIndex()}`;
      values.push(deliveryStatus);
      // The list row exposes the order-level delivery_status. Filtering by
      // existence of a shipment with this status can include a partially
      // delivered order (for example, one delivered shipment plus pending
      // items) in the Delivered results. Keep the filter consistent with the
      // status shown on the order row.
      if (deliveryStatus === "initiated") {
        // Automatic packages can exist before orders.delivery_status is updated.
        // Initiated is shown only while no forward package has progressed.
        const forwardPackage = `s.order_id = o.id
          AND COALESCE(s.direction, 'forward') <> 'reverse'
          AND COALESCE(s.shipment_type, 'forward') NOT IN ('return', 'reverse', 'rto')`;
        clauses.push(`(
          EXISTS (
            SELECT 1 FROM shipments s
            WHERE ${forwardPackage} AND s.status = ${statusParameter}
          )
          AND NOT EXISTS (
            SELECT 1 FROM shipments s
            WHERE ${forwardPackage}
              AND s.status IN ('manifested', 'picked_up', 'in_transit',
                'out_for_delivery', 'delivered', 'failed', 'rto', 'lost', 'damaged')
          )
        )`);
      } else {
        clauses.push(`o.delivery_status = ${statusParameter}`);
      }
    }
    if (buyerId) {
      clauses.push(`o.buyer_id = $${nextIndex()}`);
      values.push(buyerId);
    }
    if (organizationId && !filters.sellerId) {
      clauses.push(`EXISTS (
        SELECT 1
        FROM order_items oi_org
        WHERE oi_org.order_id = o.id
          AND oi_org.organization_id = $${nextIndex()}::uuid
      )`);
      values.push(organizationId);
    }
    if (fromDate) {
      clauses.push(`o.created_at >= $${nextIndex()}`);
      values.push(fromDate);
    }
    if (toDate) {
      const exclusiveToDate = /^\d{4}-\d{2}-\d{2}$/.test(String(toDate))
        ? new Date(`${toDate}T00:00:00.000Z`).getTime() + 24 * 60 * 60 * 1000
        : null;
      clauses.push(`o.created_at ${exclusiveToDate ? "<" : "<="} $${nextIndex()}`);
      values.push(exclusiveToDate ? new Date(exclusiveToDate).toISOString() : toDate);
    }
    if (search) {
      const placeholder = nextIndex();
      clauses.push(`(o.order_number ILIKE $${placeholder} OR o.id::text ILIKE $${placeholder})`);
      values.push(`%${search}%`);
    }
  }

  async listOrders(filters = {}) {
    const values = [];
    const clauses = [];
    let index = 1;

    if (filters.sellerId) {
      clauses.push(`EXISTS (
        SELECT 1
        FROM order_items oi
        WHERE oi.order_id = o.id
          AND oi.seller_id = $${index++}
          ${filters.organizationId ? `AND oi.organization_id = $${index++}::uuid` : ""}
      )`);
      values.push(filters.sellerId);
      if (filters.organizationId) values.push(filters.organizationId);
    }
    this.applyOrderFilters(clauses, values, filters, () => index++);

    const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    values.push(Number(filters.limit || 50), Number(filters.offset || 0));

    const { rows } = await postgresPool.query(
      `SELECT o.*
       FROM orders o
       ${whereSql}
       ORDER BY o.created_at DESC
       LIMIT $${index++}
       OFFSET $${index}`,
      values,
    );
    return rows;
  }

  async listOrdersForAdmin(filters = {}) {
    const values = [];
    const clauses = [];
    let index = 1;

    if (filters.sellerId) {
      clauses.push(`EXISTS (
        SELECT 1
        FROM order_items oi
        WHERE oi.order_id = o.id
          AND oi.seller_id = $${index++}
          ${filters.organizationId ? `AND oi.organization_id = $${index++}::uuid` : ""}
      )`);
      values.push(filters.sellerId);
      if (filters.organizationId) values.push(filters.organizationId);
    }
    this.applyOrderFilters(clauses, values, filters, () => index++);

    const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const sortMap = {
      createdAt: "o.created_at",
      created_at: "o.created_at",
      order_number: "o.order_number",
      orderNumber: "o.order_number",
      total_amount: "o.total_amount",
      totalAmount: "o.total_amount",
      status: "o.status",
      payment_status: "o.payment_status",
      paymentStatus: "o.payment_status",
      delivery_status: "o.delivery_status",
      deliveryStatus: "o.delivery_status",
    };
    const sortColumn = sortMap[filters.sortBy] || "o.created_at";
    const sortDirection = filters.sortDir === "asc" || filters.sortOrder === "asc" ? "ASC" : "DESC";
    const limit = Number(filters.limit || 50);
    const offset = Number(filters.offset || 0);

    const [countResult, rowsResult] = await Promise.all([
      postgresPool.query(
        `SELECT COUNT(*)::int AS total
         FROM orders o
         ${whereSql}`,
        values,
      ),
      postgresPool.query(
        `SELECT o.*
         FROM orders o
         ${whereSql}
         ORDER BY ${sortColumn} ${sortDirection} NULLS LAST, o.created_at DESC, o.id ASC
         LIMIT $${index++}
         OFFSET $${index}`,
        [...values, limit, offset],
      ),
    ]);

    const orders = await this.attachOrderRelations(rowsResult.rows);
    return {
      items: orders,
      total: Number(countResult.rows?.[0]?.total || 0),
      limit,
      offset,
    };
  }

  async attachOrderRelations(orders, options = {}) {
    const {
      includeItems = true,
      includeTimeline = false,
      includeNotes = false,
      includePayments = true,
      includeTax = true,
      includeDelivery = true,
      includeWallet = true,
      includeUsers = true,
    } = options;

    if (!Array.isArray(orders) || !orders.length) {
      return orders;
    }

    const orderIds = orders.map((order) => order.id).filter(Boolean);
    if (!orderIds.length) {
      return orders;
    }

    const [
      items,
      timeline,
      notes,
      payments,
      invoices,
      shipments,
      walletTransactions,
      cancellations,
      sellerCommissions,
      codCollections,
      referralAllocations,
      returns,
    ] = await Promise.all([
      includeItems
        ? knex("order_items").whereIn("order_id", orderIds).orderBy("id", "asc")
        : Promise.resolve([]),
      includeTimeline
        ? knex("order_status_history").whereIn("order_id", orderIds).orderBy("created_at", "asc")
        : Promise.resolve([]),
      includeNotes
        ? knex("order_notes").whereIn("order_id", orderIds).orderBy("created_at", "desc")
        : Promise.resolve([]),
      includePayments
        ? knex("payments").whereIn("order_id", orderIds).orderBy("created_at", "desc")
        : Promise.resolve([]),
      includeTax
        ? this.optionalTableRows("tax_invoices", (query) => query.whereIn("order_id", orderIds).orderBy("created_at", "desc"))
        : Promise.resolve([]),
      includeDelivery
        ? knex("shipments").whereIn("order_id", orderIds).orderBy("created_at", "desc")
        : Promise.resolve([]),
      includeWallet
        ? this.optionalTableRows("wallet_transactions", (query) => query.where("reference_type", "order").whereIn("reference_id", orderIds).orderBy("created_at", "desc"))
        : Promise.resolve([]),
      this.optionalTableRows("order_cancellations", (query) => query.whereIn("order_id", orderIds).orderBy("created_at", "desc")),
      this.optionalTableRows("seller_commissions", (query) => query.whereIn("order_id", orderIds).orderBy("created_at", "desc")),
      this.optionalTableRows("cod_collections", (query) => query.whereIn("order_id", orderIds).orderBy("created_at", "desc")),
      this.findReferralAllocations(orderIds),
      ReturnModel.find({ orderId: { $in: orderIds.map(String) } })
        .select("_id orderId returnNumber status resolution refund.status refund.refundedAmount refund.processedAt refundAmount refundedAt createdAt items collectionQc approvedAt reverseShipment replacement replacementOrderId replacementShipmentId qcAt qcReview timeline reason")
        .sort({ createdAt: -1 }).lean(),
    ]);

    const trackingEvents = includeDelivery && shipments.length
      ? await this.optionalTableRows("shipment_tracking_events", (query) => query
        .whereIn("shipment_id", shipments.map((shipment) => shipment.id))
        .orderBy("event_time", "asc"))
      : [];

    const payoutIds = [...new Set(sellerCommissions.map((commission) => commission.payout_id).filter(Boolean))];
    const sellerPayouts = payoutIds.length
      ? await this.optionalTableRows("seller_payouts", (query) => query.whereIn("id", payoutIds))
      : [];
    const payoutsById = new Map(sellerPayouts.map((payout) => [String(payout.id), payout]));

    const usersById = includeUsers
      ? await this.findOrderUsers(orders, items)
      : new Map();

    const grouped = {
      returns: this.groupBy(returns, "orderId"),
      items: this.groupBy(items, "order_id"),
      timeline: this.groupBy(timeline, "order_id"),
      notes: this.groupBy(notes, "order_id"),
      payments: this.groupBy(payments, "order_id"),
      invoices: this.groupBy(invoices, "order_id"),
      shipments: this.groupBy(shipments, "order_id"),
      walletTransactions: this.groupBy(walletTransactions, "reference_id"),
      cancellations: this.groupBy(cancellations, "order_id"),
      sellerCommissions: this.groupBy(sellerCommissions, "order_id"),
      codCollections: this.groupBy(codCollections, "order_id"),
      referralAllocations: this.groupBy(referralAllocations, "orderId"),
      trackingEvents: this.groupBy(trackingEvents, "shipment_id"),
    };

    return orders.map((order) => {
      const orderItems = grouped.items.get(order.id) || [];
      const sellerIds = [...new Set(orderItems.map((item) => item.seller_id).filter(Boolean))];
      const sellers = sellerIds.map((sellerId) => usersById.get(String(sellerId)) || { id: sellerId }).filter(Boolean);
      const shippingAddress = this.parseJson(order.shipping_address, {});
      const storedBuyer = usersById.get(String(order.buyer_id)) || {};
      const snapshotName = shippingAddress.fullName || shippingAddress.name || null;
      const buyer = {
        id: order.buyer_id,
        ...(snapshotName ? { displayName: snapshotName, fullName: snapshotName } : {}),
        ...(shippingAddress.phone ? { phone: shippingAddress.phone } : {}),
        ...storedBuyer,
      };
      const orderShipments = (grouped.shipments.get(order.id) || []).map((shipment) => ({
        ...shipment,
        order_number: order.order_number,
        buyer,
        seller: usersById.get(String(shipment.seller_id)) || { id: shipment.seller_id },
        trackingEvents: grouped.trackingEvents.get(shipment.id) || [],
      }));
      const orderSellerCommissions = grouped.sellerCommissions.get(order.id) || [];
      const sellerSettlements = this.attachCommissionStatusToSettlements(
        this.buildSellerSettlements(orderItems, sellers, order),
        orderSellerCommissions,
        payoutsById,
      );
      const summary = this.buildOrderSummary(order, orderItems, sellerSettlements);
      const sellerFulfillmentGroups = this.buildSellerFulfillmentGroups(
        order,
        orderItems,
        sellers,
        sellerSettlements,
        orderShipments,
      );

      const hydrated = {
        ...order,
        ...(buyer.displayName ? { buyerName: buyer.displayName } : {}),
        ...(buyer.email ? { buyerEmail: buyer.email } : {}),
        ...(buyer.phone ? { buyerPhone: buyer.phone } : {}),
        summary,
        ...(includeItems ? { items: orderItems } : {}),
        ...(includeTimeline ? { timeline: grouped.timeline.get(order.id) || [] } : {}),
        ...(includeNotes ? { notes: grouped.notes.get(order.id) || [] } : {}),
        relations: {
          buyer,
          sellers,
          sellerSettlements,
          sellerCommissions: orderSellerCommissions,
          codCollections: grouped.codCollections.get(order.id) || [],
          referralAllocations:
            grouped.referralAllocations.get(String(order.id)) || [],
          sellerPayouts: orderSellerCommissions
            .map((commission) => payoutsById.get(String(commission.payout_id || "")))
            .filter(Boolean),
          payments: grouped.payments.get(order.id) || [],
          invoice: (grouped.invoices.get(order.id) || [])[0] || null,
          invoices: grouped.invoices.get(order.id) || [],
          shipments: orderShipments,
          sellerFulfillmentGroups,
          walletTransactions: grouped.walletTransactions.get(order.id) || [],
          cancellations: grouped.cancellations.get(order.id) || [],
          returns: grouped.returns.get(String(order.id)) || [],
        },
      };
      return attachRequestLocks({ ...hydrated, ...orderPresentation(hydrated) });
    });
  }

  money(value) {
    return Number(value || 0);
  }

  parseJson(value, fallback = {}) {
    if (!value) return fallback;
    if (typeof value === "string") {
      try {
        return JSON.parse(value);
      } catch {
        return fallback;
      }
    }
    return value;
  }

  buildOrderSummary(order = {}, items = [], sellerSettlements = []) {
    const taxBreakup = this.parseJson(order.tax_breakup, {});
    const metadata = this.parseJson(order.metadata, {});
    const itemAmount = items.reduce((sum, item) => sum + this.money(item.line_total), 0);
    const platformFeeAmount = this.money(order.platform_fee_amount);
    const shippingFeeAmount = this.money(
      order.shipping_fee_amount ??
      metadata.pricingSummary?.shippingFeeAmount ??
      metadata.pricingSummary?.deliveryChargeAmount,
    );
    const sellerPayoutAmount = sellerSettlements.reduce((sum, seller) => sum + this.money(seller.sellerPayoutAmount), 0);
    const sellerPlatformFeeAmount = this.money(metadata.pricingSummary?.sellerPlatformFeeAmount ?? platformFeeAmount);
    const customerPlatformFeeAmount = this.money(metadata.pricingSummary?.customerPlatformFeeAmount);
    const customerPlatformFeeTaxAmount = this.money(metadata.pricingSummary?.customerPlatformFeeTaxAmount);
    const refundPolicySnapshot =
      metadata.commerceSettings?.returns?.refundPolicy ||
      metadata.settings?.returns?.refundPolicy ||
      null;

    return {
      itemAmount: Number(itemAmount.toFixed(2)),
      subtotalAmount: this.money(order.subtotal_amount),
      discountAmount: this.money(order.discount_amount),
      walletDiscountAmount: this.money(order.wallet_discount_amount),
      taxAmount: this.money(order.tax_amount),
      taxIncludedAmount: this.money(taxBreakup.taxIncludedAmount),
      taxPayableAmount: this.money(taxBreakup.taxPayableAmount),
      platformFeeAmount,
      sellerPlatformFeeAmount,
      customerPlatformFeeAmount,
      customerPlatformFeeTaxAmount,
      codChargeAmount: this.money(order.cod_charge_amount),
      deliveryChargeAmount: shippingFeeAmount,
      shippingFeeAmount,
      customerTotalAmount: this.money(order.total_amount),
      customerPayableAmount: this.money(order.payable_amount),
      sellerPayoutAmount: Number(sellerPayoutAmount.toFixed(2)),
      platformFeeChargedToCustomer: customerPlatformFeeAmount > 0,
      refundPolicySnapshot,
    };
  }

  attachCommissionStatusToSettlements(settlements = [], commissions = [], payoutsById = new Map()) {
    if (!Array.isArray(settlements) || !settlements.length || !Array.isArray(commissions) || !commissions.length) {
      return settlements;
    }

    return settlements.map((settlement) => {
      const matches = commissions.filter((commission) =>
        String(commission.seller_id || "") === String(settlement.sellerId || settlement.seller_id || "") &&
        String(commission.organization_id || "default") === String(settlement.organizationId || settlement.organization_id || "default")
      );
      if (!matches.length) return settlement;

      const sum = (selector) => this.money(matches.reduce(
        (total, commission) => total + this.money(selector(commission)),
        0,
      ));
      const metadataRows = matches.map((commission) => this.parseJson(commission.metadata, {}));
      const metadataSum = (field) => this.money(
        metadataRows.reduce((total, metadata) => total + this.money(metadata[field]), 0),
      );
      const refundRatio = (commission, metadata) => {
        const explicitRatio = this.money(
          metadata.lastRefundAdjustment?.reversalRatio ??
          metadata.refundReversalRatio ??
          metadata.reversalRatio ??
          0,
        );
        if (explicitRatio > 0) return Math.min(explicitRatio, 1);
        const appliedSellerRefundTotal = Object.values(metadata.appliedSellerRefunds || {}).reduce(
          (total, amount) => total + this.money(amount),
          0,
        );
        const originalPayable = this.money(commission.net_amount) + this.money(commission.refund_amount);
        if (appliedSellerRefundTotal > 0 && originalPayable > 0) {
          return Math.min(appliedSellerRefundTotal / originalPayable, 1);
        }
        if (commission.status === "refunded") return 1;
        return originalPayable > 0
          ? Math.min(this.money(commission.refund_amount) / originalPayable, 1)
          : 0;
      };
      const reversedSum = (selector) => this.money(matches.reduce((total, commission, index) => (
        total + this.money(selector(commission, metadataRows[index])) * refundRatio(commission, metadataRows[index])
      ), 0));
      const payoutIds = [...new Set(matches.map((commission) => commission.payout_id).filter(Boolean).map(String))];
      const payout = payoutIds.length === 1 ? payoutsById.get(payoutIds[0]) : null;
      const statuses = [...new Set(matches.map((commission) => commission.status).filter(Boolean))];
      const commissionStatus = statuses.length === 1
        ? statuses[0]
        : statuses.includes("refunded")
          ? "partially_refunded"
        : statuses.includes("pending")
          ? "pending"
          : "partially_processed";
      const firstMetadata = metadataRows[0] || {};
      const originalCommissionAmount = sum((commission) => commission.commission_amount);
      const originalCommissionTaxAmount = sum((commission) => commission.tax_amount);
      const commissionReversalAmount = reversedSum((commission) => commission.commission_amount);
      const commissionTaxReversalAmount = reversedSum((commission) => commission.tax_amount);
      const gstTcsReversalAmount = reversedSum((_commission, metadata) => metadata.gstTcsAmount);
      const gstTcsTaxableBaseReversalAmount = reversedSum((_commission, metadata) => metadata.taxableSupplyAmount);
      const incomeTaxTdsReversalAmount = reversedSum((_commission, metadata) => metadata.incomeTaxTdsAmount);
      const sellerPayoutBaseReversalAmount = this.money(
        sum((commission) => commission.refund_amount) +
        commissionReversalAmount +
        commissionTaxReversalAmount +
        gstTcsReversalAmount +
        incomeTaxTdsReversalAmount,
      );

      return {
        ...settlement,
        commissionId: matches.length === 1 ? matches[0].id : null,
        commissionIds: matches.map((commission) => commission.id),
        commissionStatus,
        payoutId: payoutIds.length === 1 ? payoutIds[0] : null,
        payoutStatus: payout?.status || null,
        payoutReference: payout?.payment_reference || null,
        payoutMethod: payout?.payment_method || null,
        payoutProcessedAt: payout?.processed_at || null,
        commissionAmount: originalCommissionAmount,
        commissionTaxAmount: sum((commission) => commission.tax_amount),
        refundAmount: sum((commission) => commission.refund_amount),
        adjustmentAmount: sum((commission) => commission.adjustment_amount),
        netCommissionAmount: sum((commission) => commission.net_amount),
        platformFeeAmount: sum((commission) => commission.commission_amount),
        platformFeeTaxAmount: sum((commission) => commission.tax_amount),
        commissionReversalAmount,
        netPlatformCommissionAmount: this.money(originalCommissionAmount - commissionReversalAmount),
        commissionTaxReversalAmount,
        netCommissionTaxAmount: this.money(originalCommissionTaxAmount - commissionTaxReversalAmount),
        gstTcsReversalAmount,
        gstTcsTaxableBaseAmount: metadataSum("taxableSupplyAmount"),
        netGstTcsAmount: this.money(metadataSum("gstTcsAmount") - gstTcsReversalAmount),
        gstTcsTaxableBaseReversalAmount,
        netGstTcsTaxableBaseAmount: this.money(
          metadataSum("taxableSupplyAmount") - gstTcsTaxableBaseReversalAmount,
        ),
        incomeTaxTdsReversalAmount,
        incomeTaxTdsTaxableBaseAmount: metadataSum("incomeTaxTdsTaxableAmount"),
        incomeTaxTdsTaxableBaseReversalAmount: reversedSum(
          (_commission, metadata) => metadata.incomeTaxTdsTaxableAmount,
        ),
        netIncomeTaxTdsTaxableBaseAmount: this.money(
          metadataSum("incomeTaxTdsTaxableAmount") -
            reversedSum((_commission, metadata) => metadata.incomeTaxTdsTaxableAmount),
        ),
        netIncomeTaxTdsAmount: this.money(metadataSum("incomeTaxTdsAmount") - incomeTaxTdsReversalAmount),
        sellerPayoutBaseReversalAmount,
        gstTcsRate: this.money(firstMetadata.gstTcsRate),
        gstTcsAmount: metadataSum("gstTcsAmount"),
        incomeTaxTdsRate: this.money(firstMetadata.incomeTaxTdsRate),
        incomeTaxTdsAmount: metadataSum("incomeTaxTdsAmount"),
        statutoryDeductionAmount: metadataSum("statutoryDeductionAmount"),
        sellerPayoutAmount: sum((commission) => commission.net_amount),
      };
    });
  }

 buildSellerSettlements(items = [], sellers = [], order = {}) {
  const orderMetadata = this.parseJson(order.metadata, {});

  const financeSettings =
    orderMetadata.commerceSettings?.finance || {};

  const platformFeeSettings =
    orderMetadata.commerceSettings?.platformFees || {};

  const sellerCommissionType =
    platformFeeSettings.sellerCommissionType ||
    platformFeeSettings.sellerFeeType ||
    "percentage";

  const sellerCommissionValue = Number(
    platformFeeSettings.sellerCommissionValue ??
      platformFeeSettings.sellerFeeValue ??
      0,
  );

  const deliveryChargeSellers = Array.isArray(
    orderMetadata.deliveryCharge?.sellers,
  )
    ? orderMetadata.deliveryCharge.sellers
    : [];

  const deliveryBySeller = new Map(
    deliveryChargeSellers.map((seller) => [
      `${String(seller.sellerId)}:${
        seller.organizationId || "default"
      }`,
      seller,
    ]),
  );

  /*
   * Checkout settlement snapshot.
   *
   * This was calculated during checkout and saved in order metadata.
   * It must be preferred over recalculating the same financial amounts.
   */
  const checkoutSettlementBreakup = Array.isArray(
    orderMetadata.pricingSummary?.sellerSettlementBreakup,
  )
    ? orderMetadata.pricingSummary.sellerSettlementBreakup
    : [];

  const checkoutSettlementBySeller = new Map(
    checkoutSettlementBreakup.map((settlement) => [
      `${String(settlement.sellerId)}:${
        settlement.organizationId || "default"
      }`,
      settlement,
    ]),
  );

  const sellerNames = new Map(
    sellers.map((seller) => [
      String(seller.id),
      seller.sellerProfile?.displayName ||
        seller.sellerProfile?.businessName ||
        seller.profile?.name ||
        seller.email ||
        seller.id,
    ]),
  );

  const grouped = new Map();

  for (const item of items) {
    const sellerId = String(
      item.seller_id || "platform",
    );

    const organizationId = item.organization_id
      ? String(item.organization_id)
      : null;

    const organizationSnapshot = this.parseJson(
      item.organization_snapshot,
      {},
    );

    const key = `${sellerId}:${
      organizationId || "default"
    }`;

    const taxBreakup = this.parseJson(
      item.tax_breakup,
      {},
    );

    const pricing = this.parseJson(
      item.pricing_snapshot,
      {},
    );

    const current = grouped.get(key) || {
      sellerId,
      organizationId,
      sellerName:
        sellerNames.get(sellerId) || sellerId,
      organizationSnapshot,

      grossSalesAmount: 0,
      taxableAmount: 0,
      taxAmount: 0,

      commissionFeeAmount: 0,
      fixedFeeAmount: 0,
      closingFeeAmount: 0,

      commissionRates: [],
      commissionBreakdown: {},

      platformFeeAmount: 0,
      platformFeeTaxAmount: 0,
      platformFeeTaxRate: 0,

      sellerPayoutBaseAmount: 0,
      productTaxLiabilityAmount: 0,

      discountAmount: 0,
      sellerFundedDiscountAmount: 0,
      marketplaceFundedDiscountAmount: 0,

      sellerPayoutAmount: 0,
    };

    const lineTotal = this.money(
      item.line_total,
    );

    const snapshotGstRate = Number(
      taxBreakup.gstRate ??
        item.gst_rate ??
        0,
    );

    const snapshotCessRate = Number(
      taxBreakup.cessRate ?? 0,
    );

    const discountedLineTotal = Math.max(
      lineTotal -
        this.money(item.discount_amount),
      0,
    );

    /*
     * Product taxable amount.
     *
     * Prefer the saved tax snapshot.
     * Recalculate only for legacy orders where the snapshot is missing.
     */
    const taxableAmount = this.money(
      taxBreakup.taxableAmount ??
        (
          taxBreakup.gstInclusive &&
          snapshotGstRate + snapshotCessRate > 0
            ? (
                discountedLineTotal * 100
              ) /
              (
                100 +
                snapshotGstRate +
                snapshotCessRate
              )
            : discountedLineTotal
        ),
    );

    /*
     * Seller payout base.
     *
     * This remains dynamic based on the current checkout snapshot.
     */
    const sellerPayoutBaseAmount = this.money(
      pricing.sellerPayoutBaseAmount ??
        (
          financeSettings.sellerPayoutBase ===
          "taxable_ex_gst"
            ? taxableAmount
            : lineTotal
        ),
    );

    /*
     * Commission base must not depend on sellerPayoutBase.
     *
     * Commission should use the saved commission base from checkout.
     * For old orders, product taxable amount is the fallback.
     */
    const sellerCommissionBaseAmount = this.money(
      pricing.sellerCommissionBaseAmount ??
        taxableAmount,
    );

    /*
     * Platform fee.
     *
     * First preference:
     * pricing_snapshot.platformFeeAmount
     *
     * Second preference:
     * order_items.platform_fee_amount
     *
     * Recalculate only for legacy orders where both values are missing.
     */
    let platformFeeAmount = this.money(
      pricing.platformFeeAmount ??
        item.platform_fee_amount,
    );

    if (
      platformFeeAmount <= 0 &&
      sellerCommissionValue > 0
    ) {
      platformFeeAmount =
        sellerCommissionType === "fixed"
          ? this.money(
              sellerCommissionValue *
                Number(item.quantity || 1),
            )
          : this.money(
              (
                sellerCommissionBaseAmount *
                sellerCommissionValue
              ) / 100,
            );
    }

    /*
     * GST on seller platform fee.
     *
     * Use saved checkout GST first.
     * Recalculate only for legacy orders.
     */
    const chargePlatformFeeTaxToSeller =
      pricing.chargePlatformFeeTaxToSeller ??
      financeSettings.chargePlatformFeeTaxToSeller ??
      true;

    let platformFeeTaxAmount =
      chargePlatformFeeTaxToSeller
        ? this.money(
            pricing.platformFeeTaxAmount,
          )
        : 0;

    const platformFeeTaxRate = Number(
      pricing.platformFeeTaxRate ??
        financeSettings.platformFeeTaxRate ??
        0,
    );

    if (
      chargePlatformFeeTaxToSeller &&
      platformFeeTaxAmount <= 0 &&
      platformFeeTaxRate > 0
    ) {
      platformFeeTaxAmount = this.money(
        (
          platformFeeAmount *
          platformFeeTaxRate
        ) / 100,
      );
    }

    const taxAmount =
      item.tax_amount !== undefined &&
      item.tax_amount !== null
        ? this.money(item.tax_amount)
        : this.money(
            taxBreakup.taxAmount,
          ) +
          this.money(
            taxBreakup.cessAmount,
          );

    /*
     * Fee component breakup.
     *
     * Prefer saved checkout components.
     */
    let commissionFeeAmount = this.money(
      pricing.commissionFee,
    );

    let fixedFeeAmount = this.money(
      pricing.fixedFee,
    );

    const closingFeeAmount = this.money(
      pricing.closingFee,
    );

    /*
     * Legacy fallback:
     * if component fields are missing but total platform fee exists.
     */
    if (
      commissionFeeAmount <= 0 &&
      fixedFeeAmount <= 0 &&
      closingFeeAmount <= 0 &&
      platformFeeAmount > 0
    ) {
      if (
        sellerCommissionType === "fixed"
      ) {
        fixedFeeAmount =
          platformFeeAmount;
      } else {
        commissionFeeAmount =
          platformFeeAmount;
      }
    }

    current.grossSalesAmount +=
      lineTotal;

    current.taxableAmount +=
      taxableAmount;

    current.taxAmount +=
      taxAmount;

    current.discountAmount =
      this.money(
        current.discountAmount,
      ) +
      this.money(
        pricing.discountAmount ??
          item.discount_amount,
      );

    current.sellerFundedDiscountAmount =
      this.money(
        current.sellerFundedDiscountAmount,
      ) +
      this.money(
        pricing.sellerFundedDiscountAmount,
      );

    current.marketplaceFundedDiscountAmount =
      this.money(
        current.marketplaceFundedDiscountAmount,
      ) +
      this.money(
        pricing.marketplaceFundedDiscountAmount,
      );

    current.commissionFeeAmount +=
      commissionFeeAmount;

    current.fixedFeeAmount +=
      fixedFeeAmount;

    current.closingFeeAmount +=
      closingFeeAmount;

    const commissionRate = Number(
      pricing.commissionPercent ||
        (
          sellerCommissionType ===
          "percentage"
            ? sellerCommissionValue
            : 0
        ),
    );

    if (commissionRate > 0) {
      current.commissionRates.push(
        commissionRate,
      );

      current.commissionBreakdown[
        commissionRate
      ] =
        this.money(
          current.commissionBreakdown[
            commissionRate
          ],
        ) +
        commissionFeeAmount;
    }

    current.platformFeeAmount +=
      platformFeeAmount;

    current.platformFeeTaxAmount =
      this.money(
        current.platformFeeTaxAmount,
      ) +
      platformFeeTaxAmount;
    current.platformFeeTaxRate = Math.max(
      Number(current.platformFeeTaxRate || 0),
      Number(platformFeeTaxRate || 0),
    );

    current.sellerPayoutBaseAmount =
      this.money(
        current.sellerPayoutBaseAmount,
      ) +
      sellerPayoutBaseAmount;

    current.productTaxLiabilityAmount =
      this.money(
        current.productTaxLiabilityAmount,
      ) +
      taxAmount;

    /*
     * Item-level payout before shipping, TCS and TDS.
     */
    current.sellerPayoutAmount +=
      Math.max(
        0,
        sellerPayoutBaseAmount -
          platformFeeAmount -
          platformFeeTaxAmount,
      );

    grouped.set(key, current);
  }

  return [...grouped.values()].map(
    (seller) => {
      const sellerKey = `${String(
        seller.sellerId,
      )}:${
        seller.organizationId ||
        "default"
      }`;

      const deliveryEntry =
        deliveryBySeller.get(
          sellerKey,
        ) ??
        deliveryBySeller.get(
          `${String(
            seller.sellerId,
          )}:default`,
        ) ??
        {};

      const checkoutSettlement =
        checkoutSettlementBySeller.get(
          sellerKey,
        ) ??
        checkoutSettlementBySeller.get(
          `${String(
            seller.sellerId,
          )}:default`,
        ) ??
        null;

      const sellerDeliveryChargeAmount =
        this.money(
          checkoutSettlement
            ?.sellerDeliveryChargeAmount ??
            deliveryEntry.chargeAmount,
        );

      /*
       * Global finance shipping policy is preferred.
       *
       * The delivery profile remains a fallback for legacy orders.
       */
      const shippingPolicy =
        checkoutSettlement?.shippingPolicy ||
        financeSettings.shippingPolicy ||
        resolveShippingPolicy(
          financeSettings.shippingPolicy,
          deliveryEntry,
        );

      const shippingReimbursementAmount =
        checkoutSettlement
          ?.shippingReimbursementAmount !==
          undefined &&
        checkoutSettlement
          ?.shippingReimbursementAmount !==
          null
          ? this.money(
              checkoutSettlement
                .shippingReimbursementAmount,
            )
          : shippingPolicy ===
              "reimburse_seller"
            ? sellerDeliveryChargeAmount
            : 0;

      const shippingDeductionAmount =
        checkoutSettlement
          ?.shippingDeductionAmount !==
          undefined &&
        checkoutSettlement
          ?.shippingDeductionAmount !==
          null
          ? this.money(
              checkoutSettlement
                .shippingDeductionAmount,
            )
          : shippingPolicy ===
              "deduct_from_seller"
            ? sellerDeliveryChargeAmount
            : 0;

      /*
       * Shipping tax is still required for invoice display.
       *
       * It is not added to GST TCS or Income Tax TDS base.
       */
      const shippingTax =
        calculateInclusiveShippingTax(
          sellerDeliveryChargeAmount,
          seller.taxableAmount,
          seller.taxAmount,
        );

      const calculatedPayoutBeforeStatutoryDeductions =
        Math.max(
          0,
          seller.sellerPayoutAmount +
            shippingReimbursementAmount -
            shippingDeductionAmount,
        );

      const gstTcsRate =
        checkoutSettlement
          ?.gstTcsRate !== undefined &&
        checkoutSettlement
          ?.gstTcsRate !== null
          ? this.money(
              checkoutSettlement.gstTcsRate,
            )
          : financeSettings.gstTcsEnabled
            ? this.money(
                financeSettings.gstTcsRate,
              )
            : 0;

      const incomeTaxTdsRate =
        checkoutSettlement
          ?.incomeTaxTdsRate !==
          undefined &&
        checkoutSettlement
          ?.incomeTaxTdsRate !== null
          ? this.money(
              checkoutSettlement
                .incomeTaxTdsRate,
            )
          : financeSettings
              .incomeTaxTdsEnabled
            ? this.money(
                financeSettings
                  .incomeTaxTdsRate,
              )
            : 0;

      /*
       * TCS base:
       * product taxable amount only.
       */
      const gstTcsTaxableAmount =
        checkoutSettlement
          ?.gstTcsTaxableAmount !==
          undefined &&
        checkoutSettlement
          ?.gstTcsTaxableAmount !==
          null
          ? this.money(
              checkoutSettlement
                .gstTcsTaxableAmount,
            )
          : Number(
              Number(
                seller.taxableAmount ||
                  0,
              ).toFixed(2),
            );

      const gstTcsAmount =
        checkoutSettlement
          ?.gstTcsAmount !==
          undefined &&
        checkoutSettlement
          ?.gstTcsAmount !==
          null
          ? this.money(
              checkoutSettlement
                .gstTcsAmount,
            )
          : this.money(
              (
                gstTcsTaxableAmount *
                gstTcsRate
              ) / 100,
            );

      /*
       * Income Tax TDS base:
       * product taxable amount only.
       */
      const incomeTaxTdsTaxableAmount =
        checkoutSettlement
          ?.incomeTaxTdsTaxableAmount !==
          undefined &&
        checkoutSettlement
          ?.incomeTaxTdsTaxableAmount !==
          null
          ? this.money(
              checkoutSettlement
                .incomeTaxTdsTaxableAmount,
            )
          : Number(
              Number(
                seller.taxableAmount ||
                  0,
              ).toFixed(2),
            );

      const incomeTaxTdsAmount =
        checkoutSettlement
          ?.incomeTaxTdsAmount !==
          undefined &&
        checkoutSettlement
          ?.incomeTaxTdsAmount !==
          null
          ? this.money(
              checkoutSettlement
                .incomeTaxTdsAmount,
            )
          : this.money(
              (
                incomeTaxTdsTaxableAmount *
                incomeTaxTdsRate
              ) / 100,
            );

      const calculatedSellerPayoutAmount =
        Math.max(
          0,
          calculatedPayoutBeforeStatutoryDeductions -
            gstTcsAmount -
            incomeTaxTdsAmount,
        );

      /*
       * Prefer the immutable checkout settlement values.
       *
       * The locally calculated values remain available as fallback
       * for older orders where checkout settlement snapshot is absent.
       */
      const finalGrossSalesAmount =
        this.money(
          checkoutSettlement
            ?.grossSalesAmount ??
            seller.grossSalesAmount,
        );

      const finalSellerPayoutBaseAmount =
        this.money(
          checkoutSettlement
            ?.sellerPayoutBaseAmount ??
            seller.sellerPayoutBaseAmount,
        );

      const finalTaxableAmount =
        this.money(
          checkoutSettlement
            ?.taxableAmount ??
            seller.taxableAmount,
        );

      const finalTaxAmount =
        this.money(
          checkoutSettlement
            ?.taxAmount ??
            seller.taxAmount,
        );

      const finalPlatformFeeAmount =
        this.money(
          checkoutSettlement
            ?.platformFeeAmount ??
            seller.platformFeeAmount,
        );

      const finalPlatformFeeTaxAmount =
        this.money(
          checkoutSettlement
            ?.platformFeeTaxAmount ??
            seller.platformFeeTaxAmount,
        );

      const finalSellerPayoutAmount =
        this.money(
          checkoutSettlement
            ?.sellerPayoutAmount ??
            calculatedSellerPayoutAmount,
        );

      /*
       * commissionFeeAmount is equivalent to commission component.
       *
       * For your current percentage-only setup, it equals
       * platformFeeAmount.
       */
      const finalCommissionFeeAmount =
        checkoutSettlement
          ?.commissionFeeAmount !==
          undefined &&
        checkoutSettlement
          ?.commissionFeeAmount !==
          null
          ? this.money(
              checkoutSettlement
                .commissionFeeAmount,
            )
          : seller.commissionFeeAmount > 0
            ? this.money(
                seller.commissionFeeAmount,
              )
            : finalPlatformFeeAmount;

      return {
        ...seller,

        grossSalesAmount: Number(
          finalGrossSalesAmount.toFixed(2),
        ),

        sellerPayoutBaseAmount: Number(
          finalSellerPayoutBaseAmount.toFixed(
            2,
          ),
        ),

        taxableAmount: Number(
          finalTaxableAmount.toFixed(2),
        ),

        taxAmount: Number(
          finalTaxAmount.toFixed(2),
        ),

        commissionFeeAmount: Number(
          finalCommissionFeeAmount.toFixed(
            2,
          ),
        ),

        fixedFeeAmount: Number(
          this.money(
            seller.fixedFeeAmount,
          ).toFixed(2),
        ),

        closingFeeAmount: Number(
          this.money(
            seller.closingFeeAmount,
          ).toFixed(2),
        ),

        commissionRates: [
          ...new Set(
            seller.commissionRates || [],
          ),
        ].sort(
          (left, right) =>
            left - right,
        ),

        commissionBreakdown: Object.entries(
          seller.commissionBreakdown || {},
        )
          .map(([rate, amount]) => ({
            rate: Number(rate),
            amount: Number(
              this.money(
                amount,
              ).toFixed(2),
            ),
          }))
          .sort(
            (left, right) =>
              left.rate - right.rate,
          ),

        platformFeeAmount: Number(
          finalPlatformFeeAmount.toFixed(
            2,
          ),
        ),

        platformFeeTaxAmount: Number(
          finalPlatformFeeTaxAmount.toFixed(
            2,
          ),
        ),
        platformFeeTaxRate: Number(
          seller.platformFeeTaxRate || 0,
        ),

        productTaxLiabilityAmount:
          Number(
            this.money(
              checkoutSettlement
                ?.productTaxLiabilityAmount ??
                seller
                  .productTaxLiabilityAmount,
            ).toFixed(2),
          ),

        discountAmount: Number(
          this.money(
            seller.discountAmount,
          ).toFixed(2),
        ),

        sellerFundedDiscountAmount:
          Number(
            this.money(
              checkoutSettlement
                ?.sellerFundedDiscountAmount ??
                seller
                  .sellerFundedDiscountAmount,
            ).toFixed(2),
          ),

        marketplaceFundedDiscountAmount:
          Number(
            this.money(
              checkoutSettlement
                ?.marketplaceFundedDiscountAmount ??
                seller
                  .marketplaceFundedDiscountAmount,
            ).toFixed(2),
          ),

        sellerDeliveryChargeAmount:
          Number(
            sellerDeliveryChargeAmount.toFixed(
              2,
            ),
          ),

        shippingReimbursementAmount:
          Number(
            shippingReimbursementAmount.toFixed(
              2,
            ),
          ),

        shippingDeductionAmount:
          Number(
            shippingDeductionAmount.toFixed(
              2,
            ),
          ),

        shippingTaxableAmount: Number(
          this.money(
            checkoutSettlement
              ?.shippingTaxableAmount ??
              shippingTax.taxableAmount,
          ).toFixed(2),
        ),

        shippingTaxAmount: Number(
          this.money(
            checkoutSettlement
              ?.shippingTaxAmount ??
              shippingTax.taxAmount,
          ).toFixed(2),
        ),

        shippingPolicy,

        gstTcsRate: Number(
          gstTcsRate.toFixed(2),
        ),

        gstTcsTaxableAmount: Number(
          gstTcsTaxableAmount.toFixed(2),
        ),

        gstTcsAmount: Number(
          gstTcsAmount.toFixed(2),
        ),

        incomeTaxTdsRate: Number(
          incomeTaxTdsRate.toFixed(2),
        ),

        incomeTaxTdsTaxableAmount:
          Number(
            incomeTaxTdsTaxableAmount.toFixed(
              2,
            ),
          ),

        incomeTaxTdsAmount: Number(
          incomeTaxTdsAmount.toFixed(2),
        ),

        statutoryDeductionAmount:
          Number(
            this.money(
              checkoutSettlement
                ?.statutoryDeductionAmount ??
                (
                  gstTcsAmount +
                  incomeTaxTdsAmount
                ),
            ).toFixed(2),
          ),

        sellerPayoutAmount: Number(
          finalSellerPayoutAmount.toFixed(
            2,
          ),
        ),
      };
    },
  );
}

  buildSellerFulfillmentGroups(order = {}, items = [], sellers = [], sellerSettlements = [], shipments = []) {
    const metadata = this.parseJson(order.metadata, {});
    const returnLifecycle = metadata.returnLifecycle || {};
    const sellerNames = new Map(
      sellers.map((seller) => [
        String(seller.id || seller._id || ""),
        seller.sellerProfile?.displayName ||
          seller.sellerProfile?.businessName ||
          seller.profile?.name ||
          seller.email ||
          seller.id,
      ]),
    );
    const groupKey = (sellerId, organizationId = null) => `${String(sellerId)}:${organizationId || "default"}`;
    const settlementsByGroup = new Map(
      sellerSettlements.map((settlement) => [
        groupKey(settlement.sellerId, settlement.organizationId),
        settlement,
      ]),
    );
    const itemsByGroup = new Map();
    const shipmentsByGroup = new Map();

    for (const item of items) {
      const sellerId = String(item.seller_id || item.sellerId || "platform");
      const organizationId = item.organization_id || item.organizationId || null;
      const key = groupKey(sellerId, organizationId);
      if (!itemsByGroup.has(key)) {
        itemsByGroup.set(key, { sellerId, organizationId, items: [] });
      }
      itemsByGroup.get(key).items.push(item);
    }

    for (const shipment of shipments) {
      const sellerId = String(shipment.seller_id || shipment.sellerId || "platform");
      const shipmentMetadata = this.parseJson(shipment.metadata, {});
      const organizationId = shipment.organization_id ||
        shipment.organizationId ||
        shipmentMetadata.organizationId ||
        null;
      const key = groupKey(sellerId, organizationId);
      if (!shipmentsByGroup.has(key)) {
        shipmentsByGroup.set(key, { sellerId, organizationId, shipments: [] });
      }
      shipmentsByGroup.get(key).shipments.push(shipment);
    }

    const groupKeys = new Set([
      ...itemsByGroup.keys(),
      ...shipmentsByGroup.keys(),
      ...settlementsByGroup.keys(),
    ]);

    return [...groupKeys].map((key) => {
      const itemGroup = itemsByGroup.get(key) || {};
      const shipmentGroup = shipmentsByGroup.get(key) || {};
      const settlement = settlementsByGroup.get(key) || null;
      const [sellerId, organizationKey] = key.split(":");
      const organizationId = itemGroup.organizationId || shipmentGroup.organizationId || settlement?.organizationId || (organizationKey === "default" ? null : organizationKey);
      const sellerItems = itemGroup.items || [];
      const sellerShipments = shipmentGroup.shipments || [];
      const forwardShipments = sellerShipments.filter((shipment) => this.isForwardShipment(shipment));
      const reverseShipments = sellerShipments.filter((shipment) => !this.isForwardShipment(shipment));
      const progress = forwardDeliveryProgress(sellerItems, forwardShipments);
      const deliveryStatus = progress.aggregateDeliveryStatus;
      const deliveredShipmentCount = forwardShipments.filter((shipment) =>
        this.isDeliveredShipmentStatus(shipment.status),
      ).length;
      const latestTrackingEvent = this.latestTrackingEvent(forwardShipments);
      const sellerReturnLifecycle = this.resolveSellerReturnLifecycle(returnLifecycle, sellerId, order);

      return {
        sellerId,
        organizationId,
        organizationSnapshot: this.parseJson(sellerItems[0]?.organization_snapshot, settlement?.organizationSnapshot || {}),
        sellerName: sellerNames.get(sellerId) || sellerId,
        orderItemIds: sellerItems.map((item) => item.id).filter(Boolean),
        itemCount: sellerItems.length,
        quantity: sellerItems.reduce((sum, item) => sum + Number(item.quantity || 0), 0),
        deliveryStatus,
        shipmentStatus: deliveryStatus,
        shipmentIds: sellerShipments.map((shipment) => shipment.id).filter(Boolean),
        forwardShipmentIds: forwardShipments.map((shipment) => shipment.id).filter(Boolean),
        reverseShipmentIds: reverseShipments.map((shipment) => shipment.id).filter(Boolean),
        forwardShipmentCount: forwardShipments.length,
        reverseShipmentCount: reverseShipments.length,
        deliveredShipmentCount,
        pendingShipmentCount: Math.max(forwardShipments.length - deliveredShipmentCount, 0),
        isFullyDelivered: progress.allDelivered,
        isPartiallyDelivered: deliveryStatus === "partially_delivered",
        expectedDeliveryAt: this.resolveExpectedDeliveryAt(forwardShipments),
        latestTrackingEvent,
        latestTrackingStatus: latestTrackingEvent?.status || deliveryStatus,
        settlement,
        returnLifecycle: sellerReturnLifecycle,
      };
    });
  }

  isForwardShipment(shipment = {}) {
    return isForwardShipment(shipment);
  }

  isDeliveredShipmentStatus(status) {
    return status === DELIVERY_STATUS.DELIVERED;
  }

  resolveSellerDeliveryStatus(shipments = [], order = {}) {
    if (!shipments.length) return order.delivery_status || null;
    const statuses = shipments.map((shipment) => shipment.status).filter(Boolean);
    if (!statuses.length) return order.delivery_status || null;

    const deliveredCount = statuses.filter((status) => this.isDeliveredShipmentStatus(status)).length;
    if (deliveredCount === shipments.length) {
      return DELIVERY_STATUS.DELIVERED;
    }
    if (deliveredCount > 0) return "partially_delivered";

    const priority = [
      DELIVERY_STATUS.FAILED,
      DELIVERY_STATUS.RTO,
      DELIVERY_STATUS.LOST,
      DELIVERY_STATUS.DAMAGED,
      DELIVERY_STATUS.OUT_FOR_DELIVERY,
      DELIVERY_STATUS.IN_TRANSIT,
      DELIVERY_STATUS.PICKED_UP,
      DELIVERY_STATUS.MANIFESTED,
      DELIVERY_STATUS.INITIATED,
      DELIVERY_STATUS.CANCELLED,
    ];
    return priority.find((status) => statuses.includes(status)) || statuses[0] || order.delivery_status || null;
  }

  latestTrackingEvent(shipments = []) {
    return shipments
      .flatMap((shipment) => shipment.trackingEvents || [])
      .sort((left, right) => {
        const rightTime = new Date(right.event_time || right.eventTime || right.created_at || 0).getTime();
        const leftTime = new Date(left.event_time || left.eventTime || left.created_at || 0).getTime();
        return rightTime - leftTime;
      })[0] || null;
  }

  resolveExpectedDeliveryAt(shipments = []) {
    const timestamps = shipments
      .map((shipment) => shipment.expected_delivery_at || shipment.expectedDeliveryAt)
      .filter(Boolean)
      .map((value) => new Date(value).getTime())
      .filter((value) => Number.isFinite(value));
    if (!timestamps.length) return null;
    return new Date(Math.min(...timestamps)).toISOString();
  }

  resolveSellerReturnLifecycle(returnLifecycle = {}, sellerId, order = {}) {
    const sellerEntries = Array.isArray(returnLifecycle.sellers)
      ? returnLifecycle.sellers
      : Array.isArray(returnLifecycle.sellerBreakup)
        ? returnLifecycle.sellerBreakup
        : [];
    const sellerLifecycle = sellerEntries.find((entry) => String(entry.sellerId || entry.seller_id || "") === String(sellerId));
    if (sellerLifecycle) return sellerLifecycle;

    return {
      status: returnLifecycle.status || null,
      paymentStatus: returnLifecycle.paymentStatus || order.payment_status || null,
      refundedAmount: Number(returnLifecycle.refundedAmount || 0),
      returnedQuantity: Number(returnLifecycle.returnedQuantity || 0),
      openReturnCount: Number(returnLifecycle.openReturnCount || 0),
      completedReturnCount: Number(returnLifecycle.completedReturnCount || 0),
      returnIds: Array.isArray(returnLifecycle.returnIds) ? returnLifecycle.returnIds : [],
      updatedAt: returnLifecycle.updatedAt || null,
    };
  }

  async optionalTableRows(tableName, buildQuery) {
    try {
      return await buildQuery(knex(tableName));
    } catch (error) {
      if (error?.code === "42P01") {
        return [];
      }
      throw error;
    }
  }

  async findReferralAllocations(orderIds = []) {
    if (
      !orderIds.length ||
      typeof ReferralCommissionLedgerModel?.find !== "function"
    ) {
      return [];
    }

    const ledgers = await ReferralCommissionLedgerModel.find({
      orderId: { $in: orderIds.map(String) },
    }).lean();
    if (!ledgers.length) return [];

    const objectId = InfluencerProfileModel?.db?.base?.Types?.ObjectId;
    const influencerIds = [...new Set(
      ledgers
        .map((entry) => String(entry.influencerId || ""))
        .filter((id) => id && (!objectId || objectId.isValid(id))),
    )];
    const profiles =
      influencerIds.length && typeof InfluencerProfileModel?.find === "function"
        ? await InfluencerProfileModel.find({ _id: { $in: influencerIds } })
          .select("accountId userId influencerType metadata")
          .lean()
        : [];
    const accountIds = [...new Set(profiles.map((profile) => profile.accountId).filter(Boolean).map(String))];
    const userIds = [...new Set(profiles.map((profile) => profile.userId).filter(Boolean).map(String))];
    const accounts =
      accountIds.length && typeof InfluencerAccountModel?.find === "function"
        ? await InfluencerAccountModel.find({ _id: { $in: accountIds } })
          .select("email profile")
          .lean()
        : [];
    const users =
      userIds.length && typeof UserModel?.find === "function"
        ? await UserModel.find({ _id: { $in: userIds } })
          .select("email profile")
          .lean()
        : [];
    const profileById = new Map(profiles.map((profile) => [String(profile._id), profile]));
    const accountById = new Map(accounts.map((account) => [String(account._id), account]));
    const userById = new Map(users.map((user) => [String(user._id), user]));
    const displayName = (record = {}) =>
      record.profile?.displayName ||
      record.profile?.name ||
      [record.profile?.firstName, record.profile?.lastName].filter(Boolean).join(" ") ||
      record.email ||
      "Partner";

    return ledgers.map((entry) => {
      const metadata = this.parseJson(entry.metadata, {});
      const influencerId = String(entry.influencerId || "");
      const profile = profileById.get(influencerId) || {};
      const recipient = profile.accountId
        ? accountById.get(String(profile.accountId))
        : userById.get(String(profile.userId || ""));
      return {
        id: String(entry._id || ""),
        orderId: String(entry.orderId || ""),
        influencerId,
        recipientName: displayName(recipient || {}),
        recipientPartnerType:
          metadata.recipientPartnerType ||
          (profile.influencerType === "parent" ? "growth_partner" : "brand_associate"),
        commissionType: entry.commissionType,
        basisAmount: this.money(entry.basisAmount),
        sharePercent: this.money(entry.percent),
        payableAmount: this.money(
          metadata.shareAmount ??
            Number(entry.amount || 0) * Number(metadata.coinValue || 1),
        ),
        coins: this.money(entry.amount),
        coinValue: this.money(metadata.coinValue || 1),
        referralCode: metadata.code || null,
        status: entry.status,
      };
    });
  }

  async findOrderUsers(orders, items) {
    const ids = new Set();
    orders.forEach((order) => {
      if (order.buyer_id) ids.add(String(order.buyer_id));
    });
    items.forEach((item) => {
      if (item.seller_id) ids.add(String(item.seller_id));
    });

    const objectIds = [...ids].filter((id) => UserModel.db.base.Types.ObjectId.isValid(id));
    if (!objectIds.length) {
      return new Map();
    }

    const users = await UserModel.find({ _id: { $in: objectIds } })
      .select("email phone role profile sellerProfile accountStatus ownerSellerId parentSellerId")
      .lean();

    return new Map(users.map((user) => [String(user._id), this.toUserSummary(user)]));
  }

  toUserSummary(user) {
    const sellerProfile = user.sellerProfile || {};
    const firstName = user.profile?.firstName || null;
    const lastName = user.profile?.lastName || null;
    const fullName = [firstName, lastName].filter(Boolean).join(" ") ||
      sellerProfile.displayName || sellerProfile.businessName || user.email || "User";
    return {
      id: String(user._id),
      displayName: fullName,
      fullName,
      firstName,
      lastName,
      businessName: sellerProfile.businessName || sellerProfile.displayName || null,
      email: user.email || null,
      phone: user.phone || null,
      role: user.role || null,
      profile: user.profile || {},
      accountStatus: user.accountStatus || null,
      ownerSellerId: user.ownerSellerId || null,
      parentSellerId: user.parentSellerId || null,
      sellerProfile: {
        displayName: sellerProfile.displayName || null,
        businessName: sellerProfile.businessName || null,
        legalBusinessName: sellerProfile.legalBusinessName || null,
        supportEmail: sellerProfile.supportEmail || null,
        supportPhone: sellerProfile.supportPhone || null,
        kycStatus: sellerProfile.kycStatus || null,
        bankVerificationStatus: sellerProfile.bankVerificationStatus || null,
        goLiveStatus: sellerProfile.goLiveStatus || null,
      },
    };
  }

  groupBy(rows, key) {
    const grouped = new Map();
    rows.forEach((row) => {
      const groupKey = row[key];
      if (!grouped.has(groupKey)) {
        grouped.set(groupKey, []);
      }
      grouped.get(groupKey).push(row);
    });
    return grouped;
  }

  async addNote(orderId, payload) {
    const [note] = await knex("order_notes")
      .insert({
        id: uuidv4(),
        order_id: orderId,
        actor_id: payload.actorId || null,
        actor_role: payload.actorRole || null,
        visibility: payload.visibility || "internal",
        note: payload.note,
      })
      .returning("*");
    return note || null;
  }

  async insertStatusHistory(client, payload) {
    await client("order_status_history").insert({
      id: uuidv4(),
      order_id: payload.orderId,
      from_status: payload.fromStatus || null,
      to_status: payload.toStatus,
      actor_id: payload.actorId || null,
      actor_role: payload.actorRole || null,
      reason: payload.reason || null,
      note: payload.note || null,
      metadata: this.jsonb(payload.metadata),
    });
  }
}

module.exports = { OrderRepository };
