const { allocateItemShipping, selectedItemComponent } = require("../../../shared/domain/item-money-allocation");
const { withOrderActionLock, assertNoActiveRequests } = require("../../../shared/domain/order-action-guard");
const { selectOrderItems } = require("../../../shared/domain/order-request-lock");
const crypto = require("crypto");
const { ReturnModel } = require("../../returns/models/return.model");
const { v4: uuidv4 } = require("uuid");
const { AppError } = require("../../../shared/errors/app-error");
const { ORDER_STATUS, PAYMENT_PROVIDER, PAYMENT_STATUS } = require("../../../shared/domain/commerce-constants");
const { OrderRepository } = require("../../order/repositories/order.repository");
const { InventoryService } = require("../../inventory/services/inventory.service");
const { WalletService } = require("../../wallet/services/wallet.service");
const { DeliveryRepository } = require("../../delivery/repositories/delivery.repository");
const { TaxService } = require("../../tax/services/tax.service");
const { DealService } = require("../../deal/services/deal.service");
const { CommissionService } = require("../../seller/services/commission.service");
const { RazorpayProvider } = require("../../../infrastructure/payments/providers/razorpay.provider");
const { CancellationRepository } = require("../repositories/cancellation.repository");
const { makeEvent } = require("../../../contracts/events/event");
const { DOMAIN_EVENTS } = require("../../../contracts/events/domain-events");
const { eventPublisher } = require("../../../infrastructure/events/event-publisher");
const { commerceSettingsService } = require("../../admin/services/commerce-settings.service");
const { prorateMoney } = require("../../../shared/domain/quantity-allocation");
const { knex } = require("../../../infrastructure/postgres/postgres-client");

const CANCELLABLE_ORDER_STATUSES = new Set([
  ORDER_STATUS.PENDING_PAYMENT,
  ORDER_STATUS.PAYMENT_FAILED,
  ORDER_STATUS.CONFIRMED,
  ORDER_STATUS.PROCESSING,
  ORDER_STATUS.PACKED,
  ORDER_STATUS.READY_TO_SHIP,
  ORDER_STATUS.ON_HOLD,
]);
const CANCELLABLE_SHIPMENT_STATUSES = new Set(["initiated", "manifested", "failed", "cancelled"]);

class CancellationService {
  constructor({
    cancellationRepository = new CancellationRepository(),
    orderRepository = new OrderRepository(),
    inventoryService = new InventoryService(),
    walletService = new WalletService(),
    deliveryRepository = new DeliveryRepository(),
    taxService = new TaxService({ orderRepository }),
    dealService = new DealService(),
    commissionService = CommissionService,
    razorpayProvider = new RazorpayProvider(),
  } = {}) {
    this.cancellationRepository = cancellationRepository;
    this.orderRepository = orderRepository;
    this.inventoryService = inventoryService;
    this.walletService = walletService;
    this.deliveryRepository = deliveryRepository;
    this.taxService = taxService;
    this.dealService = dealService;
    this.commissionService = commissionService;
    this.razorpayProvider = razorpayProvider;
  }

  round(value) {
    return Number(Number(value || 0).toFixed(2));
  }

  parseJson(value, fallback = {}) {
    if (!value) return fallback;
    if (typeof value === "string") {
      try { return JSON.parse(value); } catch { return fallback; }
    }
    return value;
  }

  isAdmin(actor = {}) {
    return ["admin", "sub-admin", "super-admin"].includes(actor.role) || actor.isSuperAdmin;
  }

  isSeller(actor = {}) {
    return ["seller", "seller-admin", "seller-sub-admin"].includes(actor.role);
  }

  makeNumber() {
    return `CAN-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
  }

  makeIdempotencyKey(orderId, items, payload, actor) {
    if (payload.idempotencyKey) return payload.idempotencyKey;
    const identity = JSON.stringify({
      orderId,
      items: items.map((item) => [item.orderItemId, item.quantity]).sort(),
      reason: payload.reason,
      actorId: actor.userId,
    });
    return `cancel:${orderId}:${crypto.createHash("sha256").update(identity).digest("hex").slice(0, 32)}`;
  }

  async assertCanCancel(order, items, actor) {
    const isBuyer = String(order.buyer_id) === String(actor.userId);
    if (isBuyer || this.isAdmin(actor)) return;
    if (this.isSeller(actor)) {
      const sellerId = String(actor.ownerSellerId || actor.userId);
      if (items.every((item) => String(item.sellerId) === sellerId)) return;
    }
    throw new AppError("You are not allowed to cancel these order items", 403);
  }

  normalizeItems(order, requestedItems = [], returnReservedByItem = new Map()) {
    const source = requestedItems.length
      ? requestedItems
      : (order.items || []).map((item) => ({ orderItemId: item.id, quantity: Number(item.quantity || 0) - Number(item.cancelled_quantity || 0) }));
    const seen = new Set();
    return source.map((requested) => {
      const orderItem = (order.items || []).find((item) =>
        String(item.id) === String(requested.orderItemId || requested.id) ||
        (
          String(item.product_id) === String(requested.productId || "") &&
          String(item.variant_sku || item.variant_id || "") === String(requested.variantSku || requested.variantId || "")
        ),
      );
      if (!orderItem) throw new AppError("One or more cancellation items are not part of the order", 400);
      if (seen.has(String(orderItem.id))) throw new AppError("Duplicate cancellation item", 400);
      seen.add(String(orderItem.id));
      const returnReserved = Number(returnReservedByItem.get(String(orderItem.id)) || 0);
      const remaining = Math.max(
        Number(orderItem.quantity || 0) - Number(orderItem.cancelled_quantity || 0) - returnReserved,
        0,
      );
      const quantity = Number(requested.quantity ?? remaining);
      const itemLabel = orderItem.product_title || orderItem.product_id;
      if (remaining <= 0) {
        const message = returnReserved > 0
          ? `${itemLabel} is already in a return/refund request and cannot be cancelled`
          : `${itemLabel} is already fully cancelled`;
        throw new AppError(message, 409, null, "ITEM_ALREADY_PROCESSED");
      }
      if (!Number.isInteger(quantity) || quantity <= 0) {
        throw new AppError(`Cancellation quantity for ${itemLabel} must be a positive whole number`, 400);
      }
      if (quantity > remaining) {
        throw new AppError(
          `Only ${remaining} unit${remaining === 1 ? " is" : "s are"} still cancellable for ${itemLabel}`,
          409,
        );
      }
      if (quantity !== remaining) {
        throw new AppError(
          `Partial quantity cancellation is not supported. Cancel all ${remaining} remaining unit${remaining === 1 ? "" : "s"} of ${itemLabel}`,
          400,
          null,
          "FULL_PRODUCT_CANCELLATION_REQUIRED",
        );
      }
      const itemAmount = prorateMoney(orderItem.line_total, quantity, orderItem.quantity);
      const discountAmount = prorateMoney(orderItem.discount_amount, quantity, orderItem.quantity);
      const taxAmount = prorateMoney(orderItem.tax_amount, quantity, orderItem.quantity);
      const taxBreakup = this.parseJson(orderItem.tax_breakup, {});
      const additionalTaxAmount = prorateMoney(taxBreakup.taxPayableAmount, quantity, orderItem.quantity);
      return {
        orderItemId: orderItem.id,
        productId: orderItem.product_id,
        productTitle: orderItem.product_title,
        variantId: orderItem.variant_id || "",
        variantSku: orderItem.variant_sku || "",
        sellerId: orderItem.seller_id,
        quantity,
        orderedQuantity: Number(orderItem.quantity || 0),
        itemAmount,
        discountAmount,
        taxAmount,
        // Inclusive GST is already part of line_total. Add only tax that was
        // charged separately at checkout so a cancellation cannot refund GST twice.
        refundAmount: this.round(Math.max(itemAmount - discountAmount + additionalTaxAmount, 0)),
      };
    });
  }

  async getReturnReservedQuantities(orderId) {
    const returns = await ReturnModel.find({
      orderId,
      status: { $nin: ["rejected", "qc_failure_upheld"] },
    }).lean();
    const quantities = new Map();
    returns.forEach((returnRequest) => {
      const status = String(returnRequest.status || "").toLowerCase();
      const refundStatus = String(returnRequest.refund?.status || "").toLowerCase();
      if (status === "closed" && !["completed", "not_required"].includes(refundStatus)) return;
      (returnRequest.items || []).forEach((item) => {
        if (!item.orderItemId) return;
        const key = String(item.orderItemId);
        const quantity = Number(
          item.receivedQuantity || item.approvedQuantity || item.requestedQuantity || item.quantity || 0,
        );
        quantities.set(key, (quantities.get(key) || 0) + Math.max(quantity, 0));
      });
    });
    return quantities;
  }

  async getPendingCancellationReservedQuantities(orderId) {
    const cancellations = await this.cancellationRepository.listByOrder(orderId);
    const quantities = new Map();
    cancellations
      .filter((request) => !["completed", "failed", "rejected"].includes(String(request.status || "").toLowerCase()))
      .forEach((request) => {
        (request.items || []).forEach((item) => {
          const key = String(item.orderItemId || item.order_item_id || "");
          if (!key) return;
          quantities.set(key, (quantities.get(key) || 0) + Math.max(Number(item.quantity || 0), 0));
        });
      });
    return quantities;
  }

  isFullCancellation(order, items) {
    const cancelledByItem = new Map(items.map((item) => [String(item.orderItemId), Number(item.quantity || 0)]));
    return (order.items || []).every((item) => {
      const remaining = Number(item.quantity || 0) - Number(item.cancelled_quantity || 0);
      return Number(cancelledByItem.get(String(item.id)) || 0) === remaining;
    });
  }

  calculateRefund(order, items, payment, fullCancellation = false, additionalRefundAmount = 0) {
    const itemRefundAmount = this.round(items.reduce((sum, item) => sum + item.refundAmount, 0));
    const refundAmount = this.round(
      itemRefundAmount +
      selectedItemComponent(order, items, Number(order.cod_charge_amount || 0)) +
      Number(additionalRefundAmount || 0),
    );
    const walletRefundAmount = this.round(Math.min(
      selectedItemComponent(order, items, Number(order.wallet_discount_amount || 0)),
      refundAmount,
    ));
    const captured = payment?.status === PAYMENT_STATUS.CAPTURED || order.payment_status === PAYMENT_STATUS.CAPTURED;
    const isCod = (payment?.provider || order.payment_provider) === PAYMENT_PROVIDER.COD;
    // Captured COD means cash was actually collected. There is no gateway rail
    // to reverse, so retain the cash portion as a provider/manual amount; the
    // refund processor will route it to Admin manual review. Uncaptured COD has
    // no cash component to return.
    const providerRefundAmount = captured
      ? this.round(refundAmount - walletRefundAmount)
      : 0;
    return {
      refundAmount,
      walletRefundAmount,
      providerRefundAmount,
      refundRequired: captured && refundAmount > 0,
      captured,
      isCod,
    };
  }

  async previewCancellation(orderId, payload = {}, actor = {}) {
    const order = await this.orderRepository.findByIdWithItems(orderId);
    if (!order) throw new AppError("Order not found", 404);
    await assertNoActiveRequests(this.orderRepository, orderId, selectOrderItems(order, payload.items || []));
    const [returnReservedByItem, cancellationReservedByItem] = await Promise.all([
      this.getReturnReservedQuantities(orderId),
      this.getPendingCancellationReservedQuantities(orderId),
    ]);
    const reservedByItem = new Map(returnReservedByItem);
    cancellationReservedByItem.forEach((quantity, itemId) => {
      reservedByItem.set(itemId, (reservedByItem.get(itemId) || 0) + quantity);
    });
    const items = this.normalizeItems(order, payload.items || [], reservedByItem);
    await this.assertCanCancel(order, items, actor);
    await this.assertShipmentsCancellable(order, items);

    const fullCancellation = this.isFullCancellation(order, items);
    const payment = await this.orderRepository.findRefundablePaymentByOrderId(orderId);
    const commerceSettings = await commerceSettingsService.getSettings();
    const componentPolicies = commerceSettings.returns?.refundPolicy || {};
    const scenario = this.isSeller(actor)
      ? "sellerCancellation"
      : fullCancellation ? "fullCancellation" : "itemCancellation";
    const merchantFaultScenario = scenario === "sellerCancellation";
    const shippingRefundEnabled = merchantFaultScenario || componentPolicies.shipping?.[scenario] === true;
    const platformFeeRefundEnabled = merchantFaultScenario || componentPolicies.platformFee?.[scenario] === true;
    const shippingRefundAmount = shippingRefundEnabled
      ? this.getSelectedItemShippingAmount(order, items)
      : 0;
    const platformFeeRefundAmount = platformFeeRefundEnabled
      ? this.getSelectedItemPlatformFeeAmount(order, items)
      : 0;
    const refund = this.calculateRefund(
      order,
      items,
      payment,
      fullCancellation,
      shippingRefundAmount + platformFeeRefundAmount,
    );
    const refundDestination = commerceSettings.payments?.refundDestination || "original_payment_method";
    if (refundDestination === "wallet" && refund.captured && refund.refundAmount > 0) {
      refund.walletRefundAmount = refund.refundAmount;
      refund.providerRefundAmount = 0;
      refund.refundRequired = true;
    }
    const cancellationRefundMode = commerceSettings.payments?.cancellationRefundMode || "manual_after_approval";
    return {
      orderId,
      scope: fullCancellation ? "full" : "partial",
      scenario,
      items,
      itemRefundAmount: this.round(items.reduce((sum, item) => sum + Number(item.refundAmount || 0), 0)),
      shippingRefundAmount,
      platformFeeRefundAmount,
      totalRefundAmount: refund.refundAmount,
      walletRefundAmount: refund.walletRefundAmount,
      providerRefundAmount: refund.providerRefundAmount,
      refundRequired: refund.refundRequired,
      refundDestination,
      refundHandling: refund.refundRequired
        ? cancellationRefundMode === "automatic_after_approval" ? "automatic" : "platform_review"
        : "not_required",
      paymentProvider: payment?.provider || order.payment_provider || null,
    };
  }

  async cancelOrder(orderId, payload = {}, actor = {}) {
    return withOrderActionLock(this.orderRepository, orderId, () => this.cancelOrderLocked(orderId, payload, actor));
  }

  async cancelOrderLocked(orderId, payload = {}, actor = {}) {
    const order = await this.orderRepository.findByIdWithItems(orderId);
    if (!order) throw new AppError("Order not found", 404);
    const rtoSettlement = payload.source === "shipment_rto";
    if (rtoSettlement && !this.isAdmin(actor)) {
      throw new AppError("Only the system or an admin can finalize an RTO settlement", 403);
    }
    // Resolve retries before validating quantities. The original request may
    // already have increased cancelled_quantity, making its payload look stale.
    if (payload.idempotencyKey) {
      const existing = await this.cancellationRepository.findByIdempotencyKey(payload.idempotencyKey);
      if (existing) {
        const sameOrder = String(existing.order_id) === String(orderId);
        const sameRequester = String(existing.requested_by || "") === String(actor.userId || "");
        if (!sameOrder || (!sameRequester && !this.isAdmin(actor))) {
          throw new AppError("Cancellation request key is already in use", 409);
        }
        return rtoSettlement && existing.status !== "completed"
          ? this.processCancellation(existing.id, actor)
          : existing;
      }
    }
    // A multi-seller parent order can already be `shipped` because another
    // seller handed over their package. Seller cancellation eligibility must
    // therefore be decided from the affected seller shipment(s), which is
    // enforced by assertShipmentsCancellable below. This also repairs legacy
    // shipments that were directly marked cancelled before the cancellation
    // workflow was introduced.
    if (!rtoSettlement && !this.isSeller(actor) && !CANCELLABLE_ORDER_STATUSES.has(order.status)) {
      throw new AppError("Order cannot be cancelled after shipment handover. Use return or RTO flow.", 409);
    }
    let requestedItems = payload.items || [];
    if (rtoSettlement && requestedItems.length === 0) {
      requestedItems = (order.items || [])
        .filter((item) =>
          String(item.seller_id || "") === String(payload.sellerId || "") &&
          String(item.organization_id || "default") === String(payload.organizationId || "default"),
        )
        .map((item) => ({
          orderItemId: item.id,
          quantity: Number(item.quantity || 0) - Number(item.cancelled_quantity || 0),
        }))
        .filter((item) => item.quantity > 0);
      if (!requestedItems.length) {
        throw new AppError("No active order items were found for the RTO shipment", 409);
      }
    }
    if (this.isSeller(actor) && requestedItems.length === 0) {
      const sellerId = String(actor.ownerSellerId || actor.userId);
      requestedItems = (order.items || [])
        .filter((item) => String(item.seller_id) === sellerId)
        .map((item) => ({
          orderItemId: item.id,
          quantity: Number(item.quantity || 0) - Number(item.cancelled_quantity || 0),
        }))
        .filter((item) => item.quantity > 0);
      if (requestedItems.length === 0) {
        throw new AppError("There are no active items from this seller to cancel", 409);
      }
    }
    await assertNoActiveRequests(this.orderRepository, orderId, selectOrderItems(order, requestedItems));
    const [returnReservedByItem, cancellationReservedByItem] = await Promise.all([
      this.getReturnReservedQuantities(orderId),
      this.getPendingCancellationReservedQuantities(orderId),
    ]);
    const reservedByItem = new Map(returnReservedByItem);
    cancellationReservedByItem.forEach((quantity, itemId) => {
      reservedByItem.set(itemId, (reservedByItem.get(itemId) || 0) + quantity);
    });
    const items = this.normalizeItems(order, requestedItems, reservedByItem);
    await this.assertCanCancel(order, items, actor);
    const fullCancellation = this.isFullCancellation(order, items);
    const payment = await this.orderRepository.findRefundablePaymentByOrderId(orderId);
    const commerceSettings = await commerceSettingsService.getSettings();
    const componentPolicies = commerceSettings.returns?.refundPolicy || {};
    const allowedRefundScenarios = new Set([
      "fullCancellation", "itemCancellation", "sellerCancellation", "rtoDeliveryFailed",
    ]);
    const requestedRefundScenario = allowedRefundScenarios.has(payload.refundPolicyScenario)
      ? payload.refundPolicyScenario
      : null;
    const scenario = rtoSettlement
      ? requestedRefundScenario || "rtoDeliveryFailed"
      : this.isSeller(actor)
        ? "sellerCancellation"
        : fullCancellation
          ? "fullCancellation"
          : "itemCancellation";
    // A customer must not lose fulfilment-related charges when the seller or
    // delivery flow is responsible. Enforce this even for installations that
    // still have an older persisted policy with these flags disabled.
    const merchantFaultScenario = scenario === "sellerCancellation" || scenario === "rtoDeliveryFailed";
    const shippingRefundEnabled = merchantFaultScenario || componentPolicies.shipping?.[scenario] === true;
    const platformFeeRefundEnabled = merchantFaultScenario || componentPolicies.platformFee?.[scenario] === true;
    const shippingRefundAmount = shippingRefundEnabled
      ? this.getSelectedItemShippingAmount(order, items)
      : 0;
    const platformFeeRefundAmount = platformFeeRefundEnabled
      ? this.getSelectedItemPlatformFeeAmount(order, items)
      : 0;
    const refund = this.calculateRefund(
      order,
      items,
      payment,
      fullCancellation,
      shippingRefundAmount + platformFeeRefundAmount,
    );
    const refundDestination = commerceSettings.payments?.refundDestination || "original_payment_method";
    if (refundDestination === "wallet" && refund.captured && refund.refundAmount > 0) {
      refund.walletRefundAmount = refund.refundAmount;
      refund.providerRefundAmount = 0;
      refund.refundRequired = true;
    }
    const idempotencyKey = this.makeIdempotencyKey(orderId, items, payload, actor);
    const existing = await this.cancellationRepository.findByIdempotencyKey(idempotencyKey);
    if (existing) {
      return rtoSettlement && existing.status !== "completed"
        ? this.processCancellation(existing.id, actor)
        : existing;
    }

    if (rtoSettlement) {
      this.assertRtoShipment(order, payload);
    } else {
      await this.assertShipmentsCancellable(order, items);
    }
    const cancellation = await this.cancellationRepository.create({
      id: uuidv4(),
      cancellationNumber: this.makeNumber(),
      orderId,
      buyerId: order.buyer_id,
      scope: fullCancellation ? "full" : "partial",
      reasonCode: payload.reasonCode || "other",
      reason: payload.reason,
      sourceOrderStatus: order.status,
      items,
      refundAmount: refund.refundAmount,
      walletRefundAmount: refund.walletRefundAmount,
      providerRefundAmount: refund.providerRefundAmount,
      // Sellers report fulfilment failure; only the platform policy may choose
      // the customer's refund rail or manual-review requirement.
      refundMethod: this.isSeller(actor) ? "auto" : payload.refundMethod || "auto",
      refundStatus: refund.refundRequired || refund.walletRefundAmount > 0 ? "not_started" : "not_required",
      paymentId: payment?.id || null,
      paymentProvider: payment?.provider || order.payment_provider || null,
      idempotencyKey,
      requestedBy: actor.userId,
      requestedByRole: actor.role,
      status: rtoSettlement || this.isSeller(actor) || this.isAdmin(actor) ? "approved" : "requested",
      metadata: {
        fullCancellation,
        itemRefundAllocations: Object.fromEntries(items.map(item => {
          const shippingAmount = shippingRefundEnabled ? this.getSelectedItemShippingAmount(order, [item]) : 0;
          const platformFeeAmount = platformFeeRefundEnabled ? this.getSelectedItemPlatformFeeAmount(order, [item]) : 0;
          const codAmount = selectedItemComponent(order, [item], Number(order.cod_charge_amount || 0));
          return [String(item.orderItemId), {
            amount: this.round(Number(item.refundAmount || 0) + shippingAmount + platformFeeAmount + codAmount),
            shippingAmount, platformFeeAmount, codAmount,
          }];
        })),
        sellerSupplyCancellation: scenario === "sellerCancellation" || rtoSettlement,
        reverseSellerShipping: rtoSettlement,
        rtoSettlement,
        shipmentId: payload.shipmentId || null,
        shippingRefundAmount,
        platformFeeRefundAmount,
        refundPolicyScenario: scenario,
        sourceActorId: payload.sourceActorId || null,
        sourceActorRole: payload.sourceActorRole || null,
        refundDestination,
        refundPolicySnapshot: componentPolicies,
        requestedAt: new Date().toISOString(),
        approvalRequired: !(rtoSettlement || this.isSeller(actor) || this.isAdmin(actor)),
        initiatedByRole: actor.role || null,
        ...(rtoSettlement || this.isSeller(actor) || this.isAdmin(actor)
          ? { approvedAt: new Date().toISOString(), approvalNote: "Initiator is authorized to cancel these items" }
          : {}),
      },
    });
    await this.notifyCancellationRequested(cancellation, order, items);
    return rtoSettlement || this.isSeller(actor) || this.isAdmin(actor)
      ? this.processCancellation(cancellation.id, actor)
      : cancellation;
  }

  async notifyCancellationRequested(cancellation, order, items = []) {
    if (cancellation.status !== "requested") return;
    const { publishUseCase } = require("../../notification/services/publish-use-case");
    const sellerIds = [...new Set(items.map(item => String(item.sellerId || item.seller_id || "")).filter(Boolean))];
    const recipients = [
      ...(cancellation.buyer_id ? [{ id: String(cancellation.buyer_id), type: "buyer" }] : []),
      ...sellerIds.map(id => ({ id, type: "seller" })),
    ];
    await Promise.all(recipients.map(recipient => publishUseCase("N047", recipient.id, {
      cancellationId: String(cancellation.id), cancellationNumber: cancellation.cancellation_number,
      orderId: String(cancellation.order_id), orderNumber: order.order_number,
      status: "requested", recipientType: recipient.type, targetType: "order",
      viewUrl: recipient.type === "buyer"
        ? `/orders/${encodeURIComponent(cancellation.order_id)}`
        : `/app/orders/view/${encodeURIComponent(cancellation.order_id)}`,
    }, String(cancellation.id))));
  }

  async approveCancellation(cancellationId, payload = {}, actor = {}) {
    const request = await this.cancellationRepository.findById(cancellationId);
    if (!request) throw new AppError("Cancellation not found", 404);
    return withOrderActionLock(this.orderRepository, request.order_id, () => this.approveCancellationLocked(cancellationId, payload, actor));
  }

  async approveCancellationLocked(cancellationId, payload = {}, actor = {}) {
    let cancellation = await this.cancellationRepository.findById(cancellationId);
    if (!cancellation) throw new AppError("Cancellation not found", 404);
    if (!this.isAdmin(actor) && !this.isSeller(actor)) {
      throw new AppError("Only the product seller or an admin can approve cancellation requests", 403);
    }
    if (this.isSeller(actor)) {
      const sellerId = String(actor.ownerSellerId || actor.userId);
      const ownsEveryItem = (cancellation.items || []).every((item) =>
        String(item.sellerId || item.seller_id || "") === sellerId,
      );
      if (!ownsEveryItem) {
        throw new AppError("You can approve only cancellation quantities belonging to your seller account", 403);
      }
    }
    if (cancellation.status === "completed") return cancellation;
    if (cancellation.status !== "requested") {
      throw new AppError(`Cancellation cannot be approved while it is ${cancellation.status}`, 409);
    }
    const order = await this.orderRepository.findByIdWithItems(cancellation.order_id);
    await assertNoActiveRequests(this.orderRepository, cancellation.order_id, selectOrderItems(order, cancellation.items || []),
      { id: cancellation.id, type: "cancellation" });
    await this.assertApprovalQuantitiesAvailable(cancellation);
    cancellation = await this.cancellationRepository.claimCancellationApproval(cancellationId, actor, payload.note);
    if (!cancellation) throw new AppError("Cancellation request is already being reviewed", 409);
    return this.processCancellation(cancellation.id, actor);
  }

  async assertApprovalQuantitiesAvailable(cancellation) {
    const [order, requests] = await Promise.all([
      this.orderRepository.findByIdWithItems(cancellation.order_id),
      this.cancellationRepository.listByOrder(cancellation.order_id),
    ]);
    if (!order) throw new AppError("Order not found", 404);
    const committedStatuses = new Set(["approved", "processing", "manual_review", "refund_pending"]);
    const reserved = new Map();
    requests
      .filter((request) => String(request.id) !== String(cancellation.id) && committedStatuses.has(String(request.status || "")))
      .flatMap((request) => request.items || [])
      .forEach((item) => {
        const key = String(item.orderItemId || item.order_item_id || "");
        reserved.set(key, (reserved.get(key) || 0) + Number(item.quantity || 0));
      });
    for (const item of cancellation.items || []) {
      const orderItem = (order.items || []).find((entry) => String(entry.id) === String(item.orderItemId || item.order_item_id));
      if (!orderItem) throw new AppError("Cancellation item no longer exists in this order", 409);
      const available = Math.max(
        Number(orderItem.quantity || 0) - Number(orderItem.cancelled_quantity || 0) - Number(reserved.get(String(orderItem.id)) || 0),
        0,
      );
      if (Number(item.quantity || 0) > available) {
        throw new AppError(
          `Only ${available} unit(s) of ${orderItem.product_title || "this item"} remain available for cancellation approval`,
          409,
        );
      }
    }
  }

  async rejectCancellation(cancellationId, payload = {}, actor = {}) {
    const request = await this.cancellationRepository.findById(cancellationId);
    if (!request) throw new AppError("Cancellation not found", 404);
    return withOrderActionLock(this.orderRepository, request.order_id, () => this.rejectCancellationLocked(cancellationId, payload, actor));
  }

  async rejectCancellationLocked(cancellationId, payload = {}, actor = {}) {
    const cancellation = await this.cancellationRepository.findById(cancellationId);
    if (!cancellation) throw new AppError("Cancellation not found", 404);
    if (!this.isAdmin(actor) && !this.isSeller(actor)) {
      throw new AppError("Only the product seller or an admin can reject cancellation requests", 403);
    }
    if (this.isSeller(actor)) {
      const sellerId = String(actor.ownerSellerId || actor.userId);
      const ownsEveryItem = (cancellation.items || []).every((item) =>
        String(item.sellerId || item.seller_id || "") === sellerId,
      );
      if (!ownsEveryItem) {
        throw new AppError("A multi-seller cancellation can be rejected only by an admin", 403);
      }
    }
    if (cancellation.status !== "requested") {
      throw new AppError(`Cancellation cannot be rejected while it is ${cancellation.status}`, 409);
    }
    const rejected = await this.cancellationRepository.claimCancellationRejection(
      cancellationId,
      actor,
      payload.reason,
    );
    if (!rejected) throw new AppError("Cancellation request is already being reviewed", 409);
    return rejected;
  }

  async reconcileRtoSettlements({ limit = 100 } = {}) {
    const rows = await knex("shipments as s")
      .leftJoin("order_cancellations as c", function joinRtoCancellation() {
        this.on("c.order_id", "=", "s.order_id")
          .andOn(knex.raw("c.metadata ->> 'shipmentId' = s.id::text"));
      })
      .where("s.status", "rto")
      .where((builder) =>
        builder.whereNull("c.id").orWhereNot("c.status", "completed"),
      )
      .select(
        "s.id as shipment_id",
        "s.order_id",
        "s.seller_id",
        knex.raw("COALESCE(s.organization_id::text, s.metadata->>'organizationId') as organization_id"),
      )
      .orderBy("s.updated_at", "asc")
      .limit(Math.min(Math.max(Number(limit || 100), 1), 500));

    const processed = [];
    const failed = [];
    for (const row of rows) {
      try {
        const cancellation = await this.cancelOrder(row.order_id, {
          source: "shipment_rto",
          shipmentId: row.shipment_id,
          sellerId: row.seller_id,
          organizationId: row.organization_id || null,
          reasonCode: "shipment_rto",
          reason: "Shipment returned to origin",
          idempotencyKey: `shipment-rto:${row.shipment_id}`,
        }, {
          userId: "rto-reconciliation",
          role: "super-admin",
        });
        processed.push({
          shipmentId: row.shipment_id,
          cancellationId: cancellation?.id || null,
          status: cancellation?.status || null,
        });
      } catch (error) {
        failed.push({ shipmentId: row.shipment_id, error: error.message });
      }
    }
    return { scanned: rows.length, processed, failed };
  }

  getSellerShippingAmount(order = {}, sellerId, organizationId = null) {
    const metadata = this.parseJson(order.metadata, {});
    const entries = Array.isArray(metadata.deliveryCharge?.sellers)
      ? metadata.deliveryCharge.sellers
      : [];
    const match = entries.find((entry) =>
      String(entry.sellerId || "") === String(sellerId || "") &&
      String(entry.organizationId || "default") === String(organizationId || "default"),
    );
    return this.round(match?.chargeAmount || 0);
  }

  getCustomerPlatformFeeAmount(order = {}) {
    const metadata = this.parseJson(order.metadata, {});
    const pricing = metadata.pricingSummary || {};
    // Explicit GST is charged in addition to the fee. Legacy inclusive fees
    // have no separate tax amount and must not have inferred GST added again.
    const fee = order.summary?.customerPlatformFeeAmount ??
      pricing.customerPlatformFeeAmount ?? pricing.customerPlatformFee ?? 0;
    const tax = order.summary?.customerPlatformFeeTaxAmount ??
      pricing.customerPlatformFeeTaxAmount ?? pricing.customerPlatformFeeGST ?? 0;
    return this.round(Number(fee) + Number(tax));
  }

  getSelectedItemPlatformFeeAmount(order = {}, items = []) {
    const pricing = this.parseJson(order.metadata, {}).pricingSummary || {};
    const tax = Number(order.summary?.customerPlatformFeeTaxAmount ??
      pricing.customerPlatformFeeTaxAmount ?? pricing.customerPlatformFeeGST ?? 0);
    const base = Math.max(this.getCustomerPlatformFeeAmount(order) - tax, 0);
    return this.round(selectedItemComponent(order, items, base) + selectedItemComponent(order, items, tax));
  }

  getSelectedItemShippingAmount(order = {}, selectedItems = []) {
    const allocations = allocateItemShipping(order);
    return this.round(selectedItems.reduce((sum, selected) => {
      const index = (order.items || []).findIndex(item => String(item.id) === String(selected.orderItemId));
      return index < 0 ? sum : sum + prorateMoney(allocations[index], selected.quantity, order.items[index].quantity);
    }, 0));
  }

  getCompletedSellerGroupShippingAmount(order = {}, cancellationItems = []) {
    const cancelledByItem = new Map(
      cancellationItems.map((item) => [String(item.orderItemId), Number(item.quantity || 0)]),
    );
    const completedGroups = new Set();
    for (const item of cancellationItems) {
      const orderItem = (order.items || []).find((entry) => String(entry.id) === String(item.orderItemId));
      if (!orderItem) continue;
      const sellerId = String(orderItem.seller_id || item.sellerId || "");
      const organizationId = String(orderItem.organization_id || "default");
      const groupItems = (order.items || []).filter((entry) =>
        String(entry.seller_id || "") === sellerId &&
        String(entry.organization_id || "default") === organizationId,
      );
      const groupCompletes = groupItems.length > 0 && groupItems.every((entry) => {
        const remaining = Number(entry.quantity || 0) - Number(entry.cancelled_quantity || 0);
        return Number(cancelledByItem.get(String(entry.id)) || 0) === remaining;
      });
      if (groupCompletes) completedGroups.add(`${sellerId}:${organizationId}`);
    }
    return this.round([...completedGroups].reduce((sum, key) => {
      const separator = key.lastIndexOf(":");
      return sum + this.getSellerShippingAmount(order, key.slice(0, separator), key.slice(separator + 1));
    }, 0));
  }

  assertRtoShipment(order = {}, payload = {}) {
    const shipment = (order.relations?.shipments || []).find((entry) =>
      String(entry.id || "") === String(payload.shipmentId || ""),
    );
    if (!shipment || String(shipment.status || "") !== "rto") {
      throw new AppError("RTO settlement requires a shipment in RTO status", 409);
    }
    if (
      String(shipment.seller_id || "") !== String(payload.sellerId || "") ||
      String(shipment.organization_id || "default") !== String(payload.organizationId || "default")
    ) {
      throw new AppError("RTO shipment does not match the seller fulfillment group", 409);
    }
  }

  async assertShipmentsCancellable(order, items) {
    const sellerIds = new Set(items.map((item) => String(item.sellerId)));
    const shipments = (order.relations?.shipments || []).filter((shipment) => sellerIds.has(String(shipment.seller_id)) && shipment.direction !== "reverse");
    if (!shipments.length && !CANCELLABLE_ORDER_STATUSES.has(order.status)) {
      throw new AppError("Order cannot be cancelled after shipment handover. Use return or RTO flow.", 409);
    }
    const blocked = shipments.find((shipment) => !CANCELLABLE_SHIPMENT_STATUSES.has(shipment.status));
    if (blocked) throw new AppError("Cancellation is blocked because a shipment was handed to the courier", 409);
  }

  shipmentOrderItems(order = {}, shipment = {}) {
    const metadata = this.parseJson(shipment.metadata, {});
    const shipmentItemIds = new Set(
      (Array.isArray(metadata.orderItemIds) ? metadata.orderItemIds : []).map(String),
    );
    if (shipmentItemIds.size) {
      return (order.items || []).filter((item) => shipmentItemIds.has(String(item.id)));
    }
    return (order.items || []).filter(
      (item) => String(item.seller_id) === String(shipment.seller_id),
    );
  }

  cancellationCompletesShipment(order = {}, shipment = {}, cancellationItems = []) {
    const selected = new Map(
      cancellationItems.map((item) => [String(item.orderItemId), Number(item.quantity || 0)]),
    );
    const shipmentItems = this.shipmentOrderItems(order, shipment);
    return shipmentItems.length > 0 && shipmentItems.every((item) => {
      const activeQuantity = Math.max(
        Number(item.quantity || 0) - Number(item.cancelled_quantity || 0),
        0,
      );
      return activeQuantity <= Number(selected.get(String(item.id)) || 0);
    });
  }

  async cancelShipments(order, cancellation, actor) {
    const sellerIds = new Set((cancellation.items || []).map((item) => String(item.sellerId)));
    const shipments = (order.relations?.shipments || []).filter((shipment) =>
      sellerIds.has(String(shipment.seller_id)) && shipment.direction !== "reverse" && shipment.status !== "cancelled",
    );
    const completedShipments = shipments.filter((shipment) =>
      this.cancellationCompletesShipment(order, shipment, cancellation.items || []),
    );
    for (const shipment of completedShipments) {
      await this.deliveryRepository.addTrackingEvent(shipment.id, {
        status: "cancelled",
        note: cancellation.reason,
        source: "order_cancellation",
        actorId: actor.userId,
        idempotencyKey: `cancellation:${cancellation.id}:shipment:${shipment.id}`,
        rawPayload: { cancellationId: cancellation.id },
      });
    }
    return completedShipments.length ? "cancelled" : "not_required";
  }

  async processCancellation(cancellationId, actor = {}) {
    let cancellation = await this.cancellationRepository.findById(cancellationId);
    if (!cancellation) throw new AppError("Cancellation not found", 404);
    if (cancellation.status === "completed") return cancellation;
    if (cancellation.status === "requested") {
      throw new AppError("Cancellation must be approved by the product seller or an admin before processing", 409);
    }
    const order = await this.orderRepository.findByIdWithItems(cancellation.order_id);
    if (!order) throw new AppError("Order not found", 404);
    const commerceSettings = await commerceSettingsService.getSettings();
    const refundPolicy = commerceSettings.payments?.cancellationRefundMode || "manual_after_approval";
    const requiresManualRefundReview = refundPolicy !== "automatic_after_approval";
    const attempt = { attemptId: uuidv4(), startedAt: new Date().toISOString(), status: "processing" };
    const attempts = [...(cancellation.attempts || []), attempt];
    cancellation = await this.cancellationRepository.update(cancellation.id, {
      status: "processing", attempts, lastError: null,
    });

    try {
      if (cancellation.metadata?.rtoSettlement) {
        if (cancellation.shipment_status !== "completed") {
          cancellation = await this.cancellationRepository.update(cancellation.id, {
            shipmentStatus: "completed",
          });
        }
      } else if (!["cancelled", "not_required", "completed"].includes(cancellation.shipment_status)) {
        const shipmentStatus = await this.cancelShipments(order, cancellation, actor);
        cancellation = await this.cancellationRepository.update(cancellation.id, { shipmentStatus });
      }

      if (cancellation.inventory_status !== "completed") {
        await this.inventoryService.cancelOrderItems(
          order.id,
          cancellation.id,
          cancellation.items,
          actor,
          { reason: cancellation.reason, cancellationNumber: cancellation.cancellation_number },
        );
        cancellation = await this.cancellationRepository.update(cancellation.id, { inventoryStatus: "completed" });
      }

      if (!requiresManualRefundReview && !cancellation.metadata?.walletProcessed) {
        await this.processWallet(cancellation, order, actor);
        cancellation = await this.cancellationRepository.update(cancellation.id, {
          metadata: { walletProcessed: true, walletProcessedAt: new Date().toISOString() },
        });
      }
      const refundResult = requiresManualRefundReview && cancellation.refund_status !== "not_required"
        ? { refundStatus: "manual_review", providerRefundId: cancellation.provider_refund_id }
        : ["completed", "not_required"].includes(cancellation.refund_status)
        ? { refundStatus: cancellation.refund_status, providerRefundId: cancellation.provider_refund_id }
        : await this.processProviderRefund(cancellation, order);
      cancellation = await this.cancellationRepository.update(cancellation.id, {
        refundStatus: refundResult.refundStatus,
        providerRefundId: refundResult.providerRefundId || cancellation.provider_refund_id || null,
      });
      const fullCancellation = cancellation.scope === "full";
      const cancellationReady = ["completed", "not_required"].includes(refundResult.refundStatus);
      if (cancellationReady) {
        cancellation = await this.applyCancellationProjection(cancellation);
      }

      if (fullCancellation && cancellationReady) {
        const paymentStatus = this.resolveOrderPaymentStatus(cancellation, order, refundResult.refundStatus);
        if (order.status !== ORDER_STATUS.CANCELLED || order.payment_status !== paymentStatus) {
          await this.orderRepository.updateStatus(order.id, ORDER_STATUS.CANCELLED, {
          actorId: actor.userId,
          actorRole: actor.role,
          reason: cancellation.reason,
          paymentStatus,
          orderMetadata: { cancellationId: cancellation.id, cancellationNumber: cancellation.cancellation_number },
          metadata: { cancellationId: cancellation.id, scope: cancellation.scope },
          });
        }
      }
      await this.dealService.cancelOrderItemSales(order.id, cancellation.id, cancellation.items, actor);
      await this.syncPaymentState(cancellation, order, refundResult.refundStatus);

      const creditNote = await this.createCreditNoteIfRequired(cancellation, actor);
      const financeResult = ["completed", "not_required"].includes(refundResult.refundStatus)
        ? await this.processSellerFinance(cancellation, actor)
        : null;
      const finalStatus = ["pending", "provider_pending", "manual_review"].includes(refundResult.refundStatus)
        ? refundResult.refundStatus === "manual_review" ? "manual_review" : "refund_pending"
        : "completed";
      attempt.status = finalStatus;
      attempt.completedAt = new Date().toISOString();
      cancellation = await this.cancellationRepository.update(cancellation.id, {
        status: finalStatus,
        refundStatus: refundResult.refundStatus,
        providerRefundId: refundResult.providerRefundId || null,
        financeStatus: financeResult === null && !["completed", "not_required"].includes(refundResult.refundStatus) ? "pending" : "completed",
        creditNoteId: creditNote?.id || null,
        attempts,
        completedAt: finalStatus === "completed" ? new Date() : null,
        metadata: {
          walletProcessed: Boolean(cancellation.metadata?.walletProcessed),
          refundPolicy,
          manualRefundReviewRequired: requiresManualRefundReview,
          sellerFinance: financeResult,
        },
      });
      await this.publishCancellationEvent(cancellation, actor);
      return cancellation;
    } catch (error) {
      attempt.status = "failed";
      attempt.failureReason = error.message;
      attempt.completedAt = new Date().toISOString();
      await this.cancellationRepository.update(cancellation.id, {
        status: "failed", lastError: error.message, attempts,
      });
      throw error;
    }
  }

  async processWallet(cancellation, order, actor) {
    const amount = Number(cancellation.wallet_refund_amount || 0);
    if (amount <= 0) return;
    const paymentCaptured = order.payment_status === PAYMENT_STATUS.CAPTURED;
    if (paymentCaptured) {
      await this.walletService.credit(order.buyer_id, amount, {
        referenceType: "order_cancellation",
        referenceId: cancellation.id,
        metadata: { orderId: order.id, cancellationNumber: cancellation.cancellation_number },
      });
    } else {
      await this.walletService.releasePartial(order.buyer_id, order.id, amount, cancellation.id, {
        cancellationNumber: cancellation.cancellation_number,
        actorId: actor.userId,
      });
    }
  }

  async processProviderRefund(cancellation, order) {
    const amount = Number(cancellation.provider_refund_amount || 0);
    if (amount <= 0) {
      return { refundStatus: Number(cancellation.wallet_refund_amount || 0) > 0 ? "completed" : "not_required" };
    }
    if (cancellation.payment_provider !== PAYMENT_PROVIDER.RAZORPAY) {
      return { refundStatus: "manual_review" };
    }
    const payment = await this.orderRepository.findRefundablePaymentByOrderId(order.id);
    if (!payment?.provider_payment_id) throw new AppError("Refundable provider payment was not found", 409);
    let result;
    if (cancellation.provider_refund_id) {
      result = await this.razorpayProvider.fetchRefund(cancellation.provider_refund_id);
    } else {
      await this.cancellationRepository.update(cancellation.id, { metadata: { providerRefundIdempotent: true } });
      result = await this.razorpayProvider.createRefund({
        providerPaymentId: payment.provider_payment_id,
        amount,
        returnId: `cancellation:${cancellation.id}`,
        idempotencyKey: cancellation.metadata?.refundProviderAttemptKey,
        notes: { orderId: order.id, cancellationId: cancellation.id },
      });
    }
    if (result.status === "failed") {
      await this.cancellationRepository.update(cancellation.id, { providerRefundId: result.refundId, refundStatus: "failed" });
      throw new AppError(result.failureReason || "Provider refund failed and requires retry", 409);
    }
    return {
      providerRefundId: result.refundId,
      refundStatus: ["processed", "completed"].includes(result.status) ? "completed" : "provider_pending",
    };
  }

  resolveOrderPaymentStatus(cancellation, order, refundStatus) {
    if (cancellation.scope !== "full") return order.payment_status;
    const wasCaptured = order.payment_status === PAYMENT_STATUS.CAPTURED;
    if (wasCaptured && refundStatus === "completed") return PAYMENT_STATUS.REFUNDED;
    if (["provider_pending", "pending", "manual_review"].includes(refundStatus)) return order.payment_status;
    return PAYMENT_STATUS.CANCELLED;
  }

  async syncPaymentState(cancellation, order, refundStatus) {
    const paymentStatus = this.resolveOrderPaymentStatus(cancellation, order, refundStatus);
    return this.orderRepository.updatePaymentsForOrderCancellation(order.id, {
      status: cancellation.scope === "full" ? paymentStatus : undefined,
      failedReason: paymentStatus === PAYMENT_STATUS.CANCELLED ? cancellation.reason : undefined,
      metadata: {
        cancellationId: cancellation.id,
        cancellationNumber: cancellation.cancellation_number,
        scope: cancellation.scope,
        refundStatus,
        refundAmount: Number(cancellation.refund_amount || 0),
        providerRefundId: cancellation.provider_refund_id || null,
      },
    });
  }

  async processSellerFinance(cancellation, actor) {
    if (Number(cancellation.refund_amount || 0) <= 0) return null;
    return this.commissionService.recordRefundAdjustment({
      id: cancellation.id,
      orderId: cancellation.order_id,
      scope: cancellation.scope,
      cancellationScope: cancellation.scope,
      sellerSupplyCancellation: Boolean(cancellation.metadata?.sellerSupplyCancellation),
      refundBreakup: {
        shippingRefund: Number(cancellation.metadata?.shippingRefundAmount || 0),
        platformFeeRefund: Number(cancellation.metadata?.platformFeeRefundAmount || 0),
      },
      items: cancellation.items || [],
    }, Number(cancellation.refund_amount || 0), actor);
  }

  async createCreditNoteIfRequired(cancellation, actor) {
    if (Number(cancellation.refund_amount || 0) <= 0) return null;
    const invoice = await this.taxService.taxRepository.findInvoiceByOrderId(cancellation.order_id);
    if (!invoice) return null;
    const itemSubtotal = (cancellation.items || []).reduce((sum, item) => sum + Number(item.itemAmount || 0) - Number(item.discountAmount || 0), 0);
    const taxAmount = (cancellation.items || []).reduce((sum, item) => sum + Number(item.taxAmount || 0), 0);
    return this.taxService.createMarketplaceCreditNotes({
      orderId: cancellation.order_id,
      referenceType: "cancellation",
      referenceId: cancellation.id,
      items: cancellation.items || [],
      taxableAmount: this.round(itemSubtotal),
      taxAmount: this.round(taxAmount),
      totalAmount: Number(cancellation.refund_amount || 0),
      refundCustomerPlatformFee: Number(cancellation.metadata?.platformFeeRefundAmount || 0) > 0,
      reason: cancellation.reason,
      metadata: {
        cancellationNumber: cancellation.cancellation_number,
        cancellationScope: cancellation.scope,
        reverseSellerShipping: Boolean(cancellation.metadata?.reverseSellerShipping),
        shippingRefundAmount: Number(cancellation.metadata?.shippingRefundAmount || 0),
        platformFeeRefundAmount: Number(cancellation.metadata?.platformFeeRefundAmount || 0),
        refundPolicyScenario: cancellation.metadata?.refundPolicyScenario || null,
      },
    }, actor);
  }

  async applyCancellationProjection(cancellation) {
    if (cancellation.metadata?.projectionApplied) return cancellation;
    await this.cancellationRepository.applyOrderProjection(cancellation, cancellation.scope === "full");
    return this.cancellationRepository.update(cancellation.id, {
      metadata: { projectionApplied: true, projectionAppliedAt: new Date().toISOString() },
    });
  }

  async completeManualRefund(cancellationId, payload = {}, actor = {}) {
    if (!this.isAdmin(actor)) throw new AppError("Only admin users can confirm manual refunds", 403);
    const cancellation = await this.cancellationRepository.findById(cancellationId);
    if (!cancellation) throw new AppError("Cancellation not found", 404);
    if (cancellation.refund_status === "completed") {
      throw new AppError("This cancellation has already been refunded", 409, null, "REFUND_ALREADY_COMPLETED");
    }
    if (cancellation.refund_status !== "manual_review") throw new AppError("Cancellation is not awaiting a manual refund", 409);
    if (cancellation.metadata?.refundSubmissionUncertain || ["queued", "submitting"].includes(cancellation.metadata?.refundSubmissionState)) {
      throw new AppError("The provider refund is unresolved. Reconcile it before recording a manual transfer.", 409);
    }
    if (cancellation.provider_refund_id) {
      const existing = await this.razorpayProvider.fetchRefund(cancellation.provider_refund_id);
      if (existing.status !== "failed") throw new AppError("An existing provider refund is pending or completed. Sync it instead of recording another transfer.", 409);
    }
    const order = await this.orderRepository.findByIdWithItems(cancellation.order_id);
    if (!order) throw new AppError("Order not found", 404);
    if (!cancellation.metadata?.walletProcessed && Number(cancellation.wallet_refund_amount || 0) > 0) {
      await this.processWallet(cancellation, order, actor);
    }
    const projectedCancellation = await this.applyCancellationProjection(cancellation);
    const creditNote = await this.createCreditNoteIfRequired(projectedCancellation, actor);
    const financeResult = await this.processSellerFinance(cancellation, actor);
    await this.syncPaymentState(cancellation, order, "completed");
    if (cancellation.scope === "full" && order.payment_status !== PAYMENT_STATUS.REFUNDED) {
      await this.orderRepository.updateStatus(order.id, ORDER_STATUS.CANCELLED, {
        actorId: actor.userId,
        actorRole: actor.role,
        reason: "manual_refund_completed",
        paymentStatus: PAYMENT_STATUS.REFUNDED,
        metadata: { cancellationId, manualRefundReference: payload.referenceId },
      });
    }
    const completed = await this.cancellationRepository.update(cancellationId, {
      status: "completed",
      refundStatus: "completed",
      financeStatus: "completed",
      creditNoteId: creditNote?.id || null,
      completedAt: new Date(),
      metadata: {
        manualRefundReference: payload.referenceId,
        manualRefundProofUrl: payload.proofUrl || null,
        manualRefundConfirmedBy: actor.userId,
        walletProcessed: Number(cancellation.wallet_refund_amount || 0) > 0 || Boolean(projectedCancellation.metadata?.walletProcessed),
        walletProcessedAt: Number(cancellation.wallet_refund_amount || 0) > 0 ? new Date().toISOString() : cancellation.metadata?.walletProcessedAt,
        sellerFinance: financeResult,
      },
    });
    await this.publishCancellationEvent(completed, actor);
    return completed;
  }

  async approveRefund(cancellationId, payload = {}, actor = {}) {
    if (!this.isAdmin(actor)) throw new AppError("Only admin users can approve cancellation refunds", 403);
    let cancellation = await this.cancellationRepository.findById(cancellationId);
    if (!cancellation) throw new AppError("Cancellation not found", 404);
    if (cancellation.refund_status === "completed") {
      throw new AppError("This cancellation has already been refunded", 409, null, "REFUND_ALREADY_COMPLETED");
    }
    if (cancellation.refund_status !== "manual_review") {
      throw new AppError("Cancellation is not awaiting refund approval", 409);
    }
    if (cancellation.metadata?.refundSubmissionUncertain) {
      throw new AppError("Verify the previous refund in Razorpay before taking further action", 409);
    }
    const order = await this.orderRepository.findByIdWithItems(cancellation.order_id);
    if (!order) throw new AppError("Order not found", 404);
    const providerAmount = Number(cancellation.provider_refund_amount || 0);
    if (providerAmount > 0 && cancellation.payment_provider !== PAYMENT_PROVIDER.RAZORPAY) {
      throw new AppError(
        "This payment cannot be refunded through Razorpay. Use manual-refund after transferring the money.",
        409,
      );
    }
    cancellation = await this.cancellationRepository.claimRefundApproval(cancellationId, actor, payload.note);
    if (!cancellation) throw new AppError("Cancellation refund is already being processed", 409);
    return cancellation;
  }

  async processQueuedRefunds({ limit = 25 } = {}) {
    const result = { processed: 0, failed: 0 };
    const interrupted = await this.cancellationRepository.findInterruptedRefunds();
    for (const row of interrupted) {
      await this.cancellationRepository.update(row.id, {
        status: "manual_review", refundStatus: "manual_review",
        lastError: "Refund submission was interrupted. Verify Razorpay before retrying or transferring money.",
        metadata: { refundSubmissionState: "needs_review", refundSubmissionUncertain: true },
      });
    }
    const queued = await this.cancellationRepository.findQueuedRefunds(limit);
    for (const row of queued) {
      const claimed = await this.cancellationRepository.claimQueuedRefund(row.id);
      if (!claimed) continue;
      try {
        await this.processApprovedRefund(claimed);
        result.processed += 1;
      } catch (error) {
        await this.cancellationRepository.update(row.id, {
          status: "manual_review", refundStatus: "manual_review", lastError: error.message,
          metadata: { refundSubmissionState: "needs_review", refundSubmissionUncertain: true },
        });
        result.failed += 1;
      }
    }
    return result;
  }

  async processApprovedRefund(cancellation) {
    const cancellationId = cancellation.id;
    const actor = { userId: cancellation.metadata?.refundApprovedBy, role: "system", isSuperAdmin: true };
    const payload = { note: cancellation.metadata?.refundApprovalNote };
    const order = await this.orderRepository.findByIdWithItems(cancellation.order_id);
    if (!order) throw new AppError("Order not found", 404);

    if (!cancellation.metadata?.walletProcessed && Number(cancellation.wallet_refund_amount || 0) > 0) {
      await this.processWallet(cancellation, order, actor);
    }
    let refundResult;
    try {
      refundResult = await this.processProviderRefund(cancellation, order);
    } catch (error) {
      const requiresManualReview =
        error?.code === "RAZORPAY_REQUEST_REJECTED" ||
        Number(error?.statusCode || error?.status) === 400;
      await this.cancellationRepository.update(cancellationId, {
        status: requiresManualReview ? "manual_review" : "failed",
        refundStatus: requiresManualReview ? "manual_review" : "failed",
        lastError: error.message,
        metadata: {
          refundProviderFailure: error.details || null,
          manualRefundRequired: requiresManualReview,
          refundSubmissionUncertain: !requiresManualReview,
        },
      });
      throw error;
    }
    const refundCompleted = ["completed", "not_required"].includes(refundResult.refundStatus);
    // Persist the provider reference before finance work; reconciliation can
    // finish the refund after a process interruption without resubmitting it.
    if (refundResult.providerRefundId) {
      await this.cancellationRepository.update(cancellationId, {
        providerRefundId: refundResult.providerRefundId,
        refundStatus: refundResult.refundStatus,
        metadata: { refundSubmissionState: "submitted", refundSubmittedAt: new Date().toISOString() },
      });
    }
    if (refundCompleted) cancellation = await this.applyCancellationProjection(cancellation);
    const financeResult = refundCompleted ? await this.processSellerFinance(cancellation, actor) : null;
    cancellation = await this.cancellationRepository.update(cancellationId, {
      status: refundCompleted ? "completed" : "refund_pending",
      refundStatus: refundResult.refundStatus,
      providerRefundId: refundResult.providerRefundId || null,
      financeStatus: refundCompleted ? "completed" : "pending",
      completedAt: refundCompleted ? new Date() : null,
      metadata: {
        refundApprovedBy: actor.userId,
        refundSubmissionState: "submitted",
        refundSubmissionUncertain: false,
        refundSubmittedAt: new Date().toISOString(),
        refundApprovedAt: cancellation.metadata?.refundApprovedAt || new Date().toISOString(),
        refundApprovalNote: payload.note || null,
        walletProcessed: Number(cancellation.wallet_refund_amount || 0) > 0 || Boolean(cancellation.metadata?.walletProcessed),
        walletProcessedAt: Number(cancellation.wallet_refund_amount || 0) > 0
          ? new Date().toISOString()
          : cancellation.metadata?.walletProcessedAt,
        sellerFinance: financeResult,
      },
    });
    await this.syncPaymentState(cancellation, order, refundResult.refundStatus);
    if (refundCompleted && cancellation.scope === "full" && order.payment_status !== PAYMENT_STATUS.REFUNDED) {
      await this.orderRepository.updateStatus(order.id, ORDER_STATUS.CANCELLED, {
        actorId: actor.userId,
        actorRole: actor.role,
        reason: "approved_refund_completed",
        paymentStatus: PAYMENT_STATUS.REFUNDED,
        metadata: { cancellationId },
      });
    }
    await this.publishCancellationEvent(cancellation, actor);
    return cancellation;
  }

  async retry(cancellationId, actor = {}) {
    const cancellation = await this.get(cancellationId, actor);
    if (cancellation.provider_refund_id && cancellation.refund_status === "failed") {
      if (!this.isAdmin(actor)) throw new AppError("Only finance/admin can replace a failed provider refund", 403);
      const previous = await this.razorpayProvider.fetchRefund(cancellation.provider_refund_id);
      if (previous.status !== "failed") return this.handleProviderRefundWebhook({ ...previous.metadata, id: previous.refundId,
        status: previous.status, notes: { ...previous.metadata?.notes, cancellationId } }, `refund.${previous.status}`, actor);
      const claimed = await this.cancellationRepository.claimFailedProviderRefundRetry(cancellationId, cancellation.provider_refund_id, uuidv4(), actor);
      if (!claimed) throw new AppError("The refund changed. Reload its status before retrying", 409);
      return claimed; // Existing refund approval queues the new, confirmed-safe attempt.
    }
    if (["queued", "submitting"].includes(cancellation.metadata?.refundSubmissionState) || cancellation.metadata?.refundSubmissionUncertain) {
      throw new AppError("Refund submission is queued, in progress, or needs provider verification", 409);
    }
    if (!["failed", "refund_pending"].includes(cancellation.status)) {
      throw new AppError("Only failed or pending cancellations can be retried", 409);
    }
    return this.processCancellation(cancellationId, actor);
  }

  async syncRefund(cancellationId, actor = {}) {
    if (!this.isAdmin(actor)) throw new AppError("Only admin users can sync cancellation refunds", 403);
    const cancellation = await this.get(cancellationId, actor);
    if (!cancellation.provider_refund_id) throw new AppError("No provider refund reference is available. Review the original payment in Razorpay.", 409);
    const refund = await this.razorpayProvider.fetchRefund(cancellation.provider_refund_id);
    const status = refund.status === "completed" ? "processed" : refund.status;
    return this.handleProviderRefundWebhook({
      ...(refund.metadata || {}), id: cancellation.provider_refund_id, status,
      notes: { cancellationId }, error_description: refund.failureReason || null,
    }, `refund.${status}`, actor);
  }

  async reconcileProviderRefunds({ limit = 100 } = {}) {
    const rows = await this.cancellationRepository.findProviderRefundsForReconciliation({ limit });
    const result = { scanned: rows.length, completed: 0, pending: 0, failed: 0, errors: [] };
    const actor = { userId: "system", role: "system", isSuperAdmin: true };

    for (const cancellation of rows) {
      try {
        if (!cancellation.provider_refund_id && cancellation.metadata?.providerRefundIdempotent && cancellation.metadata?.refundSubmissionUncertain) {
          const resumed = await this.processApprovedRefund(cancellation);
          if (resumed.refund_status === "completed") result.completed += 1;
          else result.pending += 1;
          continue;
        }
        const providerRefund = await this.razorpayProvider.fetchRefund(cancellation.provider_refund_id);
        const entity = {
          ...(providerRefund.metadata || {}),
          id: providerRefund.refundId || cancellation.provider_refund_id,
          status: providerRefund.status,
          error_description: providerRefund.failureReason || null,
        };
        if (providerRefund.status === "failed") {
          await this.handleProviderRefundWebhook(entity, "refund.failed", actor);
          result.failed += 1;
        } else if (["processed", "completed"].includes(providerRefund.status)) {
          await this.handleProviderRefundWebhook(entity, "refund.processed", actor);
          result.completed += 1;
        } else {
          await this.handleProviderRefundWebhook(entity, "refund.pending", actor);
          result.pending += 1;
        }
      } catch (error) {
        result.errors.push({ cancellationId: cancellation.id, message: String(error.message || error) });
      }
    }
    return result;
  }

  async handleProviderRefundWebhook(entity = {}, eventType, actor = {}) {
    const cancellationId = entity.notes?.cancellationId ||
      (String(entity.notes?.returnId || "").startsWith("cancellation:")
        ? String(entity.notes.returnId).slice("cancellation:".length)
        : null);
    let cancellation = cancellationId
      ? await this.cancellationRepository.findById(cancellationId)
      : await this.cancellationRepository.findByProviderRefundId(entity.id);
    if (!cancellation) return { ignored: true };
    if ((cancellation.metadata?.previousProviderRefundIds || []).includes(entity.id)) return { ignored: true };
    if (cancellation.status === "completed" && cancellation.refund_status === "completed") return cancellation;

    if (eventType === "refund.failed" || entity.status === "failed") {
      return this.cancellationRepository.update(cancellation.id, {
        status: "failed",
        refundStatus: "failed",
        providerRefundId: entity.id,
        lastError: entity.error_description || entity.error_reason || "Provider refund failed",
        metadata: { providerRefundWebhook: entity },
      });
    }

    cancellation = await this.cancellationRepository.update(cancellation.id, {
      refundStatus: eventType === "refund.processed" || entity.status === "processed" ? "completed" : "provider_pending",
      ...(cancellation.status !== "processing" && eventType !== "refund.processed" && entity.status !== "processed" ? { status: "refund_pending" } : {}),
      providerRefundId: entity.id,
      metadata: { providerRefundWebhook: entity },
    });
    if (cancellation.refund_status !== "completed" || cancellation.status === "processing") return cancellation;

    const order = await this.orderRepository.findByIdWithItems(cancellation.order_id);
    if (!order) throw new AppError("Order not found", 404);
    cancellation = await this.applyCancellationProjection(cancellation);
    const creditNote = await this.createCreditNoteIfRequired(cancellation, actor);
    const financeResult = await this.processSellerFinance(cancellation, actor);
    await this.syncPaymentState(cancellation, order, "completed");
    if (cancellation.scope === "full" && order.payment_status !== PAYMENT_STATUS.REFUNDED) {
      await this.orderRepository.updateStatus(order.id, ORDER_STATUS.CANCELLED, {
        actorId: actor.userId,
        actorRole: actor.role,
        reason: "provider_refund_completed",
        paymentStatus: PAYMENT_STATUS.REFUNDED,
        metadata: { cancellationId: cancellation.id, providerRefundId: entity.id },
      });
    }
    const completed = await this.cancellationRepository.update(cancellation.id, {
      status: "completed",
      refundStatus: "completed",
      financeStatus: "completed",
      creditNoteId: creditNote?.id || cancellation.credit_note_id || null,
      completedAt: new Date(),
      metadata: { sellerFinance: financeResult },
    });
    await this.publishCancellationEvent(completed, actor);
    return completed;
  }

  async get(cancellationId, actor = {}) {
    const cancellation = await this.cancellationRepository.findById(cancellationId);
    if (!cancellation) throw new AppError("Cancellation not found", 404);
    if (!this.isAdmin(actor) && String(cancellation.buyer_id) !== String(actor.userId)) {
      const order = await this.orderRepository.findByIdWithItems(cancellation.order_id);
      await this.assertCanCancel(order, cancellation.items || [], actor);
    }
    if (this.isSeller(actor)) {
      return this.scopeForSeller(cancellation, actor.ownerSellerId || actor.userId);
    }
    return cancellation;
  }

  scopeForSeller(cancellation = {}, sellerId) {
    const sellerKey = String(sellerId || "");
    const items = (cancellation.items || []).filter((item) => String(item.sellerId || item.seller_id || "") === sellerKey);
    const sellerCancelledValue = this.round(items.reduce(
      (sum, item) => sum + Math.max(
        0,
        Number(item.itemAmount || item.item_amount || 0) - Number(item.discountAmount || item.discount_amount || 0),
      ),
      0,
    ));
    const metadata = cancellation.metadata || {};
    const sellerFinance = metadata.sellerFinance || {};
    const adjustments = Array.isArray(sellerFinance.adjustments)
      ? sellerFinance.adjustments.filter((adjustment) => String(adjustment.sellerId || adjustment.seller_id || "") === sellerKey)
      : [];
    const sellerCanReview = (cancellation.items || []).every((item) =>
      String(item.sellerId || item.seller_id || "") === sellerKey,
    );

    return {
      ...cancellation,
      items,
      // Seller APIs expose only this seller's commercial value. Complete order
      // and other-seller refund amounts remain admin/customer data.
      refund_amount: sellerCancelledValue,
      wallet_refund_amount: 0,
      provider_refund_amount: 0,
      provider_refund_id: null,
      payment_id: null,
      seller_scoped: true,
      seller_id: sellerKey,
      seller_cancelled_value: sellerCancelledValue,
      seller_can_review: sellerCanReview,
      metadata: {
        fullCancellation: Boolean(metadata.fullCancellation),
        approvedAt: metadata.approvedAt || null,
        approvalNote: metadata.approvalNote || null,
        rejectedAt: metadata.rejectedAt || null,
        rejectionReason: metadata.rejectionReason || null,
        refundDestination: metadata.refundDestination || null,
        sellerFinance: { ...sellerFinance, adjustments },
      },
    };
  }

  async list(query = {}, actor = {}) {
    if (!this.isAdmin(actor)) {
      if (this.isSeller(actor)) query.sellerId = actor.ownerSellerId || actor.userId;
      else query.buyerId = actor.userId;
    }
    const result = await this.cancellationRepository.list(query);
    if (this.isSeller(actor)) {
      const sellerId = actor.ownerSellerId || actor.userId;
      return { ...result, items: result.items.map((item) => this.scopeForSeller(item, sellerId)) };
    }
    return result;
  }

  async publishCancellationEvent(cancellation, actor) {
    const rawItems = this.parseJson(cancellation.items, []);
    const items = (Array.isArray(rawItems) ? rawItems : []).map(item => ({
      sellerId: item.sellerId || item.seller_id,
      orderItemId: item.orderItemId || item.order_item_id,
      productId: item.productId || item.product_id,
      productName: item.productTitle || item.product_title,
      variantSku: item.variantSku || item.variant_sku,
      quantity: item.quantity,
      lineTotal: item.itemAmount ?? item.item_amount ?? item.lineTotal ?? item.line_total,
    }));
    const sellerIds = [...new Set(items.map(item => String(item.sellerId || "")).filter(id => id && id !== "platform"))];
    await eventPublisher.publish(makeEvent(
      DOMAIN_EVENTS.ORDER_CANCELLED_V1,
      {
        cancellationId: cancellation.id,
        cancellationNumber: cancellation.cancellation_number,
        orderId: cancellation.order_id,
        buyerId: cancellation.buyer_id,
        sellerIds,
        items,
        scope: cancellation.scope,
        status: cancellation.status,
        refundStatus: cancellation.refund_status,
        refundAmount: Number(cancellation.refund_amount || 0),
        updatedBy: actor.userId || null,
      },
      { source: "cancellation-module", aggregateId: cancellation.order_id },
    ));
  }
}

module.exports = { CancellationService };
