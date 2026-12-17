const { allocateItemShipping, selectedItemComponent } = require("../../../shared/domain/item-money-allocation");
const { selectOrderItems } = require("../../../shared/domain/order-request-lock");
const { withOrderActionLock, assertNoActiveRequests } = require("../../../shared/domain/order-action-guard");
const { isDoorstepReturn, replacementResolution, validateDoorstepInspection, assertDoorstepTracking } = require("../../../shared/domain/doorstep-return");
const { forwardDeliveryProgress } = require("../../../shared/domain/order-fulfillment");
const { isOpenReturn } = require("../../../shared/domain/return-lifecycle");
const { v4: uuidv4 } = require("uuid");
const { ReturnModel } = require("../models/return.model");
const { UserModel } = require("../../user/models/user.model");
const { logger } = require("../../../shared/logger/logger");
const { AppError } = require("../../../shared/errors/app-error");
const { ORDER_STATUS, PAYMENT_STATUS } = require("../../../shared/domain/commerce-constants");
const { OrderRepository } = require("../../order/repositories/order.repository");
const { WalletService } = require("../../wallet/services/wallet.service");
const { InventoryService } = require("../../inventory/services/inventory.service");
const { TaxService } = require("../../tax/services/tax.service");
const { CommissionService } = require("../../seller/services/commission.service");
const { DeliveryRepository } = require("../../delivery/repositories/delivery.repository");
const { makeEvent } = require("../../../contracts/events/event");
const { DOMAIN_EVENTS } = require("../../../contracts/events/domain-events");
const { eventPublisher } = require("../../../infrastructure/events/event-publisher");
const { RazorpayProvider } = require("../../../infrastructure/payments/providers/razorpay.provider");
const { commerceSettingsService } = require("../../admin/services/commerce-settings.service");
const { knex } = require("../../../infrastructure/postgres/postgres-client");
const { prorateMoney } = require("../../../shared/domain/quantity-allocation");

const VALID_TRANSITIONS = {
  requested: ["approved", "rejected", "closed"],
  approved: ["reverse_pickup_scheduled", "manual_ship_back", "received", "closed"],
  reverse_pickup_scheduled: ["pickup_failed", "in_reverse_transit", "received", "closed"],
  pickup_failed: ["reverse_pickup_scheduled", "manual_ship_back", "closed"],
  manual_ship_back: ["shipped_back", "in_reverse_transit", "received", "closed"],
  shipped_back: ["in_reverse_transit", "received", "closed"],
  in_reverse_transit: ["pickup_failed", "received", "closed"],
  received: ["qc_passed", "qc_failed", "qc_completed", "replacement_requested", "replacement_created", "replacement_shipped", "replacement_delivered", "closed"],
  qc_passed: ["refund_pending", "replacement_requested", "replacement_pending", "closed"],
  qc_completed: ["refund_pending", "replacement_requested", "replacement_pending", "closed"],
  qc_failed: ["qc_passed", "qc_completed", "qc_failure_upheld", "replacement_requested", "replacement_created", "replacement_shipped", "replacement_delivered", "closed"],
  qc_failure_upheld: ["closed"],
  refund_pending: ["refunded", "refund_failed", "partially_refunded", "closed"],
  refund_failed: ["refund_pending", "refunded", "closed"],
  partially_refunded: ["refund_pending", "refunded", "closed"],
  replacement_requested: ["replacement_pending", "replacement_created", "qc_passed", "qc_completed", "closed"],
  replacement_pending: ["replacement_created", "closed"],
  replacement_created: ["replacement_shipped", "closed"],
  replacement_shipped: ["replacement_delivered", "closed"],
  replacement_delivered: ["replaced", "closed"],
  refunded: ["closed"],
  replaced: ["closed"],
  rejected: ["closed"],
};

const RETURN_REASONS = new Set([
  "defective",
  "damaged_in_transit",
  "wrong_item",
  "missing_parts",
  "size_issue",
  "quality_issue",
  "not_as_described",
  "changed_mind",
  "other",
]);

const { LOGISTICS_STATES, shipmentBelongsToReturn, assertReverseTrackingTransition, projectReverseReturn } = require("../../../shared/domain/reverse-return-tracking");

class ReturnServiceClass {
  constructor({
    orderRepository = new OrderRepository(),
    walletService = new WalletService(),
    inventoryService = new InventoryService(),
    taxService = new TaxService({ orderRepository }),
    commissionService = CommissionService,
    deliveryRepository = new DeliveryRepository(),
    razorpayProvider = new RazorpayProvider(),
  } = {}) {
    this.orderRepository = orderRepository;
    this.walletService = walletService;
    this.inventoryService = inventoryService;
    this.taxService = taxService;
    this.commissionService = commissionService;
    this.deliveryRepository = deliveryRepository;
    this.razorpayProvider = razorpayProvider;
  }

  parseJson(value, fallback = {}) {
    if (!value) return fallback;
    if (typeof value === "object") return value;
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  }

  round(value) {
    return Number(Number(value || 0).toFixed(2));
  }

  makeReturnNumber() {
    return `RMA-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
  }

  getReturnId(returnRequest = {}) {
    return String(returnRequest._id || returnRequest.id || "");
  }

  getReturnMetadata(returnRequest = {}) {
    return {
      returnId: this.getReturnId(returnRequest),
      returnNumber: returnRequest.returnNumber || null,
      sellerId: returnRequest.sellerId || null,
      status: returnRequest.status || null,
    };
  }

  userDisplayName(user = {}) {
    const profileName = [user.profile?.firstName, user.profile?.lastName]
      .filter(Boolean)
      .join(" ");
    return user.sellerProfile?.displayName ||
      user.sellerProfile?.businessName ||
      profileName ||
      user.email ||
      null;
  }

  toReturnUserSummary(user = {}) {
    if (!user?._id) return null;
    const displayName = this.userDisplayName(user);
    return {
      id: String(user._id),
      name: displayName,
      displayName,
      fullName: [user.profile?.firstName, user.profile?.lastName].filter(Boolean).join(" ") || displayName,
      businessName: user.sellerProfile?.businessName || user.sellerProfile?.displayName || null,
      email: user.email || null,
      phone: user.phone || null,
    };
  }

  snapshotDisplayName(snapshot = {}) {
    return snapshot.displayName ||
      snapshot.fullName ||
      snapshot.name ||
      [snapshot.firstName || snapshot.profile?.firstName, snapshot.lastName || snapshot.profile?.lastName]
        .filter(Boolean)
        .join(" ") ||
      snapshot.businessName ||
      snapshot.email ||
      null;
  }

  async enrichReturnDetail(response = {}) {
    if (response.reverseShipment?.shipmentId) {
      const shipment = await this.deliveryRepository.findShipmentById(response.reverseShipment.shipmentId);
      if (shipment) response = projectReverseReturn(response, shipment);
    }
    const userIds = new Set([
      response.buyerId,
      response.sellerId,
      ...(response.items || []).map((item) => item.sellerId),
    ].map((id) => String(id || "")).filter(Boolean));
    const objectIds = [...userIds].filter((id) => UserModel.db.base.Types.ObjectId.isValid(id));

    const [order, users] = await Promise.all([
      response.orderId
        ? this.orderRepository.findById(response.orderId).catch(() => null)
        : Promise.resolve(null),
      objectIds.length
        ? UserModel.find({ _id: { $in: objectIds } })
          .select("email phone profile sellerProfile")
          .lean()
          .catch(() => [])
        : Promise.resolve([]),
    ]);

    const usersById = new Map(
      users.map((user) => [String(user._id), this.toReturnUserSummary(user)]),
    );
    const buyerSnapshot = response.buyerSnapshot || {};
    const buyer = usersById.get(String(response.buyerId || "")) || buyerSnapshot;
    const seller = usersById.get(String(response.sellerId || "")) || response.seller || null;

    return {
      ...response,
      orderNumber: response.orderNumber || order?.order_number || order?.orderNumber || null,
      paymentProvider: response.paymentProvider || order?.payment_provider || order?.paymentProvider || null,
      paymentStatus: response.paymentStatus || order?.payment_status || order?.paymentStatus || null,
      isCod: String(response.paymentProvider || order?.payment_provider || order?.paymentProvider || "").toLowerCase() === "cod",
      buyer,
      buyerName: this.snapshotDisplayName(buyer),
      buyerEmail: buyer?.email || buyerSnapshot.email || null,
      buyerPhone: buyer?.phone || buyerSnapshot.phone || null,
      seller,
      sellerName: this.snapshotDisplayName(seller || {}),
      items: (response.items || []).map((item) => {
        const itemSeller = usersById.get(String(item.sellerId || "")) || null;
        return {
          ...item,
          seller: itemSeller,
          sellerName: this.snapshotDisplayName(itemSeller || {}) || item.sellerName || null,
        };
      }),
    };
  }

  async markOrderReturnRequested(order = {}, returnRequests = [], actor = {}) {
    if (!order?.id) return null;
    const metadata = this.parseJson(order.metadata, {});
    const returnIds = returnRequests.map((item) => this.getReturnId(item)).filter(Boolean);
    const existingIds = Array.isArray(metadata.returnLifecycle?.returnIds)
      ? metadata.returnLifecycle.returnIds
      : [];
    const nextReturnIds = Array.from(new Set([...existingIds, ...returnIds]));
    const now = new Date().toISOString();

    return this.orderRepository.updateStatus(order.id, ORDER_STATUS.RETURN_REQUESTED, {
      actorId: actor.userId || null,
      actorRole: actor.role || null,
      reason: "return_requested",
      paymentStatus: order.payment_status,
      deliveryStatus: order.delivery_status,
      metadata: {
        returnIds,
        returnStatus: ORDER_STATUS.RETURN_REQUESTED,
      },
      orderMetadata: {
        returnLifecycle: {
          ...(metadata.returnLifecycle || {}),
          status: ORDER_STATUS.RETURN_REQUESTED,
          paymentStatus: order.payment_status,
          returnIds: nextReturnIds,
          openReturnCount: nextReturnIds.length,
          lastReturnId: returnIds[returnIds.length - 1] || metadata.returnLifecycle?.lastReturnId || null,
          previousOrderStatus: [ORDER_STATUS.RETURN_REQUESTED, ORDER_STATUS.RETURN_APPROVED].includes(order.status)
            ? metadata.returnLifecycle?.previousOrderStatus || null : order.status,
          requestedAt: metadata.returnLifecycle?.requestedAt || now,
          updatedAt: now,
        },
      },
    });
  }

  isCompletedReturn(returnRequest = {}) {
    const status = returnRequest.status;
    const refundStatus = returnRequest.refund?.status;
    return Boolean(
      returnRequest.refundedAt ||
      refundStatus === "completed" ||
      ["refunded", "replaced"].includes(status) ||
      (status === "closed" && ["completed", "not_required"].includes(refundStatus)),
    );
  }

  isReturnQuantityBlocking(returnRequest = {}) {
    const status = String(returnRequest.status || "").toLowerCase();
    const refundStatus = String(returnRequest.refund?.status || "").toLowerCase();
    if (["rejected", "qc_failure_upheld"].includes(status)) return false;
    if (status === "closed" && !["completed", "not_required"].includes(refundStatus)) return false;
    return true;
  }

  getReturnRefundedAmount(returnRequest = {}) {
    if (!this.isCompletedReturn(returnRequest)) return 0;
    return this.round(returnRequest.refund?.refundedAmount || returnRequest.refundAmount || 0);
  }

  buildReturnItemKey(item = {}) {
    return [
      item.orderItemId || "",
      item.productId || "",
      item.variantSku || item.variantId || "",
    ].join(":");
  }

  async buildOrderReturnLifecycle(orderId) {
    const order = await this.orderRepository.findByIdWithItems(orderId);
    if (!order) return null;

    const returnRequests = await ReturnModel.find({
      orderId,
      status: { $ne: "rejected" },
    }).lean();

    const orderItems = order.items || [];
    const totalQuantity = orderItems.reduce((sum, item) => {
      const quantity = Number(item.quantity || 0);
      const cancelledQuantity = Number(item.cancelled_quantity || 0);
      return sum + Math.max(quantity - cancelledQuantity, 0);
    }, 0);
    const orderItemIds = new Set(orderItems.map((item) => String(item.id || "")));
    const returnedQuantityByItem = new Map();
    let refundedAmount = 0;
    let completedReturnCount = 0;
    let openReturnCount = 0;

    returnRequests.forEach((returnRequest) => {
      const completed = this.isCompletedReturn(returnRequest);
      if (completed) {
        completedReturnCount += 1;
        refundedAmount = this.round(refundedAmount + this.getReturnRefundedAmount(returnRequest));
      } else if (isOpenReturn(returnRequest)) {
        openReturnCount += 1;
      }

      // Replacements resolve the claim but are not final returned quantities.
      if (!completed || returnRequest.status === "replaced" ||
        (returnRequest.status === "closed" && returnRequest.refund?.status === "not_required")) return;
      (returnRequest.items || []).forEach((item) => {
        const orderItemId = String(item.orderItemId || "");
        const key = orderItemIds.has(orderItemId)
          ? orderItemId
          : this.buildReturnItemKey(item);
        const quantity = Number(
          (returnRequest.collectionQc?.collectedAt ? (item.collectedQuantity ?? 0) : null) ??
          (item.receivedQuantity || item.approvedQuantity ||
          item.requestedQuantity ||
          item.quantity ||
          0),
        );
        returnedQuantityByItem.set(key, (returnedQuantityByItem.get(key) || 0) + Math.max(quantity, 0));
      });
    });

    const returnedQuantity = Array.from(returnedQuantityByItem.values())
      .reduce((sum, quantity) => sum + quantity, 0);
    const refundableAmount = this.round(Math.max(
      Number(order.payable_amount || 0),
      Number(order.total_amount || 0),
    ));
    const hasFullQuantityReturn = totalQuantity > 0 && returnedQuantity >= totalQuantity;
    const hasFullAmountRefund = refundableAmount > 0 && refundedAmount >= this.round(refundableAmount - 0.01);
    const paymentStatus = refundedAmount > 0
      ? (hasFullAmountRefund ? PAYMENT_STATUS.REFUNDED : PAYMENT_STATUS.PARTIALLY_REFUNDED)
      : order.payment_status;
    const shipments = order.relations?.shipments || [];
    const activeItems = orderItems.filter((item) => Number(item.quantity || 0) > Number(item.cancelled_quantity || 0));
    const delivery = forwardDeliveryProgress(orderItems, shipments);
    const allDelivered = delivery.allDelivered || (!shipments.length && activeItems.length > 0 &&
      (activeItems.every((item) => item.delivered_at) || order.delivery_status === "delivered"));
    const previousStatus = this.parseJson(order.metadata, {}).returnLifecycle?.previousOrderStatus;
    const restoredStatus = allDelivered
      ? (previousStatus === ORDER_STATUS.FULFILLED ? ORDER_STATUS.FULFILLED : ORDER_STATUS.DELIVERED)
      : (delivery.aggregateDeliveryStatus || ["partially_delivered", "in_transit", "out_for_delivery"].includes(order.delivery_status))
        ? ORDER_STATUS.SHIPPED : order.status;
    const status = hasFullQuantityReturn
      ? ORDER_STATUS.RETURNED
      : openReturnCount > 0
        ? ORDER_STATUS.RETURN_REQUESTED
        : refundedAmount > 0 || returnedQuantity > 0
          ? ORDER_STATUS.PARTIALLY_RETURNED
          : [ORDER_STATUS.RETURN_REQUESTED, ORDER_STATUS.RETURN_APPROVED].includes(order.status) && !returnRequests.some(isOpenReturn)
            ? restoredStatus
            : order.status;

    return {
      order,
      lifecycle: {
        status,
        paymentStatus,
        refundedAmount,
        refundableAmount,
        returnedQuantity,
        totalQuantity,
        completedReturnCount,
        openReturnCount,
        returnIds: returnRequests.map((item) => this.getReturnId(item)).filter(Boolean),
        lastReturnId: returnRequests[0] ? this.getReturnId(returnRequests[0]) : null,
        fullQuantityReturned: hasFullQuantityReturn,
        fullAmountRefunded: hasFullAmountRefund,
        updatedAt: new Date().toISOString(),
      },
    };
  }

  async syncParentOrderAfterReturnRefund(returnRequest, actor = {}) {
    const result = await this.buildOrderReturnLifecycle(returnRequest.orderId);
    if (!result) return null;

    const { order, lifecycle } = result;
    const returnMetadata = this.getReturnMetadata(returnRequest);
    const updatedOrder = await this.orderRepository.updateStatus(order.id, lifecycle.status, {
      actorId: actor.userId || null,
      actorRole: actor.role || null,
      reason: "return_refund_completed",
      paymentStatus: lifecycle.paymentStatus,
      deliveryStatus: order.delivery_status,
      metadata: {
        ...returnMetadata,
        refundAmount: returnRequest.refundAmount || 0,
        parentOrderStatus: lifecycle.status,
        parentPaymentStatus: lifecycle.paymentStatus,
      },
      orderMetadata: {
        returnLifecycle: lifecycle,
      },
    });

    if ([PAYMENT_STATUS.REFUNDED, PAYMENT_STATUS.PARTIALLY_REFUNDED].includes(lifecycle.paymentStatus)) {
      await this.orderRepository.updatePaymentsForOrderReturnRefund(order.id, {
        status: lifecycle.paymentStatus,
        metadata: {
          ...returnMetadata,
          refundedAmount: lifecycle.refundedAmount,
          refundableAmount: lifecycle.refundableAmount,
          paymentStatus: lifecycle.paymentStatus,
          orderStatus: lifecycle.status,
        },
      });
    }

    return updatedOrder;
  }

  async syncParentOrderAfterReturnApproval(returnRequest, actor = {}) {
    const order = await this.orderRepository.findById(returnRequest.orderId);
    if (!order) return null;
    const metadata = this.parseJson(order.metadata, {});
    const now = new Date().toISOString();
    const returnId = this.getReturnId(returnRequest);
    const existingIds = Array.isArray(metadata.returnLifecycle?.returnIds)
      ? metadata.returnLifecycle.returnIds
      : [];
    const returnIds = Array.from(new Set([...existingIds, returnId].filter(Boolean)));

    return this.orderRepository.updateStatus(order.id, ORDER_STATUS.RETURN_APPROVED, {
      actorId: actor.userId || null,
      actorRole: actor.role || null,
      reason: "return_approved",
      note: "Seller approved the return request",
      paymentStatus: order.payment_status,
      deliveryStatus: order.delivery_status,
      metadata: {
        returnId,
        returnStatus: ORDER_STATUS.RETURN_APPROVED,
        approvedAmount: returnRequest.refund?.approvedAmount || returnRequest.refundAmount || 0,
      },
      orderMetadata: {
        returnLifecycle: {
          ...(metadata.returnLifecycle || {}),
          status: ORDER_STATUS.RETURN_APPROVED,
          returnIds,
          lastReturnId: returnId || metadata.returnLifecycle?.lastReturnId || null,
          approvedAt: returnRequest.approvedAt || now,
          updatedAt: now,
        },
      },
    });
  }

  async getReturnOrThrow(returnId) {
    const returnRequest = await ReturnModel.findById(returnId);
    if (!returnRequest) throw new AppError("Return not found", 404);
    if (returnRequest.reverseShipment?.shipmentId) {
      const shipment = await this.deliveryRepository.findShipmentById(returnRequest.reverseShipment.shipmentId);
      if (shipment) {
        const projected = projectReverseReturn(returnRequest.toObject(), shipment);
        returnRequest.set({ status: projected.status, reverseShipment: projected.reverseShipment,
          items: projected.items, ...(projected.receivedAt ? { receivedAt: projected.receivedAt } : {}) });
      }
    }
    return returnRequest;
  }

  validateTransition(current, next) {
    if (current === next) return;
    if (!VALID_TRANSITIONS[current]?.includes(next)) {
      throw new AppError(`Invalid return status transition from ${current} to ${next}`, 409);
    }
  }

  isAdmin(actor = {}) {
    return ["admin", "sub-admin", "super-admin"].includes(actor.role) || actor.isSuperAdmin;
  }

  isSeller(actor = {}) {
    return ["seller", "seller-admin", "seller-sub-admin"].includes(actor.role);
  }

  assertAdmin(actor = {}, action = "perform this action") {
    if (!this.isAdmin(actor)) {
      throw new AppError(`Only an administrator can ${action}`, 403);
    }
  }

  assertSeller(actor = {}, action = "perform this return operation") {
    if (!this.isSeller(actor)) {
      throw new AppError(`Only the assigned seller can ${action}`, 403);
    }
  }

  async assertCanView(returnRequest, actor) {
    if (this.isAdmin(actor) || String(returnRequest.buyerId) === String(actor.userId)) return;
    if (this.isSeller(actor)) {
      const sellerId = String(actor.ownerSellerId || actor.sellerId || actor.userId);
      const organizationId = actor.organizationId ? String(actor.organizationId) : null;
      if ((returnRequest.items || []).some((item) =>
        String(item.sellerId) === sellerId &&
        (!organizationId || !item.organizationId || String(item.organizationId) === organizationId),
      )) return;
    }
    throw new AppError("You are not allowed to view this return", 403);
  }

  async assertCanManage(returnRequest, actor) {
    if (this.isAdmin(actor)) return;
    if (this.isSeller(actor)) {
      const sellerId = String(actor.ownerSellerId || actor.sellerId || actor.userId);
      const itemSellerIds = new Set((returnRequest.items || []).map((item) => String(item.sellerId || "")));
      const itemOrganizationIds = new Set(
        (returnRequest.items || [])
          .map((item) => String(item.organizationId || returnRequest.organizationId || ""))
          .filter(Boolean),
      );
      const organizationMatches = !actor.organizationId ||
        itemOrganizationIds.size === 0 ||
        (itemOrganizationIds.size <= 1 && itemOrganizationIds.has(String(actor.organizationId)));
      if (itemSellerIds.size === 1 && itemSellerIds.has(sellerId) && organizationMatches) return;
    }
    throw new AppError("You are not allowed to manage this return", 403);
  }

  appendTimeline(returnRequest, status, actor = {}, payload = {}) {
    returnRequest.updatedBy = actor.userId || returnRequest.updatedBy || null;
    returnRequest.timeline.push({
      status,
      actorId: actor.userId || null,
      actorRole: actor.role || null,
      reason: payload.reason || null,
      note: payload.note || payload.notes || null,
      metadata: payload.metadata || {},
      at: new Date(),
    });
  }

  resolveDeliveredAt(order = {}) {
    const delivered = [...(order.timeline || [])]
      .reverse()
      .find((entry) => ["delivered", "fulfilled", "completed"].includes(entry.to_status || entry.toStatus));
    return new Date(delivered?.created_at || delivered?.createdAt || order.updated_at || order.created_at || Date.now());
  }

  resolveOrderItemDeliveredAt(order = {}, item = {}) {
    if (item.delivered_at) return new Date(item.delivered_at);
    const itemId = String(item.id || "");
    const shipment = (order.relations?.shipments || order.shipments || []).find((entry) => {
      if (!["delivered", "fulfilled", "completed"].includes(String(entry.status || "").toLowerCase())) return false;
      const metadata = this.parseJson(entry.metadata, {});
      return Array.isArray(metadata.orderItemIds) && metadata.orderItemIds.map(String).includes(itemId);
    });
    return new Date(
      shipment?.delivered_at || shipment?.deliveredAt || shipment?.updated_at || shipment?.updatedAt || this.resolveDeliveredAt(order),
    );
  }

  getAllowedReturnResolutions(policy = {}) {
    if (policy.returnable === false || policy.eligible === false || policy.type === "non_returnable") return [];
    if (policy.type === "replacement_only" || policy.resolution === "replacement") return ["replacement"];
    if (policy.resolution === "refund") return ["refund"];
    if (Array.isArray(policy.allowedResolutions)) return policy.allowedResolutions;
    return ["refund", "replacement"];
  }

  getReturnAllowedResolutions(returnRequest = {}) {
    const policies = (returnRequest.items || []).map(item => item.policySnapshot || {});
    if (!policies.length) policies.push(returnRequest.policySnapshot || {});
    return ["refund", "replacement"].filter(resolution => policies.every(policy =>
      this.getAllowedReturnResolutions({ ...(returnRequest.policySnapshot || {}), ...policy }).includes(resolution),
    ));
  }

  assertReturnResolutionAllowed(returnRequest, resolution) {
    const normalized = resolution === "exchange" ? "replacement" : resolution === "store_credit" ? "refund" : resolution;
    if (!this.getReturnAllowedResolutions(returnRequest).includes(normalized)) {
      throw new AppError("The product return policy does not allow this resolution", 409);
    }
  }

  async resolveReturnPolicy(order, orderItems) {
    const commerceSettings = await commerceSettingsService.getSettings();
    const deliveredAt = this.resolveDeliveredAt(order);
    const policies = orderItems.map((item) => {
      const snapshot = this.parseJson(item.product_snapshot, {});
      const storedPolicy = this.parseJson(item.return_policy_snapshot, {});
      const productPolicy = {
        ...(snapshot.returnPolicy || snapshot.return_policy || snapshot.commercialPolicy?.returnPolicy || {}),
        ...storedPolicy,
      };
      const returnable = productPolicy.returnable ?? productPolicy.eligible ?? item.returnable ?? true;
      const returnWindowDays = returnable
        ? Math.max(Number(productPolicy.returnWindowDays ?? productPolicy.days ?? item.return_window_days ?? commerceSettings.returns?.defaultWindowDays ?? 7), 0)
        : 0;
      const itemDeliveredAt = new Date(
        item.delivered_at || storedPolicy.deliveredAt || this.resolveOrderItemDeliveredAt(order, item) || deliveredAt,
      );
      const eligibleUntil = new Date(item.return_eligible_until || storedPolicy.eligibleUntil || itemDeliveredAt);
      if (!item.return_eligible_until && !storedPolicy.eligibleUntil) eligibleUntil.setTime(eligibleUntil.getTime() + Math.round(returnWindowDays * 1440) * 60000);
      return { ...productPolicy, returnable, returnWindowDays, deliveredAt: itemDeliveredAt, eligibleUntil };
    });
    if (policies.some((policy) => policy.returnable === false || policy.eligible === false)) {
      throw new AppError("One or more selected items are not returnable", 409);
    }
    const expiredPolicy = policies.find((policy) => policy.eligibleUntil.getTime() < Date.now());
    if (expiredPolicy) {
      throw new AppError(`Return window expired on ${expiredPolicy.eligibleUntil.toISOString()}`, 409);
    }
    const returnWindowDays = Math.max(...policies.map((policy) => policy.returnWindowDays), 0);
    const eligibleUntil = policies.reduce((latest, policy) => latest > policy.eligibleUntil ? latest : policy.eligibleUntil, deliveredAt);
    const allowedResolutions = ["refund", "replacement"].filter(resolution =>
      policies.every(policy => this.getAllowedReturnResolutions(policy).includes(resolution)),
    );
    return {
      returnable: true,
      allowedResolutions,
      returnWindowDays,
      deliveredAt,
      eligibleUntil,
      shippingPaidBy: policies.find((policy) => policy.shippingPaidBy)?.shippingPaidBy || "seller",
      requiresQc: !policies.some((policy) => policy.requiresQc === false),
      source: "product_item_policies",
      sellerPolicyWindows: policies.map((policy) => ({
        returnWindowDays: policy.returnWindowDays,
        eligibleUntil: policy.eligibleUntil,
      })),
    };
  }

  getOrderItemReturnPolicy(orderItem = {}, fallback = {}) {
    const snapshot = this.parseJson(orderItem.product_snapshot, {});
    const policy = {
      ...(snapshot.returnPolicy || snapshot.return_policy || snapshot.commercialPolicy?.returnPolicy || {}),
      ...this.parseJson(orderItem.return_policy_snapshot, {}),
    };
    const returnable = policy.returnable ?? policy.eligible ?? orderItem.returnable ?? fallback.returnable ?? true;
    const returnWindowDays = returnable
      ? Number(policy.returnWindowDays ?? policy.days ?? orderItem.return_window_days ?? fallback.returnWindowDays ?? 7)
      : 0;

    return {
      ...policy,
      allowedResolutions: this.getAllowedReturnResolutions(policy),
      returnable,
      eligible: returnable,
      returnWindowDays,
      eligibleUntil: orderItem.return_eligible_until || fallback.eligibleUntil || null,
      deliveredAt: orderItem.delivered_at || fallback.deliveredAt || null,
      requiresImages: Boolean(policy.requiresImages || policy.requires_images),
      inspectionRequired: policy.inspectionRequired ?? policy.requiresQc ?? fallback.requiresQc ?? true,
      source: policy.source || "product_snapshot",
    };
  }

  findOrderItem(orderItems, requestedItem) {
    if (requestedItem.orderItemId) {
      return orderItems.find((candidate) => String(candidate.id) === String(requestedItem.orderItemId));
    }
    return orderItems.find((candidate) => {
      return String(candidate.product_id) === String(requestedItem.productId) &&
        (!requestedItem.variantSku || String(candidate.variant_sku || "") === String(requestedItem.variantSku || "")) &&
        (!requestedItem.variantId || String(candidate.variant_id || "") === String(requestedItem.variantId || ""));
    });
  }

  isOrderItemDelivered(order = {}, orderItem = {}) {
    if (orderItem.delivered_at || ["delivered", "fulfilled", "completed"].includes(orderItem.delivery_status)) {
      return true;
    }

    const itemId = String(orderItem.id || "");
    const sellerId = String(orderItem.seller_id || "platform");
    const organizationId = String(orderItem.organization_id || "");
    const shipments = order.relations?.shipments || order.shipments || [];
    const forwardShipment = shipments.find((shipment) => {
      if (String(shipment.direction || "forward") === "reverse") return false;
      const metadata = this.parseJson(shipment.metadata, {});
      const shipmentItemIds = Array.isArray(metadata.orderItemIds)
        ? metadata.orderItemIds.map(String)
        : [];
      if (shipmentItemIds.length) return shipmentItemIds.includes(itemId);
      return String(shipment.seller_id || shipment.sellerId || "platform") === sellerId &&
        (!organizationId || String(shipment.organization_id || shipment.organizationId || metadata.organizationId || "") === organizationId);
    });

    if (forwardShipment) {
      return ["delivered", "fulfilled", "completed"].includes(String(forwardShipment.status || "").toLowerCase());
    }

    return [ORDER_STATUS.DELIVERED, ORDER_STATUS.FULFILLED, "completed"].includes(order.status);
  }

  async requestReturn(orderId, buyerId, items, reason, description, actor = {}, extra = {}) {
    return withOrderActionLock(this.orderRepository, orderId, () => this.requestReturnLocked(orderId, buyerId, items, reason, description, actor, extra));
  }

  async requestReturnLocked(orderId, buyerId, items, reason, description, actor = {}, extra = {}) {
    if (!items?.length) throw new AppError("Return items required", 400);
    if (!RETURN_REASONS.has(reason)) throw new AppError("Invalid return reason", 400);

    const order = await this.orderRepository.findByIdWithItems(orderId);
    if (!order) throw new AppError("Order not found", 404);
    if (order.buyer_id !== buyerId) throw new AppError("You can request return only for your order", 403);
    const orderItems = order.items || [];
    const matchedOrderItems = items.map((item) => {
      const orderItem = this.findOrderItem(orderItems, item);
      if (!orderItem) throw new AppError(`Product ${item.productId} is not part of this order`, 400);
      if (!this.isOrderItemDelivered(order, orderItem)) {
        throw new AppError(`Item ${item.productId} is not delivered yet`, 409);
      }
      return orderItem;
    });
    await assertNoActiveRequests(this.orderRepository, orderId, matchedOrderItems);
    const policySnapshot = await this.resolveReturnPolicy(order, matchedOrderItems);
    const requestedResolution = extra.resolution || policySnapshot.allowedResolutions[0];
    const normalizedResolution = requestedResolution === "exchange" ? "replacement" : requestedResolution === "store_credit" ? "refund" : requestedResolution;
    if (!policySnapshot.allowedResolutions.includes(normalizedResolution)) {
      throw new AppError("The selected resolution is not allowed for one or more selected products", 409);
    }
    const commerceSettings = await commerceSettingsService.getSettings();
    const existingReturns = await ReturnModel.find({ orderId, status: { $ne: "rejected" } }).lean();
    const requestedOrderItemIds = new Set();

    const normalizedItems = items.map((item, index) => {
      const orderItem = matchedOrderItems[index];
      const orderItemId = String(orderItem.id || "");
      if (requestedOrderItemIds.has(orderItemId)) {
        throw new AppError("The same order item cannot be included more than once", 409, null, "DUPLICATE_RETURN_ITEM");
      }
      requestedOrderItemIds.add(orderItemId);
      const quantity = Number(item.quantity || 0);
      if (!Number.isInteger(quantity) || quantity <= 0) {
        throw new AppError("Return quantity must be a positive whole number", 400);
      }
      const alreadyReturned = existingReturns.reduce((sum, returnDoc) => {
        if (!this.isReturnQuantityBlocking(returnDoc)) return sum;
        const matched = (returnDoc.items || []).find((candidate) => {
          if (candidate.orderItemId) {
            return String(candidate.orderItemId) === String(orderItem.id || "");
          }
          return String(candidate.productId) === String(orderItem.product_id) &&
            String(candidate.variantSku || candidate.variantId || "") ===
              String(orderItem.variant_sku || orderItem.variant_id || "");
        });
        return sum + Number(matched?.approvedQuantity || matched?.requestedQuantity || matched?.quantity || 0);
      }, 0);
      const cancelledQuantity = Number(orderItem.cancelled_quantity || 0);
      const availableQty = Number(orderItem.quantity || 0) - cancelledQuantity - alreadyReturned;
      if (quantity > availableQty) {
        const reasons = [
          cancelledQuantity > 0 ? `${cancelledQuantity} unit(s) already cancelled` : null,
          alreadyReturned > 0 ? `${alreadyReturned} unit(s) already in return/refund queue` : null,
        ].filter(Boolean).join(" and ");
        throw new AppError(
          `Only ${Math.max(availableQty, 0)} unit(s) can be returned for this item${reasons ? ` because ${reasons}` : ""}.`,
          409,
          null,
          "ITEM_ALREADY_PROCESSED",
        );
      }

      const unitPrice = Number(orderItem.unit_price || item.unitPrice || 0);
      // Use the persisted line amount because it reflects the price actually
      // charged for this order. Rebuilding it from the current/unit price can
      // overstate a refund when an item-level price adjustment was applied.
      const lineTotal = prorateMoney(orderItem.line_total, quantity, orderItem.quantity);
      const discountAmount = prorateMoney(orderItem.discount_amount, quantity, orderItem.quantity);
      const orderItemTax = Number(orderItem.tax_amount || 0);
      const taxAmount = prorateMoney(orderItemTax, quantity, orderItem.quantity);
      const orderItemTaxBreakup = this.parseJson(orderItem.tax_breakup, {});
      const shippingAllocations = allocateItemShipping({ ...order, items: orderItems });
      const itemShippingAmount = shippingAllocations[orderItems.findIndex(candidate => String(candidate.id) === String(orderItem.id))] || 0;
      // Inclusive GST is already contained in line_total. Only tax explicitly
      // charged in addition to the product price belongs on top of the refund.
      const additionalTaxAmount = prorateMoney(orderItemTaxBreakup.taxPayableAmount, quantity, orderItem.quantity);
      const itemPolicySnapshot = this.getOrderItemReturnPolicy(orderItem, policySnapshot);
      return {
        orderItemId: orderItem.id,
        productId: orderItem.product_id,
        productTitle: orderItem.product_title || "",
        productSku: orderItem.product_sku || "",
        productImage: orderItem.product_image || "",
        sellerId: orderItem.seller_id || "",
        organizationId: orderItem.organization_id || "",
        variantId: item.variantId || orderItem.variant_id || "",
        variantSku: item.variantSku || orderItem.variant_sku || "",
        quantity,
        requestedQuantity: quantity,
        approvedQuantity: 0,
        receivedQuantity: 0,
        unitPrice,
        lineTotal,
        discountAmount,
        shippingAmount: prorateMoney(itemShippingAmount, quantity, orderItem.quantity),
        taxAmount,
        additionalTaxAmount,
        refundAmount: 0,
        qcResult: "pending",
        photos: item.photos || [],
        policySnapshot: itemPolicySnapshot,
        returnWindowDays: itemPolicySnapshot.returnWindowDays,
        returnEligibleUntil: itemPolicySnapshot.eligibleUntil,
        requiresImages: itemPolicySnapshot.requiresImages,
        inspectionRequired: itemPolicySnapshot.inspectionRequired,
      };
    });

    const grouped = new Map();
    normalizedItems.forEach((item) => {
      const sellerId = String(item.sellerId || "platform");
      const organizationId = String(item.organizationId || "");
      const key = `${sellerId}:${organizationId || "default"}`;
      if (!grouped.has(key)) grouped.set(key, { sellerId, organizationId, items: [] });
      grouped.get(key).items.push(item);
    });

    const buyerSnapshot = order.relations?.buyer || { id: buyerId };
    const shippingAddress = this.parseJson(order.shipping_address, {});
    const createdReturns = [];
    for (const group of grouped.values()) {
      const { sellerId, organizationId, items: sellerItems } = group;
      const refundOptions = {
        commerceSettings,
        fullReturn: normalizedItems.length === orderItems.length && normalizedItems.every(item =>
          Number(item.quantity) === Number(orderItems.find(source => String(source.id) === String(item.orderItemId))?.quantity),
        ),
      };
      const refundBreakup = this.calculateRefundBreakup(sellerItems, order, refundOptions);
      // Preserve each product's actual shipping and fee entitlement when several
      // products share one request. Price-only weighting would move paid shipping
      // onto a free-shipping product.
      sellerItems.forEach(item => {
        item.refundAmount = this.calculateRefundBreakup([item], order, refundOptions).totalRefundAmount;
      });
      this.allocateItemRefunds(sellerItems, refundBreakup.totalRefundAmount, { setEligible: true, useCurrentRefund: true });
      const returnRequest = await ReturnModel.create({
        returnNumber: this.makeReturnNumber(),
        orderId,
        buyerId,
        sellerId,
        organizationId: organizationId || null,
        items: sellerItems,
        reason,
        resolution: requestedResolution,
        description,
        photos: extra.photos || [],
        status: "requested",
        collectionQc: { required: true, status: "pending" },
        refundAmount: refundBreakup.totalRefundAmount,
        refundBreakup,
        refund: {
          status: "not_started",
          requestedAmount: refundBreakup.totalRefundAmount,
          approvedAmount: 0,
        },
        policySnapshot,
        buyerSnapshot,
        shipFromSnapshot: shippingAddress,
        createdBy: actor.userId || buyerId,
        updatedBy: actor.userId || buyerId,
        timeline: [{
          status: "requested",
          actorId: actor.userId || buyerId,
          actorRole: actor.role || "buyer",
          reason,
          note: description || null,
          metadata: { sellerId, organizationId: organizationId || null, resolution: requestedResolution },
          at: new Date(),
        }],
      });
      createdReturns.push(returnRequest);
      await this.publishReturnEvent(DOMAIN_EVENTS.RETURN_REQUESTED_V1, returnRequest, actor);
    }

    await this.markOrderReturnRequested(order, createdReturns, actor);
    const affectedItemIds = normalizedItems.map((item) => item.orderItemId).filter(Boolean);
    if (affectedItemIds.length) {
      await knex.transaction(async (trx) => {
        const payoutRows = await trx("order_items").whereIn("id", affectedItemIds).whereNotNull("payout_id").select("payout_id");
        await trx("order_items").whereIn("id", affectedItemIds).whereNot("payout_status", "released").update({
          payout_status: "held",
          payout_hold_reason: "open_return",
        });
        await trx("seller_commissions").whereIn("order_item_id", affectedItemIds).whereNot("status", "paid").update({
          hold_reason: "open_return",
          updated_at: trx.fn.now(),
        });
        const payoutIds = [...new Set(payoutRows.map((row) => row.payout_id).filter(Boolean))];
        if (payoutIds.length) await trx("seller_payouts").whereIn("id", payoutIds).whereNotIn("status", ["completed", "failed", "cancelled"]).update({ status: "on_hold", updated_at: trx.fn.now() });
        await trx("payout_status_history").insert(affectedItemIds.map((orderItemId) => ({
          id: uuidv4(), order_id: orderId, order_item_id: orderItemId,
          from_status: "pending", to_status: "held", reason: "return_requested",
          actor_id: actor.userId || buyerId, actor_role: actor.role || "buyer",
          metadata: { returnIds: createdReturns.map((item) => String(item._id)) },
        })));
      });
    }

    logger.info({ orderId, returnIds: createdReturns.map((item) => item._id) }, "Return requested");
    return createdReturns.length === 1
      ? createdReturns[0]
      : { split: true, count: createdReturns.length, returns: createdReturns };
  }

  getOrderMoney(order = {}, keys = []) {
    const metadata = this.parseJson(order.metadata, {});
    const summary = metadata.summary || metadata.pricingSummary || metadata.checkoutSummary || {};
    for (const key of keys) {
      const value = order[key] ?? summary[key] ?? metadata[key];
      if (value !== undefined && value !== null && value !== "") return Number(value || 0);
    }
    return 0;
  }

  shouldRefundReturnComponent(policy = {}, fullReturn = false) {
    if (!fullReturn && policy.partialReturn) return true;
    return Boolean(policy.customerReturn);
  }

  resolveOrderItemShippingAmount(orderItem = {}, productSnapshot = {}) {
    const shipping = productSnapshot.shipping || {};
    if (orderItem.shipping_amount == null && orderItem.shipping_fee_amount == null &&
        (shipping.freeShipping === true || shipping.free_shipping === true)) return 0;
    return Number(
      orderItem.shipping_amount ??
      orderItem.shipping_fee_amount ??
      shipping.shippingCharge ??
      shipping.shipping_charge ??
      shipping.additionalCost ??
      shipping.additional_cost ??
      0,
    ) || 0;
  }

  calculateReturnShippingRefund(items = [], order = {}, proportion = 0) {
    const totalOrderShipping = this.getOrderMoney(order, [
      "delivery_charge_amount",
      "shipping_fee_amount",
      "deliveryChargeAmount",
      "deliveryCharge",
      "shippingFeeAmount",
    ]);
    const itemShipping = this.round(
      items.reduce((sum, item) => sum + Number(item.shippingAmount || item.shipping_amount || 0), 0),
    );
    const hasShippingAllocations = items.every(item =>
      item.shippingAmount != null || item.shipping_amount != null,
    );
    if (itemShipping > 0 || hasShippingAllocations) {
      return this.round(Math.min(itemShipping, totalOrderShipping || itemShipping));
    }
    return this.round(totalOrderShipping * proportion);
  }

  calculateRefundBreakup(items, order, options = {}) {
    const commerceSettings = options.commerceSettings || {};
    const refundPolicy = commerceSettings.returns?.refundPolicy || {};
    const itemSubtotal = this.round(items.reduce((sum, item) => sum + Number(item.lineTotal || 0), 0));
    const orderSubtotal = Number(order.subtotal_amount || 0);
    const proportion = orderSubtotal > 0 ? Math.min(itemSubtotal / orderSubtotal, 1) : 0;
    const hasItemDiscountAllocations = items.some((item) =>
      Object.prototype.hasOwnProperty.call(item, "discountAmount"),
    );
    const itemDiscounts = items.reduce((sum, item) => sum + Number(item.discountAmount || 0), 0);
    const discountReversal = this.round(
      hasItemDiscountAllocations
        ? itemDiscounts
        : Math.max(Number(order.discount_amount || 0), 0) * proportion,
    );
    const taxReversal = this.round(
      items.reduce((sum, item) => sum + Number(item.additionalTaxAmount || 0), 0),
    );
    const shippingRefund = this.shouldRefundReturnComponent(
      refundPolicy.shipping,
      Boolean(options.fullReturn),
    )
      ? this.calculateReturnShippingRefund(items, order, proportion)
      : 0;
    const platformFeeRefund = this.shouldRefundReturnComponent(
      refundPolicy.platformFee,
      Boolean(options.fullReturn),
    )
      ? selectedItemComponent(order, items, this.getOrderMoney(order, [
        "customer_platform_fee_amount",
        "customer_platform_fee",
        "customerPlatformFeeAmount",
        "customerPlatformFee",
      ]))
      : 0;
    const platformFeeTaxRefund = this.shouldRefundReturnComponent(refundPolicy.platformFee, Boolean(options.fullReturn))
      ? selectedItemComponent(order, items, this.getOrderMoney(order, [
        "customer_platform_fee_tax_amount",
        "customer_platform_fee_gst",
        "customerPlatformFeeTaxAmount",
        "customerPlatformFeeGST",
      ]))
      : 0;
    const totalRefundAmount = this.round(Math.max(
      itemSubtotal - discountReversal + taxReversal + shippingRefund + platformFeeRefund + platformFeeTaxRefund,
      0,
    ));
    const walletRefundAmount = this.round(Math.min(
      Number(order.wallet_discount_amount || 0) * proportion,
      totalRefundAmount,
    ));
    return {
      itemSubtotal,
      discountReversal,
      productPaidAmount: this.round(Math.max(itemSubtotal - discountReversal + taxReversal, 0)),
      taxReversal,
      shippingRefund,
      platformFeeRefund,
      platformFeeTaxRefund,
      walletRefundAmount,
      originalPaymentRefundAmount: this.round(totalRefundAmount - walletRefundAmount),
      totalRefundAmount,
      refundPolicySnapshot: {
        shipping: refundPolicy.shipping || {},
        platformFee: refundPolicy.platformFee || {},
      },
    };
  }

  allocateItemRefunds(items, totalRefundAmount, options = {}) {
    const weights = items.map((item) => Number(
      options.useCurrentRefund ? item.refundAmount : item.lineTotal,
    ) || 0);
    const weightTotal = weights.reduce((sum, amount) => sum + amount, 0);
    const positiveIndexes = weights
      .map((weight, index) => (weight > 0 ? index : -1))
      .filter((index) => index >= 0);
    const lastPositiveIndex = positiveIndexes[positiveIndexes.length - 1];
    let allocated = 0;
    items.forEach((item, index) => {
      const amount = weights[index] <= 0
        ? 0
        : index === lastPositiveIndex
          ? this.round(totalRefundAmount - allocated)
          : this.round(totalRefundAmount * (weights[index] / Math.max(weightTotal, 1)));
      item.refundAmount = amount;
      if (options.setEligible) item.eligibleRefundAmount = amount;
      allocated = this.round(allocated + amount);
    });
  }

  async approveReturn(returnId, refundAmount, actor = {}, payload = {}) {
    const request = await this.getReturnOrThrow(returnId);
    return withOrderActionLock(this.orderRepository, request.orderId, () => this.approveReturnLocked(returnId, refundAmount, actor, payload));
  }

  async approveReturnLocked(returnId, refundAmount, actor = {}, payload = {}) {
    const returnRequest = await this.getReturnOrThrow(returnId);
    await this.assertCanManage(returnRequest, actor);
    const order = await this.orderRepository.findByIdWithItems(returnRequest.orderId);
    await assertNoActiveRequests(this.orderRepository, returnRequest.orderId,
      selectOrderItems(order, returnRequest.items || []),
      { id: returnRequest._id || returnRequest.id, type: "return" });
    this.validateTransition(returnRequest.status, "approved");

    const approvedItems = payload.items || [];
    returnRequest.items.forEach((item) => {
      const approved = approvedItems.find((candidate) =>
        String(candidate.orderItemId || "") === String(item.orderItemId || "") ||
        (
          String(candidate.productId || "") === String(item.productId || "") &&
          String(candidate.variantSku || "") === String(item.variantSku || "")
        ),
      );
      const quantity = Number(approved?.approvedQuantity ?? approved?.quantity ?? item.requestedQuantity ?? item.quantity);
      if (!Number.isInteger(quantity) || quantity < 0 || quantity > Number(item.requestedQuantity || item.quantity || 0)) {
        throw new AppError(`Invalid approved quantity for ${item.productTitle || item.productId}`, 400);
      }
      item.approvedQuantity = quantity;
      item.refundAmount = this.round(
        Number(item.eligibleRefundAmount || item.refundAmount || 0) *
        (quantity / Math.max(Number(item.requestedQuantity || item.quantity || 1), 1)),
      );
    });
    if (!returnRequest.items.some((item) => Number(item.approvedQuantity || 0) > 0)) {
      throw new AppError("At least one return item quantity must be approved", 400);
    }

    const eligibleAmount = this.round(
      returnRequest.items.reduce((sum, item) => sum + Number(item.refundAmount || 0), 0),
    );
    // Sellers accept the physical return and quantities. They cannot select or
    // reduce the monetary refund; only an administrator controls its release.
    const approvedAmount = eligibleAmount;
    if (approvedAmount <= 0 || approvedAmount > eligibleAmount) {
      throw new AppError("Approved refund amount exceeds the eligible refund amount", 400);
    }
    this.allocateItemRefunds(returnRequest.items, approvedAmount, { useCurrentRefund: true });
    returnRequest.status = "approved";
    returnRequest.refundAmount = approvedAmount;
    returnRequest.refund.approvedAmount = approvedAmount;
    returnRequest.approvedAt = new Date();
    this.appendTimeline(returnRequest, "approved", actor, {
      ...payload,
      metadata: {
        approvedAmount,
        approvedItems: returnRequest.items.map((item) => ({
          orderItemId: item.orderItemId,
          approvedQuantity: item.approvedQuantity,
        })),
      },
    });
    await returnRequest.save();
    await this.syncParentOrderAfterReturnApproval(returnRequest, actor);
    await this.publishReturnEvent(DOMAIN_EVENTS.RETURN_APPROVED_V1, returnRequest, actor);
    return returnRequest;
  }

  async rejectReturn(returnId, reason, actor = {}) {
    const request = await this.getReturnOrThrow(returnId);
    return withOrderActionLock(this.orderRepository, request.orderId, () => this.rejectReturnLocked(returnId, reason, actor));
  }

  async rejectReturnLocked(returnId, reason, actor = {}) {
    this.assertAdmin(actor, "reject a return");
    const returnRequest = await this.getReturnOrThrow(returnId);
    await this.assertCanManage(returnRequest, actor);
    this.validateTransition(returnRequest.status, "rejected");
    returnRequest.status = "rejected";
    returnRequest.notes = reason;
    returnRequest.rejectedAt = new Date();
    this.appendTimeline(returnRequest, "rejected", actor, { reason });
    await returnRequest.save();
    await this.publishReturnEvent(DOMAIN_EVENTS.RETURN_REJECTED_V1, returnRequest, actor, { reason });
    const itemIds = (returnRequest.items || []).map((item) => item.orderItemId).filter(Boolean);
    if (itemIds.length) {
      const rows = await knex("order_items").whereIn("id", itemIds);
      for (const item of rows) {
        const nextStatus = item.payout_eligible_at && new Date(item.payout_eligible_at).getTime() <= Date.now()
          ? "eligible"
          : "pending";
        await knex("order_items").where("id", item.id).where("payout_status", "held").update({
          payout_status: nextStatus,
          payout_hold_reason: null,
        });
        await knex("seller_commissions").where("order_item_id", item.id).whereNot("status", "paid").update({ hold_reason: null, updated_at: knex.fn.now() });
      }
    }
    return returnRequest;
  }

  async scheduleReversePickup(returnId, payload = {}, actor = {}) {
    const returnRequest = await this.getReturnOrThrow(returnId);
    await this.assertCanManage(returnRequest, actor);
    if (!["approved", "pickup_failed"].includes(returnRequest.status)) {
      throw new AppError("Pickup can only be arranged after approval or a failed pickup", 409);
    }
    if (isDoorstepReturn(returnRequest) && returnRequest.collectionQc?.collectedAt) {
      throw new AppError("The inspected items have already been collected", 409);
    }
    const previousPickupShipmentId = returnRequest.status === "pickup_failed" ? returnRequest.reverseShipment?.shipmentId || null : null;
    const retryShipmentKey = returnRequest.status === "pickup_failed"
      ? `return:${returnRequest._id}:reverse-retry:${returnRequest.timeline.length}`
      : `return:${returnRequest._id}:reverse-shipment`;
    const manualShipBack = payload.mode === "manual_ship_back" || payload.manualShipBack;
    if (manualShipBack && isDoorstepReturn(returnRequest) && returnRequest.replacementShipmentId) {
      throw new AppError("Recover the dispatched doorstep replacement before switching to manual ship-back", 409);
    }
    const nextStatus = manualShipBack ? "manual_ship_back" : "reverse_pickup_scheduled";
    this.validateTransition(returnRequest.status, nextStatus);

    if (!manualShipBack) {
      if (payload.expectedDeliveryAt) {
        const arrival = new Date(payload.expectedDeliveryAt).getTime();
        const pickup = payload.pickupScheduledAt ? new Date(payload.pickupScheduledAt).getTime() : Date.now();
        if (!Number.isFinite(arrival) || arrival <= Math.max(Date.now(), pickup)) {
          throw new AppError("Expected warehouse arrival must be in the future and after pickup", 400);
        }
      }
      const order = await this.orderRepository.findByIdWithItems(returnRequest.orderId);
      const trackingNumber = payload.trackingNumber || payload.awbNumber;
      if (!payload.courierName || !trackingNumber) {
        throw new AppError("Courier name and tracking number are required for reverse pickup", 400);
      }
      const shipment = await this.deliveryRepository.createShipment({
        orderId: returnRequest.orderId,
        returnId: String(returnRequest._id),
        sellerId: returnRequest.sellerId || returnRequest.items[0]?.sellerId || "platform",
        shipmentType: "return",
        direction: "reverse",
        provider: "manual",
        courierName: payload.courierName || null,
        awbNumber: payload.awbNumber || trackingNumber,
        trackingNumber,
        trackingUrl: payload.trackingUrl || null,
        status: "initiated",
        shippingMode: payload.shippingMode || "standard",
        packageSnapshot: payload.packageSnapshot || {},
        pickupAddressSnapshot: payload.pickupAddressSnapshot || returnRequest.shipFromSnapshot || {},
        shipToSnapshot: payload.warehouseAddressSnapshot || payload.shipToSnapshot || {},
        rateSnapshot: payload.rateSnapshot || {},
        labelData: payload.labelData || {},
        expectedDeliveryAt: payload.expectedDeliveryAt || null,
        idempotencyKey: payload.idempotencyKey || retryShipmentKey,
        metadata: {
          ...(payload.metadata || {}),
          returnNumber: returnRequest.returnNumber,
          reason: returnRequest.reason,
          ...(previousPickupShipmentId ? { previousShipmentId: previousPickupShipmentId } : {}),
        },
        createdBy: actor.userId,
        updatedBy: actor.userId,
        note: payload.note || "Reverse pickup scheduled",
      });

      returnRequest.trackingNumber = shipment.tracking_number || "";
      returnRequest.shipToSnapshot = shipment.ship_to_snapshot || {};
      returnRequest.reverseShipment = {
        shipmentId: shipment.id,
        provider: shipment.provider,
        courierName: shipment.courier_name || "",
        awbNumber: shipment.awb_number || "",
        trackingNumber: shipment.tracking_number || "",
        labelUrl: shipment.label_data?.url || shipment.label_data?.labelUrl || "",
        status: shipment.status,
        pickupScheduledAt: payload.pickupScheduledAt || new Date(),
        packageSnapshot: shipment.package_snapshot || {},
        pickupAddressSnapshot: shipment.pickup_address_snapshot || {},
        warehouseAddressSnapshot: shipment.ship_to_snapshot || {},
        rateSnapshot: shipment.rate_snapshot || {},
        cost: Number(payload.cost || shipment.rate_snapshot?.amount || 0),
        metadata: shipment.metadata || {},
        events: [{
          status: shipment.status,
          note: payload.note || "Reverse pickup scheduled",
          source: "return_service",
          actorId: actor.userId,
          at: new Date(),
        }],
      };
    }

    if (isDoorstepReturn(returnRequest) && (returnRequest.collectionQc?.inspectedAt || returnRequest.collectionQc?.visitStartedAt || returnRequest.collectionQc?.exchangeFailure) && !returnRequest.collectionQc?.collectedAt) {
      const { history = [], ...previousInspection } = returnRequest.collectionQc;
      returnRequest.collectionQc = { required: true, status: "pending", history: [...history, previousInspection] };
    }
    returnRequest.status = nextStatus;
    if (manualShipBack) {
      // The failed courier package is no longer the active customer-arranged shipment.
      returnRequest.reverseShipment = {
        provider: "customer_manual", status: "manual_ship_back", events: [],
        metadata: { previousShipmentId: returnRequest.reverseShipment?.shipmentId || null },
      };
      returnRequest.trackingNumber = payload.trackingNumber || returnRequest.trackingNumber;
    }
    this.appendTimeline(returnRequest, nextStatus, actor, {
      ...payload,
      metadata: {
        shipmentId: returnRequest.reverseShipment?.shipmentId || null,
        trackingNumber: returnRequest.trackingNumber || null,
        mode: manualShipBack ? "manual_ship_back" : "reverse_pickup",
        previousShipmentId: previousPickupShipmentId,
      },
    });
    await returnRequest.save();
    await this.publishReturnStatusUpdated(returnRequest, actor, {
      shipmentId: returnRequest.reverseShipment?.shipmentId || null,
      trackingNumber: returnRequest.trackingNumber || null,
    });
    return returnRequest;
  }

  async updateReverseShipment(returnId, payload = {}, actor = {}) {
    const returnRequest = await this.getReturnOrThrow(returnId);
    await this.assertCanManage(returnRequest, actor);
    const shipmentId = payload.shipmentId || returnRequest.reverseShipment?.shipmentId;
    if (!shipmentId) throw new AppError("Reverse shipment has not been created", 409);
    if (returnRequest.collectionQc?.exchangeCompletedAt)
      throw new AppError("This exchange is complete; no further manual return shipment update is required", 409);
    assertDoorstepTracking(returnRequest, payload.status);
    const reverseShipment = await this.deliveryRepository.findShipmentById(shipmentId);
    if (!reverseShipment) throw new AppError("Reverse shipment not found", 404);
    if (!shipmentBelongsToReturn(returnRequest, reverseShipment)) {
      throw new AppError("Shipment does not belong to this return", 403);
    }
    if (!LOGISTICS_STATES.includes(returnRequest.status) && !(isDoorstepReturn(returnRequest) && returnRequest.collectionQc?.collectedAt)) {
      throw new AppError("Reverse tracking is no longer open for this return", 409);
    }
    assertReverseTrackingTransition(reverseShipment.status, payload.status);

    const result = await this.deliveryRepository.addTrackingEvent(shipmentId, {
      status: payload.status,
      eventTime: payload.eventTime || new Date(),
      location: payload.location || null,
      note: payload.note || null,
      source: payload.source || "return_admin",
      rawPayload: payload.rawPayload || {},
      deliveryException: payload.deliveryException || null,
      actorId: actor.userId,
    });
    if (!result) throw new AppError("Reverse shipment not found", 404);

    return this.syncReverseShipmentForTracking(result.shipment, actor, payload, returnRequest);
  }

  async syncReverseShipmentForTracking(shipment, actor = {}, payload = {}, existingRequest = null) {
    const returnRequest = existingRequest || await ReturnModel.findById(shipment.return_id);
    if (!returnRequest || !shipmentBelongsToReturn(returnRequest, shipment)) return null;
    assertDoorstepTracking(returnRequest, shipment.status);
    if (isDoorstepReturn(returnRequest) && returnRequest.collectionQc?.collectedAt) {
      returnRequest.reverseShipment.status = shipment.status;
      if (["delivered", "received"].includes(shipment.status) && !returnRequest.collectionQc.warehouseReceivedAt) {
        const accepted = returnRequest.collectionQc.items.filter(item => item.acceptedQuantity > 0);
        const inventoryItems = accepted.map(decision => {
          const item = returnRequest.items.find(entry => String(entry.orderItemId) === String(decision.orderItemId));
          return { ...(item.toObject?.() || item), quantity: decision.acceptedQuantity };
        });
        const sellable = inventoryItems.filter(item => item.qcResult === "sellable");
        const damaged = inventoryItems.filter(item => item.qcResult === "damaged");
        if (sellable.length) await this.inventoryService.restockForReturn(returnRequest, actor, sellable);
        if (damaged.length) await this.inventoryService.recordReturnDamage(returnRequest, actor, { notes: "Doorstep-inspected return received at warehouse" }, damaged);
        returnRequest.items.forEach(item => {
          const decision = accepted.find(entry => String(entry.orderItemId) === String(item.orderItemId));
          item.receivedQuantity = decision?.acceptedQuantity || 0;
          item.restockedQuantity = item.qcResult === "sellable" ? item.receivedQuantity : 0;
          item.damagedQuantity = item.qcResult === "damaged" ? item.receivedQuantity : 0;
        });
        returnRequest.receivedAt = new Date();
        returnRequest.collectionQc = { ...returnRequest.collectionQc, warehouseReceivedAt: new Date().toISOString() };
        this.appendTimeline(returnRequest, "warehouse_received", actor, { metadata: { shipmentId: shipment.id } });
      }
      await returnRequest.save();
      await this.publishReturnStatusUpdated(returnRequest, actor, { shipmentId: shipment.id, shipmentStatus: shipment.status });
      return returnRequest;
    }
    const projected = projectReverseReturn(returnRequest.toObject(), shipment);
    const returnStatus = projected.status;
    // Repeated tracking delivery must not duplicate timeline entries or receipt events.
    if (returnRequest.status === returnStatus && returnRequest.reverseShipment?.status === shipment.status) return returnRequest;
    const previousStatus = returnRequest.status;
    const shipmentId = shipment.id;
    payload = { ...payload, status: shipment.status };
    returnRequest.set({ status: returnStatus, reverseShipment: projected.reverseShipment,
      items: projected.items, ...(projected.receivedAt ? { receivedAt: projected.receivedAt } : {}) });
    returnRequest.reverseShipment.events = returnRequest.reverseShipment.events || [];
    returnRequest.reverseShipment.events.push({
      status: payload.status,
      location: payload.location || null,
      note: payload.note || null,
      source: payload.source || "return_admin",
      rawPayload: payload.rawPayload || {},
      actorId: actor.userId,
      at: payload.eventTime || new Date(),
    });
    this.appendTimeline(returnRequest, returnStatus, actor, {
      note: payload.note,
      metadata: { shipmentId, shipmentStatus: payload.status, location: payload.location || null },
    });
    await returnRequest.save();
    if (returnStatus === "received" && previousStatus !== "received") {
      await this.publishReturnEvent(DOMAIN_EVENTS.RETURN_RECEIVED_V1, returnRequest, actor);
    } else {
      await this.publishReturnStatusUpdated(returnRequest, actor, {
        shipmentId,
        shipmentStatus: payload.status,
        location: payload.location || null,
      });
    }
    return returnRequest;
  }

  async shipReturnBack(returnId, trackingNumber, actor = {}) {
    const returnRequest = await this.getReturnOrThrow(returnId);
    if (String(returnRequest.buyerId) !== String(actor.userId)) {
      throw new AppError("Only the buyer can mark a self-shipped return as shipped", 403);
    }
    this.validateTransition(returnRequest.status, "shipped_back");
    returnRequest.status = "shipped_back";
    returnRequest.trackingNumber = trackingNumber;
    returnRequest.reverseShipment = {
      ...(returnRequest.reverseShipment?.toObject?.() || returnRequest.reverseShipment || {}),
      provider: returnRequest.reverseShipment?.provider || "customer_manual",
      trackingNumber,
      status: "shipped_back",
      events: [
        ...(returnRequest.reverseShipment?.events || []),
        {
          status: "shipped_back",
          note: "Customer shipped the return",
          source: "buyer",
          actorId: actor.userId,
          at: new Date(),
        },
      ],
    };
    this.appendTimeline(returnRequest, "shipped_back", actor, { metadata: { trackingNumber } });
    await returnRequest.save();
    await this.publishReturnStatusUpdated(returnRequest, actor, { trackingNumber });
    return returnRequest;
  }

  async receiveReturn(returnId, payload = {}, actor = {}) {
    const returnRequest = await this.getReturnOrThrow(returnId);
    await this.assertCanManage(returnRequest, actor);
    if (returnRequest.status !== "shipped_back") {
      throw new AppError("Manual receipt can be confirmed only after the customer ships the return", 409);
    }
    this.validateTransition(returnRequest.status, "received");
    returnRequest.status = "received";
    returnRequest.notes = payload.notes || payload.note || "";
    returnRequest.receivedAt = new Date();
    const receivedItems = payload.items || [];
    returnRequest.items.forEach((item) => {
      const received = receivedItems.find((candidate) =>
        String(candidate.orderItemId || "") === String(item.orderItemId || "") ||
        (
          String(candidate.productId || "") === String(item.productId || "") &&
          String(candidate.variantSku || "") === String(item.variantSku || "")
        ),
      );
      const quantity = Number(received?.receivedQuantity ?? received?.quantity ?? item.approvedQuantity ?? item.requestedQuantity ?? item.quantity);
      if (!Number.isInteger(quantity) || quantity < 0 || quantity > Number(item.approvedQuantity || item.requestedQuantity || item.quantity || 0)) {
        throw new AppError(`Invalid received quantity for ${item.productTitle || item.productId}`, 400);
      }
      item.receivedQuantity = quantity;
    });
    this.appendTimeline(returnRequest, "received", actor, {
      note: returnRequest.notes,
      metadata: {
        receivedItems: returnRequest.items.map((item) => ({
          orderItemId: item.orderItemId,
          receivedQuantity: item.receivedQuantity,
        })),
      },
    });
    await returnRequest.save();
    await this.publishReturnEvent(DOMAIN_EVENTS.RETURN_RECEIVED_V1, returnRequest, actor);
    return returnRequest;
  }

  async startCollectionVisit(returnId, payload = {}, actor = {}) {
    const request = await this.getReturnOrThrow(returnId);
    await this.assertCanManage(request, actor);
    if (!isDoorstepReturn(request) || request.status !== "reverse_pickup_scheduled" || request.collectionQc?.collectedAt) {
      throw new AppError("A collection visit can start only for a scheduled, uncollected doorstep return", 409);
    }
    if (payload.courierAtDoorstep !== true) throw new AppError("Confirm that the courier is physically at the customer's address", 400);
    const shipmentId = request.reverseShipment?.shipmentId;
    const shipment = shipmentId ? await this.deliveryRepository.findShipmentById(shipmentId) : null;
    if (!shipment || !shipmentBelongsToReturn(request, shipment) || !["initiated", "manifested", "pickup_scheduled"].includes(shipment.status)) {
      throw new AppError("An active pickup booking is required to start doorstep inspection", 409);
    }
    if (request.collectionQc?.visitStartedAt) return request;
    request.collectionQc = { ...request.collectionQc, visitStartedAt: new Date().toISOString(), visitStartedBy: actor.userId };
    this.appendTimeline(request, "collection_visit_started", actor, { note: payload.note || "Courier arrival at the customer address confirmed; inspection can begin" });
    await request.save();
    await this.publishReturnStatusUpdated(request, actor, { collectionVisitStarted: true });
    return request;
  }

  async recordDoorstepQc(returnRequest, payload, actor) {
    if (!isDoorstepReturn(returnRequest)) throw new AppError("This return uses warehouse QC", 409);
    if (returnRequest.collectionQc.collectedAt) {
      if (replacementResolution(returnRequest) && payload.exchangeCompleted && returnRequest.collectionQc.exchangeCompletionConfirmed)
        return this.completeDoorstepExchange(returnRequest, actor);
      throw new AppError("Collection is already confirmed; inspection cannot be changed", 409);
    }
    if (returnRequest.status !== "reverse_pickup_scheduled" || !returnRequest.collectionQc?.visitStartedAt) {
      throw new AppError("Confirm the courier has arrived at the customer address before recording doorstep QC", 409);
    }
    if (payload.confirmCollectionOnly) {
      if (!payload.collectionConfirmed || !["passed", "partially_passed"].includes(returnRequest.collectionQc?.status) || !returnRequest.collectionQc?.items?.length) {
        throw new AppError("Save an eligible inspection before confirming collection", 409);
      }
      // Collection uses the saved decisions; it is not a second inspection.
      payload = { ...payload, items: returnRequest.collectionQc.items };
    }
    const previousInspection = returnRequest.collectionQc;
    const decisions = validateDoorstepInspection(returnRequest, payload);
    const accepted = decisions.filter(item => item.acceptedQuantity > 0);
    const allAccepted = decisions.every(item => item.acceptedQuantity === item.quantity);
    if (replacementResolution(returnRequest) && payload.collectionConfirmed &&
      (returnRequest.collectionQc?.sameVisitExchange || payload.exchangeCompleted)) {
      if (payload.exchangeCompleted !== true || payload.replacementInspected !== true ||
          payload.customerAccepted !== true || payload.handoverConfirmed !== true)
        throw new AppError("Confirm replacement inspection, customer acceptance and the same-visit exchange before completing", 409);
    }
    if (replacementResolution(returnRequest) && payload.collectionConfirmed) {
      if (payload.replacementReady !== true) throw new AppError("Confirm the replacement is physically available with this courier before collection", 409);
      if (!allAccepted) throw new AppError("A partial exchange needs review; leave all items with the customer and retry the approved exchange", 409);
      const shipmentId = returnRequest.replacementShipmentId || returnRequest.replacement?.shipmentId;
      const shipment = shipmentId ? await this.deliveryRepository.findShipmentById(shipmentId) : null;
      if (!shipment || !(payload.exchangeCompleted ? ["initiated", "manifested", "picked_up", "in_transit", "out_for_delivery"] : ["in_transit", "out_for_delivery"]).includes(shipment.status) ||
        shipment.direction !== "forward" || shipment.shipment_type !== "replacement" ||
        String(shipment.return_id) !== String(returnRequest._id) ||
        String(shipment.order_id) !== String(returnRequest.replacementOrderId)) {
        throw new AppError("Prepare and dispatch the linked replacement before collecting the old item", 409);
      }
    }
    // Mongoose includes this condition in save(); a stale inspection must not
    // overwrite a collection already confirmed by a concurrent request.
    returnRequest.$where = { ...(returnRequest.$where || {}), "collectionQc.collectedAt": { $exists: false } };
    const now = new Date();
    const inspectedItems = decisions.map(({ item, ...decision }) => decision);
    returnRequest.collectionQc = {
      ...returnRequest.collectionQc,
      status: !accepted.length ? "failed" : allAccepted ? "passed" : "partially_passed",
      allAccepted,
      ...(payload.exchangeCompleted && payload.collectionConfirmed ? { exchangeCompletionConfirmed: true,
        replacementInspected: true, customerAccepted: true } : {}),
      inspectedAt: payload.confirmCollectionOnly ? previousInspection.inspectedAt : now.toISOString(),
      inspectedBy: payload.confirmCollectionOnly ? previousInspection.inspectedBy : actor.userId,
      items: inspectedItems,
      ...(payload.collectionConfirmed ? { collectedAt: now.toISOString(), collectedBy: actor.userId } : {}),
    };
    if (!accepted.length || (replacementResolution(returnRequest) && !allAccepted)) {
      decisions.forEach(({ item, notes, photos, condition }) => {
        item.qcResult = "rejected"; item.qcNotes = notes; item.qcPhotos = photos; item.condition = condition;
      });
      returnRequest.status = "qc_failed";
      returnRequest.qcReview = {
        status: "awaiting_customer_or_admin_review", location: "customer",
        submittedBy: actor.userId, submittedAt: now.toISOString(),
        disputeDeadline: new Date(now.getTime() + 48 * 60 * 60 * 1000).toISOString(),
        sellerEvidence: inspectedItems,
      };
    } else if (payload.collectionConfirmed) {
      let approvedRefund = 0;
      for (const decision of decisions) {
        const { item, acceptedQuantity, result, notes, photos, condition } = decision;
        item.qcResult = acceptedQuantity > 0 ? result : "rejected";
        item.qcNotes = notes;
        item.qcPhotos = photos;
        item.condition = condition || result;
        item.collectedQuantity = acceptedQuantity;
        // Collection does not put stock back in the warehouse.
        item.refundAmount = this.round(Number(item.eligibleRefundAmount ?? item.refundAmount ?? 0) *
          acceptedQuantity / Math.max(Number(item.requestedQuantity || item.quantity), 1));
        approvedRefund = this.round(approvedRefund + item.refundAmount);
      }
      returnRequest.refundAmount = approvedRefund;
      returnRequest.refund.approvedAmount = approvedRefund;
      returnRequest.refundBreakup = { ...(returnRequest.refundBreakup?.toObject?.() || returnRequest.refundBreakup || {}), qcApprovedRefundAmount: approvedRefund };
      if (!replacementResolution(returnRequest)) {
        returnRequest.collectionQc = { ...returnRequest.collectionQc,
          sellerResponsibilityCompletedAt: now.toISOString(), sellerResponsibilityCompletedBy: actor.userId };
        returnRequest.reverseShipment.metadata = { ...(returnRequest.reverseShipment.metadata || {}),
          completionReason: "doorstep_collection_seller_responsibility", completedAt: now.toISOString() };
        this.appendTimeline(returnRequest, "return_collection_completed", actor, {
          note: "Return completed at doorstep collection. Onward transport is the seller's responsibility; warehouse receipt and refund payment remain separate.",
          metadata: { shipmentId: returnRequest.reverseShipment.shipmentId },
        });
      }
      returnRequest.qcAt = now;
      returnRequest.status = replacementResolution(returnRequest) ? "replacement_shipped" : allAccepted ? "qc_passed" : "qc_completed";
    }
    this.appendTimeline(returnRequest, payload.collectionConfirmed ? "doorstep_collected" : "doorstep_qc_recorded", actor, {
      note: payload.notes, metadata: { allAccepted, collectionConfirmed: !!payload.collectionConfirmed, items: inspectedItems },
    });
    try {
      await returnRequest.save();
    } catch (error) {
      if (["DocumentNotFoundError", "VersionError"].includes(error.name)) {
        throw new AppError("This inspection changed in another session. Refresh the return before continuing", 409);
      }
      throw error;
    }
    if (replacementResolution(returnRequest) && payload.collectionConfirmed && payload.exchangeCompleted)
      return this.completeDoorstepExchange(returnRequest, actor);
    await this.publishReturnStatusUpdated(returnRequest, actor, { doorstepQc: returnRequest.collectionQc.status });
    if (payload.collectionConfirmed && !replacementResolution(returnRequest)) {
      return this.maybeAutoProcessRefund(returnRequest, actor, { note: "Doorstep QC passed and collection confirmed" });
    }
    return returnRequest;
  }

  async completeDoorstepExchange(request, actor) {
    if (!isDoorstepReturn(request) || !replacementResolution(request) || !request.collectionQc?.collectedAt ||
        !request.collectionQc?.allAccepted || !request.collectionQc?.exchangeCompletionConfirmed)
      throw new AppError("Confirmed inspection and same-visit exchange are required", 409);
    if (request.status === "replaced") return request;
    if (request.status === "replacement_shipped") {
      await this.applyReplacementAction(String(request._id), { action: "deliver", handoverConfirmed: true,
        note: "Old item collected and replacement handed over in the same visit" }, actor);
    }
    const completed = await this.getReturnOrThrow(request._id);
    if (completed.status !== "replacement_delivered") throw new AppError("Exchange delivery is not confirmed; retry completing the exchange", 409);
    completed.collectionQc = { ...completed.collectionQc, exchangeCompletedAt: new Date().toISOString() };
    completed.status = "replaced";
    completed.replacement.status = "completed";
    this.appendTimeline(completed, "replaced", actor, { note: "Old item collected and inspected replacement handed over in the same visit" });
    await completed.save();
    await this.publishReturnStatusUpdated(completed, actor, { exchangeCompleted: true });
    return completed;
  }

  async qcReturn(returnId, payload = {}, actor = {}) {
    const returnRequest = await this.getReturnOrThrow(returnId);
    await this.assertCanManage(returnRequest, actor);
    if (payload.inspectionMode === "doorstep") return this.recordDoorstepQc(returnRequest, payload, actor);
    if (isDoorstepReturn(returnRequest)) throw new AppError("Use doorstep inspection for this return", 409);
    if (!["received", "qc_failed"].includes(returnRequest.status)) {
      throw new AppError("QC can be recorded only after receipt or an evidence request", 409);
    }
    if (returnRequest.status === "qc_failed" && returnRequest.qcReview?.status !== "evidence_requested") {
      throw new AppError("QC evidence can be resubmitted only when the administrator requests it", 409);
    }

    const qcItems = payload.items || [];
    const sellableItems = [];
    const damagedItems = [];
    returnRequest.items.forEach((item) => {
      const qcItem = qcItems.find((candidate) =>
        String(candidate.orderItemId || "") === String(item.orderItemId || "") ||
        (
          String(candidate.productId || "") === String(item.productId || "") &&
          String(candidate.variantSku || "") === String(item.variantSku || "")
        ),
      );
      if (qcItems.length && !qcItem) {
        throw new AppError(`QC decision is required for ${item.productTitle || item.productId}`, 400);
      }
      const result = qcItem?.result || qcItem?.qcResult || (payload.passed ? "sellable" : "damaged");
      const quantity = Number(qcItem?.quantity ?? qcItem?.receivedQuantity ?? item.receivedQuantity ?? item.approvedQuantity ?? item.quantity);
      if (!["sellable", "damaged", "missing", "rejected"].includes(result)) {
        throw new AppError(`Invalid QC result for ${item.productTitle || item.productId}`, 400);
      }
      if (!Number.isInteger(quantity) || quantity < 0 || quantity > Number(item.receivedQuantity || item.approvedQuantity || item.quantity || 0)) {
        throw new AppError(`Invalid QC quantity for ${item.productTitle || item.productId}`, 400);
      }
      if (["missing", "rejected"].includes(result)) {
        if (!String(qcItem?.notes || payload.notes || "").trim() || !(qcItem?.photos || []).length) {
          throw new AppError(`QC rejection evidence and at least one photo are required for ${item.productTitle || item.productId}`, 400);
        }
      }
      item.condition = qcItem?.condition || payload.condition || result;
      item.qcResult = result;
      item.qcNotes = qcItem?.notes || payload.notes || "";
      item.qcPhotos = qcItem?.photos || [];
      if (result === "sellable" && quantity > 0) {
        item.restockedQuantity = quantity;
        sellableItems.push({ ...item.toObject(), quantity });
      } else if (result === "damaged" && quantity > 0) {
        item.damagedQuantity = quantity;
        damagedItems.push({ ...item.toObject(), quantity });
      }
    });

    if (sellableItems.length) {
      await this.inventoryService.restockForReturn(returnRequest, actor, sellableItems);
    }
    if (damagedItems.length) {
      await this.inventoryService.recordReturnDamage(
        returnRequest,
        actor,
        { condition: "damaged", notes: payload.notes || "" },
        damagedItems,
      );
    }

    const results = new Set(returnRequest.items.map((item) => item.qcResult));
    returnRequest.items.forEach((item) => {
      if (!["sellable", "damaged"].includes(item.qcResult)) item.refundAmount = 0;
    });
    const qcApprovedRefundAmount = this.round(
      returnRequest.items.reduce((sum, item) => sum + Number(item.refundAmount || 0), 0),
    );
    returnRequest.refundAmount = qcApprovedRefundAmount;
    returnRequest.refund.approvedAmount = qcApprovedRefundAmount;
    returnRequest.refundBreakup = {
      ...(returnRequest.refundBreakup?.toObject?.() || returnRequest.refundBreakup || {}),
      qcApprovedRefundAmount,
    };
    const hasAccepted = [...results].some((result) => ["sellable", "damaged"].includes(result));
    const hasRejected = [...results].some((result) => ["missing", "rejected"].includes(result));
    let nextStatus = hasAccepted && hasRejected
      ? "qc_completed"
      : hasAccepted
        ? "qc_passed"
        : "qc_failed";
    if (hasAccepted && !hasRejected && ["replacement", "exchange"].includes(returnRequest.resolution)) {
      this.assertReturnResolutionAllowed(returnRequest, "replacement");
      // QC never proves customer delivery. Resume any existing replacement
      // from its linked forward package, not an old inferred delivery flag.
      const replacement = returnRequest.replacement || (returnRequest.replacement = {});
      const orderId = returnRequest.replacementOrderId || replacement.orderId;
      const shipmentId = returnRequest.replacementShipmentId || replacement.shipmentId;
      const shipment = shipmentId
        ? await this.deliveryRepository.findShipmentById(shipmentId) : null;
      const linkedShipment = shipment && shipment.direction === "forward" &&
        shipment.shipment_type === "replacement" &&
        String(shipment.order_id) === String(orderId) &&
        String(shipment.return_id) === String(returnRequest._id);
      if (linkedShipment && shipment.status === "delivered") {
        nextStatus = "replacement_delivered";
        replacement.status = "delivered";
        replacement.deliveredAt = shipment.delivered_at || replacement.deliveredAt;
      } else if (linkedShipment) {
        nextStatus = "replacement_shipped";
        replacement.status = "shipped";
        replacement.deliveredAt = undefined;
      } else if (orderId) {
        nextStatus = "replacement_created";
        replacement.status = "created";
        replacement.deliveredAt = undefined;
      } else {
        nextStatus = "replacement_requested";
        replacement.status = "requested";
        replacement.deliveredAt = undefined;
      }
    }
    this.validateTransition(returnRequest.status, nextStatus);
    returnRequest.status = nextStatus;
    returnRequest.qcAt = new Date();
    if (nextStatus === "qc_failed") {
      const now = new Date();
      returnRequest.qcReview = {
        ...(returnRequest.qcReview?.toObject?.() || returnRequest.qcReview || {}),
        status: "awaiting_customer_or_admin_review",
        submittedBy: actor.userId || null,
        submittedAt: now.toISOString(),
        disputeDeadline: new Date(now.getTime() + (48 * 60 * 60 * 1000)).toISOString(),
        sellerEvidence: returnRequest.items.map((item) => ({
          orderItemId: item.orderItemId,
          result: item.qcResult,
          notes: item.qcNotes,
          photos: item.qcPhotos || [],
        })),
      };
    }
    this.appendTimeline(returnRequest, nextStatus, actor, {
      ...payload,
      metadata: {
        sellableQuantity: sellableItems.reduce((sum, item) => sum + item.quantity, 0),
        damagedQuantity: damagedItems.reduce((sum, item) => sum + item.quantity, 0),
      },
    });
    await returnRequest.save();
    await this.publishReturnStatusUpdated(returnRequest, actor, {
      qcResults: Array.from(results),
      approvedRefundAmount: qcApprovedRefundAmount,
    });
    return this.maybeAutoProcessRefund(returnRequest, actor, {
      note: "Automatic refund triggered after return QC",
    });
  }

  findReturnItem(returnRequest, candidate = {}) {
    return (returnRequest.items || []).find((item) =>
      String(candidate.orderItemId || "") === String(item.orderItemId || "") ||
      (
        String(candidate.productId || "") === String(item.productId || "") &&
        String(candidate.variantSku || "") === String(item.variantSku || "")
      ),
    );
  }

  async submitQcEvidence(returnId, payload = {}, actor = {}) {
    const returnRequest = await this.getReturnOrThrow(returnId);
    await this.assertCanManage(returnRequest, actor);
    if (returnRequest.status !== "qc_failed" || returnRequest.qcReview?.status !== "evidence_requested") {
      throw new AppError("Additional QC evidence was not requested for this return", 409);
    }
    payload.items.forEach((candidate) => {
      const item = this.findReturnItem(returnRequest, candidate);
      if (!item) throw new AppError("QC evidence item does not belong to this return", 400);
      item.qcNotes = candidate.notes;
      item.qcPhotos = candidate.photos;
    });
    returnRequest.qcReview = {
      ...(returnRequest.qcReview?.toObject?.() || returnRequest.qcReview || {}),
      status: "admin_review",
      additionalEvidenceNote: payload.note,
      additionalEvidenceSubmittedAt: new Date().toISOString(),
      sellerEvidence: returnRequest.items.map((item) => ({
        orderItemId: item.orderItemId,
        result: item.qcResult,
        notes: item.qcNotes,
        photos: item.qcPhotos || [],
      })),
    };
    this.appendTimeline(returnRequest, "qc_evidence_submitted", actor, { note: payload.note });
    await returnRequest.save();
    await this.publishReturnStatusUpdated(returnRequest, actor, { qcReviewStatus: "admin_review" });
    return returnRequest;
  }

  async disputeQcFailure(returnId, payload = {}, actor = {}) {
    const returnRequest = await this.getReturnOrThrow(returnId);
    if (String(returnRequest.buyerId) !== String(actor.userId)) {
      throw new AppError("Only the buyer can dispute a failed quality check", 403);
    }
    if (returnRequest.status !== "qc_failed") throw new AppError("This QC result is not open for dispute", 409);
    const deadline = new Date(returnRequest.qcReview?.disputeDeadline || 0);
    if (deadline.getTime() && deadline < new Date()) throw new AppError("The QC dispute window has closed", 409);
    returnRequest.qcReview = {
      ...(returnRequest.qcReview?.toObject?.() || returnRequest.qcReview || {}),
      status: "customer_disputed",
      customerDispute: {
        reason: payload.reason,
        evidence: payload.evidence || [],
        submittedAt: new Date().toISOString(),
        submittedBy: actor.userId,
      },
    };
    this.appendTimeline(returnRequest, "qc_customer_disputed", actor, { reason: payload.reason, metadata: { evidence: payload.evidence || [] } });
    await returnRequest.save();
    await this.publishReturnStatusUpdated(returnRequest, actor, { qcReviewStatus: "customer_disputed" });
    return returnRequest;
  }

  async releaseReturnItemPayoutHolds(returnRequest, actor = {}, reason = "return_resolved") {
    const itemIds = (returnRequest.items || []).map((item) => item.orderItemId).filter(Boolean);
    if (!itemIds.length) return;
    await knex.transaction(async (trx) => {
      const rows = await trx("order_items").whereIn("id", itemIds).select("id", "seller_id", "order_id", "payout_id", "payout_status", "payout_eligible_at");
      const payoutIds = new Set();
      for (const row of rows) {
        if (row.payout_status !== "held") continue;
        const refundedCommission = returnRequest.status === "refunded"
          ? await trx("seller_commissions").where("order_item_id", row.id).first()
          : null;
        const nextStatus = returnRequest.status === "refunded" && Number(refundedCommission?.net_amount || 0) <= 0
          ? "refunded"
          : row.payout_eligible_at && new Date(row.payout_eligible_at) <= new Date() ? "eligible" : "pending";
        await trx("order_items").where("id", row.id).update({ payout_status: nextStatus, payout_hold_reason: null });
        await trx("seller_commissions").where("order_item_id", row.id).whereNot("status", "paid").update({ hold_reason: null, updated_at: trx.fn.now() });
        await trx("payout_status_history").insert({
          id: uuidv4(), seller_id: row.seller_id, order_id: row.order_id, order_item_id: row.id,
          from_status: "held", to_status: nextStatus, reason,
          actor_id: actor.userId || null, actor_role: actor.role || null,
          metadata: { returnId: this.getReturnId(returnRequest) },
        });
        if (row.payout_id) payoutIds.add(row.payout_id);
      }
      for (const payoutId of payoutIds) {
        const payout = await trx("seller_payouts").where("id", payoutId).first();
        if (!payout || payout.status !== "on_hold") continue;
        const payoutMetadata = this.parseJson(payout.metadata, {});
        if (payoutMetadata.holdReason) continue;
        const remainingReturnHold = await trx("seller_commissions")
          .where("payout_id", payoutId)
          .whereNotNull("hold_reason")
          .first();
        if (!remainingReturnHold) {
          await trx("seller_payouts").where("id", payoutId).update({ status: "pending", updated_at: trx.fn.now() });
        }
      }
    });
  }

  async decideQcFailure(returnId, payload = {}, actor = {}) {
    this.assertAdmin(actor, "decide a failed quality check");
    const returnRequest = await this.getReturnOrThrow(returnId);
    if (returnRequest.status !== "qc_failed") throw new AppError("This return is not awaiting a QC decision", 409);

    if (payload.decision === "request_evidence") {
      returnRequest.qcReview = {
        ...(returnRequest.qcReview?.toObject?.() || returnRequest.qcReview || {}),
        status: "evidence_requested",
        evidenceRequestReason: payload.reason,
        evidenceRequestedAt: new Date().toISOString(),
        evidenceRequestedBy: actor.userId,
      };
      this.appendTimeline(returnRequest, "qc_evidence_requested", actor, { reason: payload.reason });
      await returnRequest.save();
      await this.publishReturnStatusUpdated(returnRequest, actor, { qcReviewStatus: "evidence_requested" });
      return returnRequest;
    }

    if (isDoorstepReturn(returnRequest) && !returnRequest.collectionQc?.collectedAt) {
      if (payload.decision === "partial" || payload.items?.length) {
        throw new AppError("Uncollected doorstep items require reinspection; quantities cannot be approved as a refund before collection", 409);
      }
      returnRequest.qcReview = {
        ...returnRequest.qcReview, status: "resolved", adminDecision: payload.decision,
        decisionReason: payload.reason, decidedBy: actor.userId, decidedAt: new Date().toISOString(),
      };
      if (payload.decision === "uphold") {
        returnRequest.status = "qc_failure_upheld";
        returnRequest.refundAmount = 0;
        returnRequest.refund.approvedAmount = 0;
        returnRequest.returnToCustomer = { required: false, status: "not_required" };
        await this.releaseReturnItemPayoutHolds(returnRequest, actor, "doorstep_qc_failure_item_not_collected");
      } else {
        // Admin review permits a fresh inspection, never a refund or handover
        // for goods still in the customer's possession.
        returnRequest.status = "pickup_failed";
        returnRequest.collectionQc = { ...returnRequest.collectionQc, status: "reinspection_required" };
      }
      this.appendTimeline(returnRequest, `qc_${payload.decision}`, actor, { reason: payload.reason });
      await returnRequest.save();
      await this.publishReturnStatusUpdated(returnRequest, actor, { doorstepReview: payload.decision });
      return returnRequest;
    }

    if (payload.decision === "uphold") {
      returnRequest.items.forEach((item) => { item.refundAmount = 0; });
      returnRequest.refundAmount = 0;
      returnRequest.refund.approvedAmount = 0;
      returnRequest.status = "qc_failure_upheld";
      returnRequest.returnToCustomer = {
        required: payload.returnToCustomerRequired !== false,
        status: payload.returnToCustomerRequired === false ? "not_required" : "awaiting_arrangement",
      };
      if (payload.returnToCustomerRequired === false) {
        await this.releaseReturnItemPayoutHolds(returnRequest, actor, "qc_failure_upheld_no_return_shipping");
      }
    } else {
      let approvedTotal = 0;
      const restockItems = [];
      const quarantineItems = [];
      returnRequest.items.forEach((item) => {
        const decisionItem = (payload.items || []).find((candidate) =>
          String(candidate.orderItemId || "") === String(item.orderItemId || "") ||
          (
            String(candidate.productId || "") === String(item.productId || "") &&
            String(candidate.variantSku || "") === String(item.variantSku || "")
          ),
        );
        const requested = Math.max(Number(item.requestedQuantity || item.quantity || 1), 1);
        const defaultQuantity = payload.decision === "override" ? Number(item.receivedQuantity || item.approvedQuantity || requested) : 0;
        const approvedQuantity = Number(decisionItem?.approvedQuantity ?? defaultQuantity);
        if (!Number.isInteger(approvedQuantity) || approvedQuantity < 0 || approvedQuantity > Number(item.receivedQuantity || requested)) {
          throw new AppError(`Invalid QC-approved quantity for ${item.productTitle || item.productId}`, 400);
        }
        item.refundAmount = this.round(Number(item.eligibleRefundAmount || 0) * (approvedQuantity / requested));
        if (approvedQuantity > 0 && ["missing", "rejected"].includes(item.qcResult)) {
          item.qcResult = decisionItem?.disposition || "damaged";
          item.damagedQuantity = decisionItem?.disposition === "sellable" ? 0 : approvedQuantity;
          item.restockedQuantity = decisionItem?.disposition === "sellable" ? approvedQuantity : 0;
          const inventoryItem = { ...(item.toObject?.() || item), quantity: approvedQuantity };
          if (decisionItem?.disposition === "sellable") restockItems.push(inventoryItem);
          else quarantineItems.push(inventoryItem);
        }
        approvedTotal = this.round(approvedTotal + item.refundAmount);
      });
      if (approvedTotal <= 0) throw new AppError("At least one item quantity must be approved for refund", 400);
      if (restockItems.length) await this.inventoryService.restockForReturn(returnRequest, actor, restockItems);
      if (quarantineItems.length) {
        await this.inventoryService.recordReturnDamage(returnRequest, actor, { condition: "damaged", notes: payload.reason }, quarantineItems);
      }
      returnRequest.refundAmount = approvedTotal;
      returnRequest.refund.approvedAmount = approvedTotal;
      returnRequest.status = payload.decision === "override" ? "qc_passed" : "qc_completed";
    }
    returnRequest.qcReview = {
      ...(returnRequest.qcReview?.toObject?.() || returnRequest.qcReview || {}),
      status: "resolved",
      adminDecision: payload.decision,
      decisionReason: payload.reason,
      decidedAt: new Date().toISOString(),
      decidedBy: actor.userId,
    };
    this.appendTimeline(returnRequest, `qc_${payload.decision}`, actor, { reason: payload.reason, metadata: { approvedRefundAmount: returnRequest.refundAmount } });
    await returnRequest.save();
    await this.publishReturnStatusUpdated(returnRequest, actor, { qcDecision: payload.decision, approvedRefundAmount: returnRequest.refundAmount });
    return this.maybeAutoProcessRefund(returnRequest, actor, {
      note: "Automatic refund triggered after admin QC decision",
    });
  }

  async arrangeReturnToCustomer(returnId, payload = {}, actor = {}) {
    const returnRequest = await this.getReturnOrThrow(returnId);
    await this.assertCanManage(returnRequest, actor);
    if (returnRequest.status !== "qc_failure_upheld" || returnRequest.returnToCustomer?.required === false) {
      throw new AppError("This product is not awaiting return-to-customer shipping", 409);
    }
    returnRequest.returnToCustomer = {
      ...(returnRequest.returnToCustomer?.toObject?.() || returnRequest.returnToCustomer || {}),
      status: "shipped",
      courierName: payload.courierName,
      trackingNumber: payload.trackingNumber,
      trackingUrl: payload.trackingUrl || null,
      shippedAt: new Date().toISOString(),
      events: [{ status: "shipped", note: payload.note || null, actorId: actor.userId, at: new Date().toISOString() }],
    };
    this.appendTimeline(returnRequest, "return_to_customer_shipped", actor, { note: payload.note, metadata: { courierName: payload.courierName, trackingNumber: payload.trackingNumber } });
    await returnRequest.save();
    await this.publishReturnStatusUpdated(returnRequest, actor, { returnToCustomerStatus: "shipped" });
    return returnRequest;
  }

  async updateReturnToCustomerTracking(returnId, payload = {}, actor = {}) {
    const returnRequest = await this.getReturnOrThrow(returnId);
    await this.assertCanManage(returnRequest, actor);
    if (returnRequest.status !== "qc_failure_upheld" || !returnRequest.returnToCustomer?.trackingNumber) {
      throw new AppError("Return-to-customer shipment has not been arranged", 409);
    }
    const current = returnRequest.returnToCustomer?.toObject?.() || returnRequest.returnToCustomer || {};
    returnRequest.returnToCustomer = {
      ...current,
      status: payload.status,
      deliveredAt: payload.status === "delivered" ? new Date().toISOString() : current.deliveredAt || null,
      events: [...(current.events || []), { status: payload.status, location: payload.location || null, note: payload.note || null, actorId: actor.userId, at: new Date().toISOString() }],
    };
    this.appendTimeline(returnRequest, `return_to_customer_${payload.status}`, actor, { note: payload.note, metadata: { location: payload.location || null } });
    if (payload.status === "delivered") {
      returnRequest.status = "closed";
      returnRequest.closedAt = new Date();
    }
    await returnRequest.save();
    if (payload.status === "delivered") {
      await this.releaseReturnItemPayoutHolds(returnRequest, actor, "rejected_product_returned_to_customer");
    }
    await this.publishReturnStatusUpdated(returnRequest, actor, { returnToCustomerStatus: payload.status });
    return returnRequest;
  }

  resolveRefundAllocation(returnRequest, payload, originalPayment) {
    const amount = this.round(payload.refundAmount || returnRequest.refund?.approvedAmount || returnRequest.refundAmount);
    const method = payload.method || "auto";
    const isRazorpay = originalPayment?.provider === "razorpay" && originalPayment.provider_payment_id;
    let walletAmount = 0;
    let providerAmount = 0;

    if (method === "wallet" || method === "store_credit") {
      walletAmount = amount;
    } else if (method === "manual") {
      // A manual bank or cash refund is recorded by reference after Admin confirms it.
    } else if (method === "original_payment") {
      if (!isRazorpay) throw new AppError("Original payment provider does not support automated refunds", 409);
      providerAmount = amount;
    } else if (method === "split") {
      walletAmount = this.round(payload.walletAmount ?? returnRequest.refundBreakup?.walletRefundAmount ?? 0);
      providerAmount = this.round(payload.providerAmount ?? amount - walletAmount);
      if (this.round(walletAmount + providerAmount) !== amount) {
        throw new AppError("Wallet and provider refund amounts must equal the approved refund", 400);
      }
      if (providerAmount > 0 && !isRazorpay) {
        throw new AppError("Split refund requires a refundable original payment provider", 409);
      }
    } else if (isRazorpay) {
      walletAmount = this.round(Math.min(returnRequest.refundBreakup?.walletRefundAmount || 0, amount));
      providerAmount = this.round(amount - walletAmount);
    } else {
      walletAmount = amount;
    }

    return { amount, method, walletAmount, providerAmount, isRazorpay };
  }

  async maybeAutoProcessRefund(returnRequest, triggerActor = {}, context = {}) {
    if (!["qc_passed", "qc_completed"].includes(returnRequest.status)) return returnRequest;
    if (!this.getReturnAllowedResolutions(returnRequest).includes("refund")) return returnRequest;
    if (!["refund", "refund_or_replacement"].includes(String(returnRequest.resolution || "refund"))) return returnRequest;
    if (Number(returnRequest.refund?.approvedAmount || returnRequest.refundAmount || 0) <= 0) return returnRequest;
    if (["pending", "provider_pending", "completed", "manual_review"].includes(String(returnRequest.refund?.status || ""))) {
      return returnRequest;
    }

    const settings = await commerceSettingsService.getSettings().catch(() => null);
    const policy = String(settings?.payments?.returnRefundMode || "manual_after_qc");
    if (policy !== "automatic_after_qc") return returnRequest;
    const destination = String(settings?.payments?.refundDestination || "original_payment_method");
    const method = destination === "wallet" ? "wallet" : "original_payment";

    const systemActor = {
      userId: "system-auto-refund",
      role: "super-admin",
      isSuperAdmin: true,
      triggeredBy: triggerActor.userId || null,
    };

    try {
      return await this.processRefund(returnRequest._id, systemActor, {
        method,
        refundAmount: returnRequest.refund?.approvedAmount || returnRequest.refundAmount,
        referenceId: returnRequest.refund?.referenceId || `return_${returnRequest._id}`,
        note: context.note || `Auto refund triggered by ${policy}`,
      });
    } catch (error) {
      logger.warn({
        err: error,
        returnId: this.getReturnId(returnRequest),
        policy,
      }, "Automatic return refund failed");

      const latest = await this.getReturnOrThrow(returnRequest._id);
      if (!["refunded", "refund_pending"].includes(String(latest.status || ""))) {
        latest.status = "refund_failed";
        latest.refund = {
          ...(latest.refund?.toObject?.() || latest.refund || {}),
          status: "failed",
          failureReason: error.message,
          method,
          approvedAmount: latest.refund?.approvedAmount || latest.refundAmount || 0,
        };
        latest.lastError = error.message;
        latest.retryCount = Number(latest.retryCount || 0) + 1;
        this.appendTimeline(latest, "refund_failed", systemActor, {
          reason: error.message,
          note: "Automatic refund failed. Admin can retry from Returns.",
          metadata: { policy, method },
        });
        await latest.save();
        return latest;
      }
      return latest;
    }
  }

  async processRefund(returnId, actor = {}, payload = {}) {
    this.assertAdmin(actor, "process a return refund");
    let returnRequest = await this.getReturnOrThrow(returnId);
    await this.assertCanManage(returnRequest, actor);
    if (!this.isAdmin(actor)) {
      throw new AppError("Only platform finance/admin users can process refunds", 403);
    }
    if (returnRequest.status !== "refund_failed") this.assertReturnResolutionAllowed(returnRequest, "refund");
    if (returnRequest.refund?.status === "completed" || returnRequest.refundedAt) {
      throw new AppError("This return has already been refunded", 409, null, "REFUND_ALREADY_COMPLETED");
    }
    if (!["qc_passed", "qc_completed", "refund_failed"].includes(returnRequest.status)) {
      throw new AppError("Refund can be processed only after accepted QC", 409);
    }
    let failedProviderRefundId = null;
    if (returnRequest.refund?.providerRefundId) {
      const previousRefund = await this.razorpayProvider.fetchRefund(returnRequest.refund.providerRefundId);
      if (previousRefund.status !== "failed") return this.syncRefund(returnId, actor);
      failedProviderRefundId = returnRequest.refund.providerRefundId;
    }

    if (isDoorstepReturn(returnRequest) && !returnRequest.collectionQc?.collectedAt) {
      throw new AppError("Refund requires passing doorstep QC and confirmed collection", 409);
    }
    const originalPayment = await this.orderRepository.findRefundablePaymentByOrderId(returnRequest.orderId);
    const allocation = this.resolveRefundAllocation(returnRequest, payload, originalPayment);
    const approvedAmount = Number(returnRequest.refund?.approvedAmount || returnRequest.refundAmount || 0);
    if (allocation.amount <= 0 || allocation.amount > approvedAmount) {
      throw new AppError("Refund amount exceeds the approved amount", 400);
    }
    if (allocation.amount !== this.round(approvedAmount)) {
      throw new AppError("Process the full approved refund amount; adjust approval before refunding", 400);
    }

    const referenceId = payload.referenceId || returnRequest.refund?.referenceId || `return_${returnRequest._id}`;
    const attemptId = uuidv4();
    const idempotencyKey = payload.idempotencyKey || `${referenceId}:attempt:${Number(returnRequest.retryCount || 0)}`;
    const attempt = {
      attemptId,
      idempotencyKey,
      method: allocation.method,
      provider: allocation.providerAmount > 0 ? "razorpay" : allocation.walletAmount > 0 ? "wallet" : "manual",
      amount: allocation.amount,
      walletAmount: allocation.walletAmount,
      providerAmount: allocation.providerAmount,
      status: "pending",
      actorId: actor.userId,
      startedAt: new Date(),
      metadata: { idempotentProviderSubmission: true },
    };

    const existingAttempt = await ReturnModel.findOne({
      _id: returnRequest._id,
      "refund.attempts.idempotencyKey": idempotencyKey,
    });
    if (existingAttempt) return existingAttempt;

    returnRequest = await ReturnModel.findOneAndUpdate(
      {
        _id: returnRequest._id,
        status: { $in: ["qc_passed", "qc_completed", "refund_failed"] },
        "refund.status": { $nin: ["pending", "provider_pending", "completed", "manual_review"] },
        ...(failedProviderRefundId ? { "refund.providerRefundId": failedProviderRefundId } : {}),
        "refund.attempts.idempotencyKey": { $ne: idempotencyKey },
      },
      {
        $set: {
          status: "refund_pending",
          "refund.status": "pending",
          "refund.requestedAmount": allocation.amount,
          "refund.approvedAmount": approvedAmount,
          "refund.method": allocation.method,
          "refund.provider": attempt.provider,
          "refund.referenceId": referenceId,
          "refund.idempotencyKey": idempotencyKey,
          "refund.failureReason": "",
          "refund.providerAmount": allocation.providerAmount,
          ...(failedProviderRefundId ? { "refund.providerRefundId": null, providerRefundId: null } : {}),
          updatedBy: actor.userId || null,
        },
        $push: {
          "refund.attempts": attempt,
          timeline: {
            status: "refund_pending",
            actorId: actor.userId || null,
            actorRole: actor.role || null,
            note: payload.note || null,
            metadata: {
              attemptId,
              amount: allocation.amount,
              walletAmount: allocation.walletAmount,
              providerAmount: allocation.providerAmount,
            },
            at: new Date(),
          },
        },
      },
      { new: true },
    );
    if (!returnRequest) {
      throw new AppError("Refund is already being processed. Sync its status before retrying.", 409);
    }
    const attemptDoc = returnRequest.refund.attempts.find((item) => item.attemptId === attemptId);

    try {
      let providerStatus = allocation.providerAmount > 0 ? "pending" : "not_required";
      if (allocation.providerAmount > 0) {
        if (returnRequest.refund.providerRefundId) {
          providerStatus = returnRequest.refund.status === "provider_pending" ? "pending" : "processed";
        } else {
          const providerResult = await this.razorpayProvider.createRefund({
            providerPaymentId: originalPayment.provider_payment_id,
            amount: allocation.providerAmount,
            returnId: String(returnRequest._id),
            idempotencyKey: attemptId,
            notes: {
              orderId: returnRequest.orderId,
              returnId: String(returnRequest._id),
              referenceId,
            },
          });
          returnRequest.refund.providerRefundId = providerResult.refundId;
          returnRequest.providerRefundId = providerResult.refundId;
          providerStatus = providerResult.status || "pending";
          attemptDoc.providerRefundId = providerResult.refundId;
          attemptDoc.metadata = providerResult.metadata || {};
        }
      }

      await this.ensureWalletRefund(returnRequest, allocation.walletAmount, referenceId, allocation.method, attemptId);

      if (allocation.providerAmount > 0 && !["processed", "completed"].includes(providerStatus)) {
        returnRequest.refund.status = "provider_pending";
        returnRequest.status = "refund_pending";
        attemptDoc.status = "provider_pending";
        attemptDoc.completedAt = new Date();
        this.appendTimeline(returnRequest, "refund_pending", actor, {
          note: "Provider refund is pending confirmation",
          metadata: {
            attemptId,
            providerRefundId: returnRequest.refund.providerRefundId,
            providerStatus,
          },
        });
        await returnRequest.save();
        return returnRequest;
      }

      attemptDoc.status = "completed";
      attemptDoc.completedAt = new Date();
      return await this.finalizeRefund(returnRequest, allocation.amount, actor, {
        referenceId,
        method: allocation.method,
        note: payload.note,
        attemptId,
      });
    } catch (error) {
      const uncertainProvider = allocation.providerAmount > 0 && error.code !== "RAZORPAY_REQUEST_REJECTED";
      attemptDoc.status = returnRequest.refund.providerRefundId || uncertainProvider ? "manual_review" : "failed";
      attemptDoc.failureReason = error.message;
      attemptDoc.completedAt = new Date();
      returnRequest.status = "refund_failed";
      returnRequest.refund.status = returnRequest.refund.providerRefundId || uncertainProvider ? "manual_review" : "failed";
      returnRequest.refund.failureReason = error.message;
      returnRequest.lastError = error.message;
      returnRequest.retryCount = Number(returnRequest.retryCount || 0) + 1;
      this.appendTimeline(returnRequest, "refund_failed", actor, {
        reason: error.message,
        metadata: {
          attemptId,
          providerRefundId: returnRequest.refund.providerRefundId || null,
          requiresReview: Boolean(returnRequest.refund.providerRefundId),
        },
      });
      await returnRequest.save();
      await this.publishReturnEvent(DOMAIN_EVENTS.REFUND_FAILED_V1, returnRequest, actor, {
        refundAmount: allocation.amount,
        referenceId,
        reason: error.message,
      });
      throw error;
    }
  }

  async retryRefund(returnId, actor = {}, payload = {}) {
    this.assertAdmin(actor, "retry a return refund");
    const returnRequest = await this.getReturnOrThrow(returnId);
    if (returnRequest.status !== "refund_failed") {
      throw new AppError("Only failed refunds can be retried", 409);
    }
    if (returnRequest.refund?.status === "manual_review") {
      throw new AppError("Sync the existing provider refund before retrying", 409);
    }
    return this.processRefund(returnId, actor, {
      ...payload,
      method: payload.method || returnRequest.refund?.method || "auto",
      refundAmount: payload.refundAmount || returnRequest.refund?.approvedAmount || returnRequest.refundAmount,
      referenceId: payload.referenceId || returnRequest.refund?.referenceId,
    });
  }

  async syncRefund(returnId, actor = {}) {
    this.assertAdmin(actor, "synchronize a return refund");
    const returnRequest = await this.getReturnOrThrow(returnId);
    await this.assertCanManage(returnRequest, actor);
    if (returnRequest.refund?.status === "completed" || returnRequest.refundedAt) {
      throw new AppError("This return has already been refunded", 409, null, "REFUND_ALREADY_COMPLETED");
    }
    const lastAttempt = returnRequest.refund.attempts[returnRequest.refund.attempts.length - 1];
    let providerRefundId = returnRequest.refund?.providerRefundId || returnRequest.providerRefundId;
    let providerResult;
    if (!providerRefundId && lastAttempt?.metadata?.idempotentProviderSubmission && Number(lastAttempt.providerAmount || 0) > 0) {
      const payment = await this.orderRepository.findRefundablePaymentByOrderId(returnRequest.orderId);
      if (!payment?.provider_payment_id) throw new AppError("Original provider payment is unavailable", 409);
      providerResult = await this.razorpayProvider.createRefund({ providerPaymentId: payment.provider_payment_id,
        amount: lastAttempt.providerAmount, returnId: String(returnRequest._id), idempotencyKey: lastAttempt.attemptId, notes: {
          orderId: returnRequest.orderId, returnId: String(returnRequest._id),
          referenceId: returnRequest.refund.referenceId || `return_${returnRequest._id}`,
        } });
      providerRefundId = providerResult.refundId;
      returnRequest.refund.providerRefundId = providerRefundId;
      returnRequest.providerRefundId = providerRefundId;
    }
    if (!providerRefundId) throw new AppError("Provider refund ID is missing. Reconcile the original provider request before retrying.", 409);
    if (!providerResult) providerResult = await this.razorpayProvider.fetchRefund(providerRefundId);
    if (lastAttempt) {
      lastAttempt.status = providerResult.status;
      lastAttempt.metadata = providerResult.metadata || {};
      lastAttempt.completedAt = new Date();
    }
    if (["processed", "completed"].includes(providerResult.status)) {
      const expectedWalletAmount = Number(lastAttempt?.walletAmount || returnRequest.refund?.walletAmount || 0);
      await this.ensureWalletRefund(
        returnRequest,
        expectedWalletAmount,
        returnRequest.refund?.referenceId || `return_${returnRequest._id}`,
        returnRequest.refund?.method || "auto",
        lastAttempt?.attemptId || "provider_sync",
      );
      try {
        return await this.finalizeRefund(
          returnRequest,
          Number(returnRequest.refund?.approvedAmount || returnRequest.refundAmount),
          actor,
          {
            referenceId: returnRequest.refund?.referenceId || `return_${returnRequest._id}`,
            method: returnRequest.refund?.method || "original_payment",
            note: "Provider refund synchronized",
            providerStatus: providerResult.status,
          },
        );
      } catch (error) {
        returnRequest.status = "refund_failed";
        returnRequest.refund.status = "manual_review";
        returnRequest.refund.failureReason = error.message;
        returnRequest.lastError = error.message;
        this.appendTimeline(returnRequest, "refund_failed", actor, {
          reason: error.message,
          note: "Provider refund completed but finance finalization requires review",
          metadata: { providerRefundId, providerStatus: providerResult.status },
        });
        await returnRequest.save();
        throw error;
      }
    }
    if (["failed", "rejected"].includes(providerResult.status)) {
      returnRequest.status = "refund_failed";
      returnRequest.refund.status = "failed";
      returnRequest.refund.failureReason = providerResult.failureReason || `Provider status: ${providerResult.status}`;
    } else {
      returnRequest.status = "refund_pending";
      returnRequest.refund.status = "provider_pending";
    }
    this.appendTimeline(returnRequest, returnRequest.status, actor, {
      note: "Provider refund synchronized",
      metadata: { providerRefundId, providerStatus: providerResult.status },
    });
    await returnRequest.save();
    return returnRequest;
  }

  async handleProviderRefundWebhook(entity = {}, eventType = "refund.processed", actor = {}) {
    const providerRefundId = entity.id;
    if (!providerRefundId) throw new AppError("Provider refund ID is missing", 400);
    const returnRequest = await ReturnModel.findOne({
      $or: [
        { "refund.providerRefundId": providerRefundId },
        { providerRefundId },
      ],
    });
    if (!returnRequest) return { acknowledged: true, ignored: true };

    const providerStatus = entity.status || eventType.split(".")[1] || "pending";
    const lastAttempt = returnRequest.refund.attempts[returnRequest.refund.attempts.length - 1];
    if (lastAttempt) {
      lastAttempt.status = providerStatus;
      lastAttempt.metadata = entity;
      lastAttempt.completedAt = new Date();
    }
    const systemActor = {
      userId: actor.userId || "razorpay-webhook",
      role: actor.role || "system",
    };

    if (["processed", "completed"].includes(providerStatus)) {
      const expectedWalletAmount = Number(lastAttempt?.walletAmount || returnRequest.refund?.walletAmount || 0);
      await this.ensureWalletRefund(
        returnRequest,
        expectedWalletAmount,
        returnRequest.refund?.referenceId || `return_${returnRequest._id}`,
        returnRequest.refund?.method || "auto",
        lastAttempt?.attemptId || "provider_webhook",
      );
      return this.finalizeRefund(
        returnRequest,
        Number(returnRequest.refund?.approvedAmount || returnRequest.refundAmount),
        systemActor,
        {
          referenceId: returnRequest.refund?.referenceId || `return_${returnRequest._id}`,
          method: returnRequest.refund?.method || "original_payment",
          note: "Provider refund confirmed by webhook",
        },
      );
    }

    returnRequest.status = ["failed", "rejected"].includes(providerStatus)
      ? "refund_failed"
      : "refund_pending";
    returnRequest.refund.status = ["failed", "rejected"].includes(providerStatus)
      ? "failed"
      : "provider_pending";
    returnRequest.refund.failureReason = entity.error_description || entity.error_reason || "";
    this.appendTimeline(returnRequest, returnRequest.status, systemActor, {
      reason: returnRequest.refund.failureReason || null,
      note: `Provider refund webhook: ${providerStatus}`,
      metadata: { providerRefundId, eventType },
    });
    await returnRequest.save();
    return returnRequest;
  }

  async ensureWalletRefund(returnRequest, amount, referenceId, method, attemptId) {
    const walletAmount = this.round(amount);
    if (walletAmount <= 0) return;
    await this.walletService.credit(returnRequest.buyerId, walletAmount, {
      referenceType: "return_refund",
      referenceId: `${referenceId}:wallet`,
      metadata: {
        returnId: String(returnRequest._id),
        orderId: returnRequest.orderId,
        method,
        attemptId,
      },
    });
    returnRequest.refund.walletAmount = walletAmount;
  }

  async finalizeRefund(returnRequest, refundAmount, actor, payload = {}) {
    if (returnRequest.refund?.status === "completed" || returnRequest.refundedAt) return returnRequest;
    const referenceId = payload.referenceId || `return_${returnRequest._id}`;
    const creditNote = await this.createCreditNote(returnRequest, refundAmount, actor);
    const sellerAdjustment = await this.recordSellerRefundAdjustment(returnRequest, refundAmount, actor);

    returnRequest.status = "refunded";
    returnRequest.refundAmount = refundAmount;
    returnRequest.refundReferenceId = referenceId;
    returnRequest.refundMethod = payload.method || returnRequest.refund?.method || "wallet";
    returnRequest.refundedAt = new Date();
    returnRequest.refund.status = "completed";
    returnRequest.refund.refundedAmount = refundAmount;
    returnRequest.refund.referenceId = referenceId;
    returnRequest.refund.processedAt = new Date();
    returnRequest.refund.failureReason = "";
    returnRequest.refund.metadata = {
      ...(returnRequest.refund.metadata?.toObject?.() || returnRequest.refund.metadata || {}),
      creditNoteId: creditNote?.id || null,
      creditNoteNumber: creditNote?.credit_note_number || null,
      sellerAdjustmentApplied: Boolean(sellerAdjustment),
      finalizedAt: new Date().toISOString(),
    };
    this.appendTimeline(returnRequest, "refunded", actor, {
      note: payload.note,
      metadata: {
        refundAmount,
        referenceId,
        refundMethod: returnRequest.refundMethod,
        providerRefundId: returnRequest.refund.providerRefundId || null,
      },
    });
    await returnRequest.save();
    await this.dispatchReturnCreditNotes(creditNote, actor);
    await this.syncParentOrderAfterReturnRefund(returnRequest, actor);
    await this.releaseReturnItemPayoutHolds(returnRequest, actor, "return_refund_finalized");
    await this.publishReturnEvent(DOMAIN_EVENTS.RETURN_REFUNDED_V1, returnRequest, actor, {
      refundAmount,
      referenceId,
      method: returnRequest.refundMethod,
    });
    await this.publishReturnEvent(DOMAIN_EVENTS.REFUND_PROCESSED_V1, returnRequest, actor, {
      refundAmount,
      referenceId,
      method: returnRequest.refundMethod,
    });
    return returnRequest;
  }

  async dispatchReturnCreditNotes(creditNoteBundle, actor = {}) {
    const creditNotes = [
      ...(creditNoteBundle?.sellerCreditNotes || []),
      ...(creditNoteBundle?.platformCommissionCreditNotes || []),
      creditNoteBundle?.customerFeeCreditNote,
      creditNoteBundle?.orderCreditNote,
    ].filter((creditNote) => creditNote?.id);

    if (!creditNotes.length) return;

    const dispatchActor = {
      ...actor,
      role: "super-admin",
      isSuperAdmin: true,
      userId: actor.userId || "return-refund-system",
    };

    await Promise.allSettled(
      creditNotes.map((creditNote) =>
        this.taxService.dispatchCreditNoteDocument(
          creditNote.id,
          {
            channels: ["email"],
            subject: `Reverse invoice for return ${creditNoteBundle?.credit_note_number || creditNote.credit_note_number || ""}`.trim(),
          },
          dispatchActor,
        ),
      ),
    ).then((results) => {
      results.forEach((result, index) => {
        if (result.status === "rejected") {
          logger.warn({
            err: result.reason,
            creditNoteId: creditNotes[index]?.id,
            returnCreditNoteId: creditNoteBundle?.id || null,
          }, "Return reverse invoice email dispatch failed");
        }
      });
    });
  }

  async recordSellerRefundAdjustment(returnRequest, refundAmount, actor) {
    return this.commissionService.recordRefundAdjustment(returnRequest, refundAmount, actor);
  }

  async createCreditNote(returnRequest, refundAmount, actor) {
    const originalRefundAmount = Number(returnRequest.refundBreakup?.totalRefundAmount || refundAmount || 1);
    const ratio = Math.min(Number(refundAmount || 0) / Math.max(originalRefundAmount, 1), 1);
    return this.taxService.createMarketplaceCreditNotes({
      orderId: returnRequest.orderId,
      referenceType: "return",
      referenceId: String(returnRequest._id),
      items: returnRequest.items || [],
      taxableAmount: this.round(Number(returnRequest.refundBreakup?.itemSubtotal || refundAmount) * ratio),
      taxAmount: this.round(Number(returnRequest.refundBreakup?.taxReversal || 0) * ratio),
      totalAmount: refundAmount,
      reason: returnRequest.reason,
      metadata: {
        returnId: String(returnRequest._id),
        returnNumber: returnRequest.returnNumber,
        actorId: actor.userId || null,
        refundRatio: ratio,
      },
    }, actor);
  }

  async arrangeDoorstepExchange(request, payload, actor) {
    if (!isDoorstepReturn(request) || !replacementResolution(request)) {
      throw new AppError("A doorstep exchange is available only for doorstep replacement requests", 409);
    }
    if (!["approved", "reverse_pickup_scheduled", "pickup_failed"].includes(request.status) || request.collectionQc?.collectedAt) {
      throw new AppError("This exchange is no longer awaiting arrangement", 409);
    }
    const exchangeReference = String(payload.exchangeReference || "").trim();
    if (exchangeReference) payload = { ...payload, pickupTrackingNumber: payload.pickupTrackingNumber || exchangeReference,
      replacementTrackingNumber: payload.replacementTrackingNumber || exchangeReference };
    const pickupNeeded = ["approved", "pickup_failed"].includes(request.status);
    const dispatchNeeded = !request.replacementShipmentId && !request.replacement?.shipmentId;
    if (!String(payload.courierName || "").trim() ||
      (pickupNeeded && !String(payload.pickupTrackingNumber || "").trim()) ||
      (dispatchNeeded && !String(payload.replacementTrackingNumber || "").trim())) {
      throw new AppError("Courier and an exchange booking reference are required", 400);
    }
    const existingReplacementId = request.replacementShipmentId || request.replacement?.shipmentId;
    if (existingReplacementId) {
      const shipment = await this.deliveryRepository.findShipmentById(existingReplacementId);
      if (!shipment || ["cancelled", "rto", "lost", "damaged", "delivered"].includes(shipment.status)) {
        throw new AppError("The replacement parcel needs recovery or review before another exchange visit can be arranged", 409);
      }
    }
    const pickupTracking = pickupNeeded ? payload.pickupTrackingNumber : request.reverseShipment?.trackingNumber;
    const replacementTracking = dispatchNeeded ? payload.replacementTrackingNumber : request.replacement?.trackingNumber;
    // One exchange booking may cover both linked parcel movements.
    if (payload.pickupScheduledAt && (!Number.isFinite(new Date(payload.pickupScheduledAt).getTime()) || new Date(payload.pickupScheduledAt).getTime() <= Date.now())) {
      throw new AppError("The exchange visit must be scheduled in the future", 400);
    }
    if (payload.expectedDeliveryAt && (!Number.isFinite(new Date(payload.expectedDeliveryAt).getTime()) ||
      new Date(payload.expectedDeliveryAt).getTime() <= Math.max(Date.now(), new Date(payload.pickupScheduledAt || 0).getTime()))) {
      throw new AppError("Warehouse arrival must be after the exchange visit", 400);
    }
    const id = String(request._id);
    if (!request.replacementOrderId && !request.replacement?.orderId) {
      await this.applyReplacementAction(id, { action: "approve", advanceExchange: true, note: payload.note }, actor);
    }
    if (dispatchNeeded) {
      await this.applyReplacementAction(id, {
        action: "ship", courierName: payload.courierName, trackingNumber: payload.replacementTrackingNumber,
        provider: payload.provider, shippingMode: payload.shippingMode, note: payload.note,
      }, actor);
    }
    if (pickupNeeded) {
      await this.scheduleReversePickup(id, {
        mode: "reverse_pickup", courierName: payload.courierName, trackingNumber: payload.pickupTrackingNumber,
        pickupScheduledAt: payload.pickupScheduledAt, expectedDeliveryAt: payload.expectedDeliveryAt,
        provider: payload.provider, shippingMode: payload.shippingMode, note: payload.note,
      }, actor);
    }
    const arranged = await this.getReturnOrThrow(id);
    arranged.collectionQc = { ...arranged.collectionQc, sameVisitExchange: true,
      exchangeReference: exchangeReference || pickupTracking || replacementTracking };
    await arranged.save();
    return this.getReturnOrThrow(id);
  }

  async createReplacement(returnId, payload = {}, actor = {}) {
    const request = await this.getReturnOrThrow(returnId);
    return withOrderActionLock(this.orderRepository, request.orderId,
      () => this.applyReplacementAction(returnId, payload, actor));
  }

  async applyReplacementAction(returnId, payload = {}, actor = {}) {
    const returnRequest = await this.getReturnOrThrow(returnId);
    await this.assertCanManage(returnRequest, actor);
    const order = await this.orderRepository.findByIdWithItems(returnRequest.orderId);
    await assertNoActiveRequests(this.orderRepository, returnRequest.orderId,
      selectOrderItems(order, returnRequest.items || []),
      { id: returnRequest._id || returnRequest.id, type: "return" });
    const action = payload.action || "request";
    if (action === "arrange_exchange") return this.arrangeDoorstepExchange(returnRequest, payload, actor);
    if (action === "exchange_failure") {
      if (!isDoorstepReturn(returnRequest) || !replacementResolution(returnRequest) ||
          returnRequest.status !== "reverse_pickup_scheduled" || returnRequest.collectionQc?.collectedAt)
        throw new AppError("Only an uncompleted doorstep exchange can be marked failed", 409);
      if (String(payload.note || "").trim().length < 3) throw new AppError("Explain why the exchange could not be completed", 400);
      // No collection, handover, refund or warehouse receipt is fabricated.
      returnRequest.status = "pickup_failed";
      returnRequest.collectionQc = { ...returnRequest.collectionQc, exchangeFailure: {
        reason: payload.note.trim(), at: new Date().toISOString(), actorId: actor.userId }, status: "reinspection_required" };
      this.appendTimeline(returnRequest, "exchange_failed", actor, { note: payload.note });
      await returnRequest.save();
      await this.publishReturnStatusUpdated(returnRequest, actor, { exchangeFailed: true });
      return returnRequest;
    }
    if (isDoorstepReturn(returnRequest) && action === "request") throw new AppError("Prepare the doorstep replacement before the courier visit", 409);
    if (isDoorstepReturn(returnRequest) && action === "approve" && returnRequest.replacementOrderId) return returnRequest;
    if (["request", "approve"].includes(action)) this.assertReturnResolutionAllowed(returnRequest, "replacement");
    if (["request", "approve"].includes(action) && !["replacement", "exchange"].includes(returnRequest.resolution)) {
      throw new AppError("The customer selected a refund; replacement is not available", 409);
    }

    if (action === "request") {
      if (!["qc_passed", "qc_completed"].includes(returnRequest.status)) {
        throw new AppError("Replacement can be requested only after accepted QC", 409);
      }
      this.validateTransition(returnRequest.status, "replacement_requested");
      returnRequest.resolution = "replacement";
      returnRequest.status = "replacement_requested";
      returnRequest.replacement.status = "requested";
      returnRequest.replacement.metadata = payload.metadata || {};
      this.appendTimeline(returnRequest, "replacement_requested", actor, payload);
    } else if (action === "approve") {
      const advanceExchange = payload.advanceExchange === true && replacementResolution(returnRequest);
      if (!advanceExchange) this.assertAdmin(actor, "approve and create a replacement order");
      if (!["replacement_requested", "replacement_pending", ...(advanceExchange ? isDoorstepReturn(returnRequest) ? ["approved", "reverse_pickup_scheduled", "pickup_failed"] : ["reverse_pickup_scheduled", "manual_ship_back"] : [])].includes(returnRequest.status)) {
        throw new AppError("Replacement approval is not available in the current status", 409);
      }
      if (returnRequest.replacement?.orderId) return returnRequest;

      const originalOrder = await this.orderRepository.findByIdWithItems(returnRequest.orderId);
      if (!originalOrder) throw new AppError("Original order not found", 404);
      const replacementOrderId = uuidv4();
      const replacementItems = (returnRequest.items || [])
        .filter((item) => Number(item.receivedQuantity || item.approvedQuantity || 0) > 0 && (advanceExchange || ["sellable", "damaged"].includes(item.qcResult)))
        .map((returnItem) => {
          const source = (originalOrder.items || []).find((item) => String(item.id) === String(returnItem.orderItemId));
          if (!source) throw new AppError(`Original order item ${returnItem.orderItemId} not found`, 409);
          const quantity = Number(returnItem.receivedQuantity || returnItem.approvedQuantity || returnItem.quantity || 0);
          const productSnapshot = this.parseJson(source.product_snapshot, {});
          return {
            productId: source.product_id,
            title: source.product_title,
            slug: source.product_slug,
            sku: source.product_sku,
            image: source.product_image,
            brand: source.brand,
            category: source.category,
            hsnCode: source.hsn_code,
            gstRate: source.gst_rate,
            variantId: source.variant_id,
            variantSku: source.variant_sku,
            variantTitle: source.variant_title,
            attributes: this.parseJson(source.attributes, {}),
            sellerId: source.seller_id,
            organizationId: source.organization_id,
            storeId: source.store_id,
            warehouseId: source.warehouse_id,
            quantity,
            unitPrice: 0,
            lineTotal: 0,
            discountAmount: 0,
            taxAmount: 0,
            taxBreakup: {},
            productSnapshot: {
              ...productSnapshot,
              returnPolicy: { returnable: false, eligible: false, returnWindowDays: 0, source: "replacement_order" },
            },
            pricingSnapshot: { originalOrderItemId: source.id, originalUnitPrice: Number(source.unit_price || 0) },
          };
        });
      if (!replacementItems.length) throw new AppError("No QC-approved items are available for replacement", 409);

      await this.inventoryService.reserveForOrder(replacementOrderId, returnRequest.buyerId, replacementItems);
      let replacementOrder;
      try {
        replacementOrder = await this.orderRepository.createOrder({
          id: replacementOrderId,
          orderNumber: `REP-${String(originalOrder.order_number || returnRequest.orderId).replace(/^ORD-/, "")}-${String(returnRequest._id).slice(-6).toUpperCase()}`,
          buyerId: returnRequest.buyerId,
          status: ORDER_STATUS.CONFIRMED,
          paymentStatus: PAYMENT_STATUS.CAPTURED,
          currency: originalOrder.currency || "INR",
          subtotalAmount: 0,
          discountAmount: 0,
          taxAmount: 0,
          totalAmount: 0,
          payableAmount: 0,
          walletDiscountAmount: 0,
          shippingFeeAmount: 0,
          paymentProvider: "replacement",
          shippingAddress: this.parseJson(originalOrder.shipping_address, {}),
          taxBreakup: {},
          platformFeeAmount: 0,
          platformFeeBreakup: [],
          items: replacementItems,
          createdBy: actor.userId,
          updatedBy: actor.userId,
          actorRole: actor.role,
          metadata: {
            orderType: "replacement",
            originalOrderId: returnRequest.orderId,
            returnId: String(returnRequest._id),
            returnNumber: returnRequest.returnNumber,
            customerPayable: 0,
          },
        });
      } catch (error) {
        await this.inventoryService.releaseForOrder(replacementOrderId, {
          reason: "replacement_order_creation_failed",
          actorId: actor.userId,
          actorRole: actor.role,
        }).catch(() => null);
        throw error;
      }
      if (!advanceExchange) {
        this.validateTransition(returnRequest.status, "replacement_created");
        returnRequest.status = "replacement_created";
      }
      returnRequest.replacementOrderId = replacementOrderId;
      returnRequest.replacement = {
        ...(returnRequest.replacement?.toObject?.() || returnRequest.replacement || {}),
        status: "created",
        orderId: replacementOrderId,
        orderNumber: replacementOrder.orderNumber,
        createdAt: new Date(),
        metadata: { ...(payload.metadata || {}), doorstepExchange: advanceExchange },
      };
      if (!advanceExchange) this.appendTimeline(returnRequest, "replacement_pending", actor, payload);
      this.appendTimeline(returnRequest, "replacement_created", actor, { ...payload, metadata: { replacementOrderId } });
    } else if (action === "ship") {
      const doorstep = isDoorstepReturn(returnRequest);
      if (doorstep ? !["approved", "reverse_pickup_scheduled", "pickup_failed"].includes(returnRequest.status) ||
        !returnRequest.replacementOrderId || returnRequest.replacement?.shipmentId || returnRequest.collectionQc?.collectedAt
        : returnRequest.status !== "replacement_created") throw new AppError("Replacement order is not ready to ship", 409);
      if (payload.expectedDeliveryAt &&
        (!Number.isFinite(new Date(payload.expectedDeliveryAt).getTime()) ||
          new Date(payload.expectedDeliveryAt).getTime() <= Date.now())) {
        throw new AppError("Expected customer delivery must be a valid future date", 400);
      }
      const trackingNumber = payload.trackingNumber || payload.awbNumber;
      if (!payload.courierName || !trackingNumber) throw new AppError("Courier and tracking number are required", 400);
      const shipment = await this.deliveryRepository.createShipment({
        orderId: returnRequest.replacementOrderId,
        returnId: String(returnRequest._id),
        sellerId: returnRequest.sellerId || returnRequest.items[0]?.sellerId || "platform",
        shipmentType: "replacement",
        direction: "forward",
        provider: payload.provider || "manual",
        courierName: payload.courierName,
        awbNumber: payload.awbNumber || trackingNumber,
        trackingNumber,
        status: "initiated",
        expectedDeliveryAt: payload.expectedDeliveryAt || null,
        shippingMode: payload.shippingMode || "standard",
        pickupAddressSnapshot: payload.pickupAddressSnapshot || returnRequest.shipToSnapshot || {},
        shipToSnapshot: returnRequest.shipFromSnapshot || {},
        packageSnapshot: payload.packageSnapshot || {},
        idempotencyKey: `return:${returnRequest._id}:replacement-shipment`,
        metadata: { returnNumber: returnRequest.returnNumber, originalOrderId: returnRequest.orderId },
        createdBy: actor.userId,
        updatedBy: actor.userId,
      });
      if (!doorstep) {
        this.validateTransition(returnRequest.status, "replacement_shipped");
        returnRequest.status = "replacement_shipped";
      }
      returnRequest.replacementShipmentId = shipment.id;
      Object.assign(returnRequest.replacement, {
        status: "shipped",
        shipmentId: shipment.id,
        courierName: payload.courierName,
        awbNumber: payload.awbNumber || trackingNumber,
        trackingNumber,
        shippedAt: new Date(),
      });
      this.appendTimeline(returnRequest, "replacement_shipped", actor, { ...payload, metadata: { shipmentId: shipment.id } });
    } else if (action === "deliver") {
      if (!isDoorstepReturn(returnRequest)) this.assertAdmin(actor, "confirm replacement delivery");
      if (isDoorstepReturn(returnRequest)) {
        if (payload.handoverConfirmed !== true) throw new AppError("Confirm the replacement was physically handed to the customer", 409);
        if (!returnRequest.collectionQc?.collectedAt || !returnRequest.collectionQc?.allAccepted)
          throw new AppError("Complete passing doorstep QC and collect every exchange item before handover", 409);
      }
      if (returnRequest.status !== "replacement_shipped") throw new AppError("Replacement is not currently shipped", 409);
      if (isDoorstepReturn(returnRequest)) {
        const shipmentId = returnRequest.replacementShipmentId || returnRequest.replacement?.shipmentId;
        if (!shipmentId) throw new AppError("Linked replacement shipment is required", 409);
        const { DeliveryService } = require("../../delivery/services/delivery.service");
        const deliveryService = new DeliveryService({
          deliveryRepository: this.deliveryRepository,
          orderRepository: this.orderRepository,
          commissionService: this.commissionService,
        });
        await deliveryService.addTrackingEvent(shipmentId, {
          status: "delivered", note: payload.note || "Replacement handed over after doorstep QC and collection",
          eventTime: new Date().toISOString(),
        }, actor);
        return this.getReturnOrThrow(returnId);
      }
      this.validateTransition(returnRequest.status, "replacement_delivered");
      returnRequest.status = "replacement_delivered";
      returnRequest.replacement.status = "delivered";
      returnRequest.replacement.deliveredAt = new Date();
      this.appendTimeline(returnRequest, "replacement_delivered", actor, payload);
    } else if (action === "complete") {
      this.assertAdmin(actor, "complete a replacement");
      if (returnRequest.status !== "replacement_delivered") throw new AppError("Replacement delivery must be confirmed first", 409);
      this.validateTransition(returnRequest.status, "replaced");
      returnRequest.status = "replaced";
      returnRequest.replacement.status = "completed";
      this.appendTimeline(returnRequest, "replaced", actor, payload);
    } else {
      throw new AppError("Unsupported replacement action", 400);
    }

    await returnRequest.save();
    await this.publishReturnStatusUpdated(returnRequest, actor, {
      replacementAction: action,
      replacementOrderId: returnRequest.replacementOrderId || null,
      replacementShipmentId: returnRequest.replacementShipmentId || null,
    });
    return returnRequest;
  }

  async cancelUncollectedDoorstepReplacement(returnRequest, actor, reason) {
    if (!returnRequest.replacementOrderId || returnRequest.collectionQc?.collectedAt) return;
    const { CancellationService } = require("../../cancellation/services/cancellation.service");
    const cancellationService = new CancellationService({
      orderRepository: this.orderRepository, inventoryService: this.inventoryService,
      deliveryRepository: this.deliveryRepository, walletService: this.walletService,
      commissionService: this.commissionService,
    });
    // The established cancellation flow checks courier handover, releases stock
    // and cancels unused packages. A parcel still with the courier must first
    // be recovered; closing the claim must not silently lose that stock.
    const replacementShipmentId = returnRequest.replacementShipmentId || returnRequest.replacement?.shipmentId;
    const replacementShipment = replacementShipmentId
      ? await this.deliveryRepository.findShipmentById(replacementShipmentId) : null;
    const recoveredShipment = replacementShipment?.status === "rto";
    const cancellation = await cancellationService.cancelOrder(returnRequest.replacementOrderId, {
      ...(recoveredShipment ? {
        source: "shipment_rto", shipmentId: replacementShipment.id,
        sellerId: replacementShipment.seller_id,
        organizationId: replacementShipment.organization_id || null,
      } : {}),
      reason: reason || "Uncollected doorstep exchange closed",
      idempotencyKey: `doorstep:${returnRequest._id}:cancel:${returnRequest.replacementOrderId}`,
    }, actor);
    if (cancellation.status !== "completed") throw new AppError("Complete replacement order recovery before closing this return", 409);
    returnRequest.replacement = { ...(returnRequest.replacement.toObject?.() || returnRequest.replacement),
      status: "cancelled", metadata: { ...(returnRequest.replacement.metadata || {}), cancellationId: cancellation.id } };
  }

  async closeReturn(returnId, payload, actor = {}) {
    this.assertAdmin(actor, "close a return");
    const returnRequest = await this.getReturnOrThrow(returnId);
    await this.assertCanManage(returnRequest, actor);
    if (returnRequest.status === "qc_failed" && returnRequest.qcReview?.status !== "resolved") {
      throw new AppError("Resolve the failed quality check before closing this return", 409);
    }
    if (
      returnRequest.status === "qc_failure_upheld" &&
      returnRequest.returnToCustomer?.required !== false &&
      returnRequest.returnToCustomer?.status !== "delivered"
    ) {
      throw new AppError("The rejected product must be delivered back to the customer before closing", 409);
    }
    if (
      returnRequest.status === "refund_pending" ||
      ["pending", "provider_pending", "manual_review"].includes(returnRequest.refund?.status)
    ) {
      throw new AppError("Return cannot be closed while refund processing is pending", 409);
    }
    if (isDoorstepReturn(returnRequest)) {
      if (returnRequest.collectionQc?.collectedAt && !["refunded", "replaced", "replacement_delivered"].includes(returnRequest.status))
        throw new AppError("Resolve the collected item's refund or replacement handover before closing", 409);
      await this.cancelUncollectedDoorstepReplacement(returnRequest, actor, payload.reason || payload.note);
    }
    this.validateTransition(returnRequest.status, "closed");
    returnRequest.status = "closed";
    returnRequest.closedAt = new Date();
    this.appendTimeline(returnRequest, "closed", actor, payload);
    await returnRequest.save();
    await this.publishReturnStatusUpdated(returnRequest, actor, {
      reason: payload.reason || payload.note || null,
    });
    return returnRequest;
  }

  async projectReturnRecords(items) {
    const shipmentIds = [...new Set(items.map(item => item.reverseShipment?.shipmentId).filter(Boolean))];
    const shipments = shipmentIds.length ? await knex("shipments").whereIn("id", shipmentIds) : [];
    const shipmentMap = new Map(shipments.map(shipment => [String(shipment.id), shipment]));
    return items.map(item => projectReverseReturn(item, shipmentMap.get(String(item.reverseShipment?.shipmentId))));
  }

  async getReturnsByBuyer(buyerId) {
    return this.projectReturnRecords(await ReturnModel.find({ buyerId }).sort({ createdAt: -1 }).lean());
  }

  async getBuyerReturnById(returnId, actor = {}) {
    const request = await this.getReturnOrThrow(returnId);
    if (String(request.buyerId) !== String(actor.userId)) throw new AppError("You can view only your own return inspection", 403);
    return this.getReturnById(returnId, actor);
  }

  async getReturnById(returnId, actor = {}) {
    const returnRequest = await this.getReturnOrThrow(returnId);
    await this.assertCanView(returnRequest, actor);
    let response = await this.enrichReturnDetail(returnRequest.toObject());
    if (response.reverseShipment?.shipmentId) {
      const shipment = await this.deliveryRepository.findShipmentById(response.reverseShipment.shipmentId);
      if (shipment) {
        response.reverseShipment = {
          ...response.reverseShipment,
          shipment,
          trackingEvents: shipment.trackingEvents || [],
        };
      }
    }
    if (response.replacement?.shipmentId) {
      const replacementShipment = await this.deliveryRepository.findShipmentById(response.replacement.shipmentId);
      if (replacementShipment) {
        response.replacement = {
          ...response.replacement,
          shipment: replacementShipment,
          trackingEvents: replacementShipment.trackingEvents || [],
        };
      }
    }
    return response;
  }

  async getReturnByOrder(orderId, actor = {}) {
    const returnRequests = await ReturnModel.find({ orderId }).sort({ createdAt: -1 });
    if (!returnRequests.length) return null;
    await Promise.all(returnRequests.map((returnRequest) => this.assertCanView(returnRequest, actor)));
    return Promise.all(
      returnRequests.map((returnRequest) => this.enrichReturnDetail(returnRequest.toObject())),
    );
  }

  async listReturns(query = {}, actor = {}) {
    const filter = {};
    if (query.status) filter.status = query.status;
    if (query.orderId) filter.orderId = query.orderId;
    if (query.buyerId) filter.buyerId = query.buyerId;
    if (query.reason) filter.reason = query.reason;
    if (query.refundStatus) filter["refund.status"] = query.refundStatus;
    if (query.shipmentStatus) filter["reverseShipment.status"] = query.shipmentStatus;
    if (query.fromDate || query.toDate) {
      filter.createdAt = {};
      if (query.fromDate) filter.createdAt.$gte = new Date(query.fromDate);
      if (query.toDate) filter.createdAt.$lte = new Date(query.toDate);
    }
    const searchText = String(query.search || "").trim();
    if (searchText) {
      const search = new RegExp(searchText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      // Resolve display values before pagination: returns store internal order/buyer IDs.
      const [orders, buyers] = await Promise.all([
        knex("orders").select("id").whereRaw("strpos(lower(order_number), lower(?)) > 0", [searchText]),
        UserModel.find({ $or: [
          { email: search }, { phone: search }, { fullName: search },
          { "profile.firstName": search }, { "profile.lastName": search },
          { $expr: { $regexMatch: {
            input: { $concat: [{ $ifNull: ["$profile.firstName", ""] }, " ", { $ifNull: ["$profile.lastName", ""] }] },
            regex: search.source, options: "i",
          } } },
        ] }).select("_id").lean(),
      ]);
      filter.$or = [
        ...["returnNumber", "orderId", "buyerId", "reason", "trackingNumber",
          "reverseShipment.trackingNumber", "reverseShipment.awbNumber",
          "reverseShipment.shipment.awb_number", "reverseShipment.shipment.tracking_number",
          "buyerSnapshot.fullName", "buyerSnapshot.firstName", "buyerSnapshot.lastName",
          "buyerSnapshot.email", "buyerSnapshot.phone", "refund.providerRefundId"].map(field => ({ [field]: search })),
        { orderId: { $in: orders.map(order => String(order.id)) } },
        { buyerId: { $in: buyers.map(buyer => String(buyer._id)) } },
      ];
    }
    if (query.returnNumber) {
      filter.returnNumber = new RegExp(String(query.returnNumber).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    }
    if (this.isAdmin(actor)) {
      if (query.sellerId) filter["items.sellerId"] = query.sellerId;
      if (query.organizationId) filter["items.organizationId"] = query.organizationId;
    } else if (this.isSeller(actor)) {
      filter["items.sellerId"] = actor.ownerSellerId || actor.sellerId || actor.userId;
      if (actor.organizationId) {
        filter.$and = [
          ...(filter.$and || []),
          {
            $or: [
              { "items.organizationId": actor.organizationId },
              { "items.organizationId": { $exists: false } },
              { "items.organizationId": "" },
            ],
          },
        ];
      }
    }
    if (!this.isAdmin(actor) && !this.isSeller(actor)) filter.buyerId = actor.userId;
    const limit = Math.min(Number(query.limit || 50), 200);
    const offset = Number(query.offset || 0);
    const sortMap = {
      createdAt: "createdAt",
      requestedAt: "requestedAt",
      refundAmount: "refundAmount",
      status: "status",
      reason: "reason",
      orderId: "orderId",
      buyerId: "buyerId",
      returnNumber: "returnNumber",
    };
    const sortKey = sortMap[query.sortBy] || "createdAt";
    const sortDir = query.sortDir === "asc" ? 1 : -1;
    const [items, total] = await Promise.all([
      ReturnModel.find(filter).sort({ [sortKey]: sortDir }).skip(offset).limit(limit).lean(),
      ReturnModel.countDocuments(filter),
    ]);

    const orderIds = [...new Set((items || []).map((it) => it.orderId).filter(Boolean))];
    let orderNumberMap = new Map();
    if (orderIds.length) {
      const rows = await this.orderRepository.findOrderNumbersByIds(orderIds);
      orderNumberMap = new Map((rows || []).map((r) => [String(r.id), r.order_number]));
    }

    const projectedItems = await this.projectReturnRecords(items);
    const enrichedItems = projectedItems.map((item) => {
      const resolvedOrderNumber = item.order_number || orderNumberMap.get(String(item.orderId)) || item.orderNumber || null;
      return {
        ...item,
        order_number: resolvedOrderNumber,
        orderNumber: resolvedOrderNumber,
      };
    });

    return { items: enrichedItems, total, limit, offset };
  }

  async publishReturnEvent(eventName, returnRequest, actor = {}, extra = {}) {
    const order = await this.orderRepository.findById(returnRequest.orderId).catch(() => null);
    await eventPublisher.publish(
      makeEvent(
        eventName,
        {
          returnId: String(returnRequest._id || returnRequest.id),
          returnNumber: returnRequest.returnNumber || null,
          notificationRevision: String(returnRequest.timeline?.length || returnRequest.updatedAt || ""),
          refundStatus: returnRequest.refund?.status,
          refundTotalAmount: returnRequest.refund?.refundedAmount,
          approvedRefundAmount: returnRequest.refund?.approvedAmount,
          refundMethod: returnRequest.refund?.method,
          refundReference: returnRequest.refund?.referenceId,
          orderId: returnRequest.orderId,
          orderNumber: order?.order_number || order?.orderNumber || null,
          buyerId: returnRequest.buyerId,
          sellerId: returnRequest.sellerId || null,
          status: returnRequest.status,
          reason: returnRequest.reason,
          updatedBy: actor.userId || null,
          actorRole: actor.role || null,
          ...extra,
        },
        { source: "returns-module", aggregateId: returnRequest.orderId },
      ),
    );
  }

  async publishReturnStatusUpdated(returnRequest, actor = {}, extra = {}) {
    return this.publishReturnEvent(
      DOMAIN_EVENTS.RETURN_STATUS_UPDATED_V1,
      returnRequest,
      actor,
      extra,
    );
  }
}

const ReturnService = new ReturnServiceClass();

module.exports = { ReturnService, ReturnServiceClass };
