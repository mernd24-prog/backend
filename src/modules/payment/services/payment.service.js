const crypto = require("crypto");
const { PaymentRepository } = require("../repositories/payment.repository");
const { makeEvent } = require("../../../contracts/events/event");
const { DOMAIN_EVENTS } = require("../../../contracts/events/domain-events");
const { ORDER_STATUS, PAYMENT_PROVIDER, PAYMENT_STATUS } = require("../../../shared/domain/commerce-constants");
const { paymentProviderRegistry } = require("../../../infrastructure/payments/provider-registry");
const { AppError } = require("../../../shared/errors/app-error");
const { mapPaymentResponse } = require("../dtos/payment-response");
const { OrderRepository } = require("../../order/repositories/order.repository");
const { OrderService } = require("../../order/services/order.service");
const { env } = require("../../../config/env");
const { ReturnService } = require("../../returns/services/return.service");
const { CancellationService } = require("../../cancellation/services/cancellation.service");
const { commerceSettingsService } = require("../../admin/services/commerce-settings.service");
const { sellerChargeSettingsService } = require("../../seller/services/seller-charge-settings.service");
const { UserModel } = require("../../user/models/user.model");
const { settlementLifecycleService } = require("../../seller/services/settlement-lifecycle.service");
const { logger } = require("../../../shared/logger/logger");

const PROVIDER_RECEIPT_MAX_LENGTH = 40;

const buildProviderReceipt = (orderId) => {
  const timestamp = Date.now().toString(36);
  const nonce = crypto.randomBytes(4).toString("hex");
  const cleanOrderId = String(orderId || "").replace(/[^a-zA-Z0-9]/g, "");
  const prefix = `ord_${timestamp}_`;
  const suffixBudget = Math.max(
    PROVIDER_RECEIPT_MAX_LENGTH - prefix.length - nonce.length - 1,
    0,
  );
  const orderSuffix = cleanOrderId.slice(-Math.min(12, suffixBudget));
  const receipt = orderSuffix
    ? `${prefix}${orderSuffix}_${nonce}`
    : `${prefix}${nonce}`;

  return receipt.slice(0, PROVIDER_RECEIPT_MAX_LENGTH);
};

const buildRazorpayCheckout = (payment = {}) => {
  const providerOrderId = payment.providerOrderId || payment.provider_order_id;
  if (!providerOrderId) return null;

  return {
    keyId: env.razorpay.configured ? env.razorpay.keyId : "rzp_mock_key",
    amount: Math.round(Number(payment.amount || 0) * 100),
    currency: payment.currency || "INR",
    orderId: providerOrderId,
  };
};

class PaymentService {
  constructor({
    paymentRepository = new PaymentRepository(),
    orderRepository = new OrderRepository(),
    orderService = new OrderService({ orderRepository }),
    returnService = ReturnService,
    cancellationService = new CancellationService(),
  } = {}) {
    this.paymentRepository = paymentRepository;
    this.orderRepository = orderRepository;
    this.orderService = orderService;
    this.returnService = returnService;
    this.cancellationService = cancellationService;
  }

  normalizeJson(value, fallback = {}) {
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

  async enrichAdminPayments(payments = []) {
    if (!payments.length) return payments;
    const buyerIds = Array.from(new Set(
      payments.map((payment) => String(payment.buyer_id || payment.buyerId || "")).filter((id) =>
        UserModel.base.Types.ObjectId.isValid(id)),
    ));
    const orderIds = Array.from(new Set(
      payments.map((payment) => String(payment.order_id || payment.orderId || "")).filter(Boolean),
    ));
    const [buyers, orders] = await Promise.all([
      buyerIds.length
        ? UserModel.find({ _id: { $in: buyerIds } }).select("email phone profile").lean().catch(() => [])
        : [],
      this.orderRepository.findOrderNumbersByIds(orderIds).catch(() => []),
    ]);
    const buyersById = new Map(buyers.map((buyer) => {
      const fullName = [buyer.profile?.firstName, buyer.profile?.lastName].filter(Boolean).join(" ").trim();
      return [String(buyer._id), {
        id: String(buyer._id),
        displayName: fullName || buyer.email || "Customer",
        email: buyer.email || null,
        phone: buyer.phone || null,
      }];
    }));
    const orderNumbers = new Map(orders.filter(Boolean).map((order) => [String(order.id), order.order_number]));
    return payments.map((payment) => ({
      ...payment,
      buyer: buyersById.get(String(payment.buyer_id || payment.buyerId || "")) || null,
      buyerName: buyersById.get(String(payment.buyer_id || payment.buyerId || ""))?.displayName || null,
      orderNumber: orderNumbers.get(String(payment.order_id || payment.orderId || "")) || null,
    }));
  }

  async processWebhookEvent(event, handler) {
    const claimed = await this.paymentRepository.claimWebhookEvent(event);
    if (!claimed) return { acknowledged: true, duplicate: true };

    try {
      await handler();
      await this.paymentRepository.completeWebhookEvent(
        event.provider,
        event.providerEventId,
        "processed",
        null,
        claimed.processing_token,
      );
      return null;
    } catch (error) {
      await this.paymentRepository.completeWebhookEvent(
        event.provider,
        event.providerEventId,
        "failed",
        error?.message || "webhook_processing_failed",
        claimed.processing_token,
      );
      throw error;
    }
  }

  async recoverWebhookEvents() {
    const rows = await this.paymentRepository.recoverableWebhookEvents();
    const results = [];
    for (const row of rows) {
      try {
        const body = Buffer.from(JSON.stringify(row.payload));
        const secret = row.provider === "razorpayx" ? env.razorpayX.webhookSecret : env.razorpay.webhookSecret;
        if (!secret) continue;
        // These payloads were persisted only after authenticating the original webhook.
        const signature = crypto.createHmac("sha256", secret).update(body).digest("hex");
        await this.handleWebhook(signature, body);
        results.push({ id: row.id, recovered: true });
      } catch (error) { results.push({ id: row.id, error: error.message }); }
    }
    return results;
  }

  async reconcilePendingGatewayOrders() {
    const rows = await this.paymentRepository.pendingGatewayOrders();
    const results = [];
    for (const row of rows) {
      try {
        const result = await this.reconcileOrderPayments(row.order_id, { userId: row.buyer_id, role: "system" });
        results.push({ orderId: row.order_id, status: result.status, reviewRequired: result.reviewRequired });
      } catch (error) { results.push({ orderId: row.order_id, error: error.message }); }
      finally { await this.paymentRepository.touchPayment(row.id); }
    }
    return results;
  }

  async getPaymentOptions(query = {}) {
    const commerceSettings = await commerceSettingsService.getSettings();
    const cod = {
      method: PAYMENT_PROVIDER.COD,
      enabled: commerceSettings.cod.enabled !== false,
      chargeAmount: Number(commerceSettings.cod.feeAmount || 0),
      minOrderAmount: commerceSettings.cod.minOrderAmount,
      maxOrderAmount: commerceSettings.cod.maxOrderAmount,
      currency: "INR",
    };
    const orderAmount = Number(query.orderAmount || 0);
    const shippingAddress = {
      postalCode: query.postalCode || query.pincode || query.zip || "",
      country: query.country || "",
    };
    const codAllowedByZone = commerceSettingsService.isCodAllowedForAddress(
      commerceSettings,
      shippingAddress,
    );
    const sellerIds = Array.isArray(query.sellerIds)
      ? query.sellerIds
      : String(query.sellerIds || "").split(",");
    let sellerOrderAmounts = query.sellerOrderAmounts || {};
    if (typeof sellerOrderAmounts === "string") {
      try {
        sellerOrderAmounts = JSON.parse(sellerOrderAmounts);
      } catch {
        sellerOrderAmounts = {};
      }
    }
    const normalizedSellerIds = sellerIds
      .map((id) => String(id || "").trim())
      .filter(Boolean);
    const sellerCod = normalizedSellerIds.length
      ? await sellerChargeSettingsService.evaluateCodForItems(
          normalizedSellerIds.map((sellerId) => ({
            sellerId,
            discountedLineTotal: Number(sellerOrderAmounts[sellerId] || orderAmount / normalizedSellerIds.length || 0),
            quantity: 1,
          })),
          shippingAddress,
        )
      : { allowed: true, sellerChargeAmount: 0, sellers: [] };
    const productCodDisabled = query.productCodDisabled === "true" || query.productCodDisabled === true;
    const codAvailable = cod.enabled &&
      codAllowedByZone &&
      sellerCod.allowed &&
      !productCodDisabled &&
      (cod.minOrderAmount === null || orderAmount >= cod.minOrderAmount) &&
      (cod.maxOrderAmount === null || orderAmount <= cod.maxOrderAmount);
    const codDisabledReason = productCodDisabled
      ? "COD is not available for one or more products in this cart"
      : !codAllowedByZone
        ? "COD is not available for this delivery pincode"
        : !sellerCod.allowed
          ? "COD is not available for one or more sellers in this cart"
          : null;

    return {
      settings: {
        wallet: commerceSettings.wallet,
        checkout: commerceSettings.checkout,
        cod: commerceSettings.cod,
      },
      providers: [
        {
          provider: PAYMENT_PROVIDER.RAZORPAY,
          label: env.razorpay.mock ? "Online Payment (Test)" : "Online Payment",
          enabled: env.razorpay.enabled,
          chargeAmount: 0,
          payableNow: true,
          mode: env.razorpay.mode,
          ...(env.razorpay.enabled
            ? {}
            : {
                disabledReason: env.razorpay.liveRequested
                  ? "Razorpay live credentials are missing"
                  : "Razorpay is disabled by environment configuration",
              }),
        },
        {
          provider: PAYMENT_PROVIDER.COD,
          label: "Cash on Delivery",
          enabled: codAvailable,
          chargeAmount: Number((cod.chargeAmount + Number(sellerCod.sellerChargeAmount || 0)).toFixed(2)),
          payableNow: false,
          config: {
            ...cod,
            payoutRequiresCapture: commerceSettings.cod.payoutRequiresCapture,
            sellerChargeAmount: Number(sellerCod.sellerChargeAmount || 0),
            sellerRules: sellerCod.sellers,
          },
          ...(codDisabledReason ? { disabledReason: codDisabledReason } : {}),
        },
        {
          provider: PAYMENT_PROVIDER.MANUAL_UPI,
          label: "Manual UPI",
          enabled: false,
          chargeAmount: 0,
          payableNow: false,
          disabledReason: "Manual UPI is unavailable until payment instructions and proof verification are configured",
        },
        {
          provider: PAYMENT_PROVIDER.MANUAL_BANK_TRANSFER,
          label: "Bank Transfer",
          enabled: false,
          chargeAmount: 0,
          payableNow: false,
          disabledReason: "Bank transfer is unavailable until beneficiary details and proof verification are configured",
        },
      ],
    };
  }

  async initiatePayment(payload, actor) {
    const operation = () => this.initiatePaymentLocked(payload, actor);
    return typeof this.paymentRepository.withOrderPaymentLock === "function"
      ? this.paymentRepository.withOrderPaymentLock(payload.orderId, operation)
      : operation();
  }

  assertRealCheckoutPayment(payment) {
    if (payment.provider !== PAYMENT_PROVIDER.RAZORPAY) return;
    const metadata = this.normalizeJson(payment.metadata, {});
    if (metadata.mock || metadata.mode === "mock" ||
        String(payment.providerOrderId || payment.provider_order_id || "").startsWith("rzp_mock") ||
        String(payment.verificationMethod || payment.verification_method || "").startsWith("mock")) {
      throw new AppError("This order has a simulated payment record. Contact support to review it before paying again.", 409);
    }
  }

  async reconcileCapturedCheckout(payment, actor) {
    if (payment.provider !== PAYMENT_PROVIDER.RAZORPAY || payment.status !== PAYMENT_STATUS.CAPTURED) return;
    // A saved payment can outlive a failed order confirmation. Verify it with
    // Razorpay before retrying the existing order's capture side effects.
    const provider = paymentProviderRegistry.get(PAYMENT_PROVIDER.RAZORPAY);
    const gatewayPayment = await provider.fetchPayment({
      razorpayOrderId: payment.providerOrderId || payment.provider_order_id,
      razorpayPaymentId: payment.providerPaymentId || payment.provider_payment_id,
      amount: payment.amount,
      currency: payment.currency,
    });
    if (gatewayPayment.status !== PAYMENT_STATUS.CAPTURED) {
      throw new AppError("Razorpay has not confirmed capture. Please check this order before paying again.", 409);
    }
    await this.orderService.markPaymentCaptured(payment.orderId || payment.order_id, {
      userId: actor.userId,
      role: actor.role,
      metadata: {
        paymentId: payment.id,
        provider: payment.provider,
        providerPaymentId: gatewayPayment.id,
        providerOrderId: gatewayPayment.order_id,
        verificationMethod: "gateway_reconciliation",
      },
    });
  }

  async initiatePaymentLocked(payload, actor) {
    if (payload.provider === PAYMENT_PROVIDER.RAZORPAY && env.razorpay.mock) {
      throw new AppError("Razorpay checkout requires gateway credentials. Simulated payments are disabled for customer checkout.", 503);
    }
    if (payload.provider === PAYMENT_PROVIDER.RAZORPAY) {
      const reconciled = await this.reconcileOrderPaymentsLocked(payload.orderId, actor);
      if (reconciled.reviewRequired) throw new AppError("This order has a payment awaiting finance review. Do not pay again; contact support.", 409);
      if (["captured", "authorized", "partially_refunded", "refunded"].includes(reconciled.status)) return reconciled;
    }
    const existingByKey = await this.paymentRepository.findByIdempotencyKey(payload.idempotencyKey);
    if (existingByKey) {
      if (String(existingByKey.orderId || existingByKey.order_id || "") !== String(payload.orderId || "") ||
          String(existingByKey.buyerId || existingByKey.buyer_id || "") !== String(actor.userId || "")) {
        throw new AppError("Payment request does not belong to this order", 409);
      }
      this.assertRealCheckoutPayment(existingByKey);
      await this.reconcileCapturedCheckout(existingByKey, actor);
      const response = mapPaymentResponse(existingByKey);
      if (response.provider === PAYMENT_PROVIDER.RAZORPAY && response.status === PAYMENT_STATUS.INITIATED)
        response.checkout = buildRazorpayCheckout(response);
      return response;
    }

    const order = await this.orderRepository.findByIdAndBuyer(payload.orderId, actor.userId);
    if (!order) {
      throw new AppError("Order not found", 404);
    }

    const existingPayment = await this.paymentRepository.findByOrderId(payload.orderId, actor.userId);
    if (
      existingPayment &&
      existingPayment.status !== PAYMENT_STATUS.FAILED &&
      existingPayment.provider === payload.provider
    ) {
      this.assertRealCheckoutPayment(existingPayment);
      await this.reconcileCapturedCheckout(existingPayment, actor);
      const response = mapPaymentResponse(existingPayment);
      if (
        response.provider === PAYMENT_PROVIDER.RAZORPAY &&
        response.status === PAYMENT_STATUS.INITIATED
      ) {
        response.checkout = buildRazorpayCheckout(response);
      }
      return response;
    }

    const payableAmount = Number(order.payable_amount ?? order.total_amount);
    if (payload.provider === PAYMENT_PROVIDER.WALLET_ONLY) {
      if (payableAmount > 0) {
        throw new AppError("Wallet-only payment is allowed only when payable amount is zero", 400);
      }
      await this.orderService.markPaymentCaptured(payload.orderId, {
        userId: actor.userId,
        role: actor.role,
        metadata: { provider: PAYMENT_PROVIDER.WALLET_ONLY },
      });
      return mapPaymentResponse({
        id: payload.orderId,
        orderId: payload.orderId,
        buyerId: actor.userId,
        provider: PAYMENT_PROVIDER.WALLET_ONLY,
        status: PAYMENT_STATUS.CAPTURED,
        amount: 0,
        currency: order.currency || "INR",
        transactionReference: `wallet_${payload.orderId}`,
        metadata: {},
      });
    }

    if (payableAmount <= 0) {
      throw new AppError("This order does not require external payment", 400);
    }

    const provider = paymentProviderRegistry.get(payload.provider);
    if (payload.provider === PAYMENT_PROVIDER.COD) {
      const metadata = this.normalizeJson(order.metadata, {});
      const orderPaymentProvider = order.payment_provider || metadata.paymentProvider;
      if (orderPaymentProvider !== PAYMENT_PROVIDER.COD) {
        throw new AppError("Create this order with Cash on Delivery selected before initiating COD payment", 400);
      }
      const commerceSettings = await commerceSettingsService.getSettings();
      const codConfig = {
        enabled: commerceSettings.cod.enabled !== false,
        minOrderAmount: commerceSettings.cod.minOrderAmount,
        maxOrderAmount: commerceSettings.cod.maxOrderAmount,
      };
      if (!codConfig.enabled) {
        throw new AppError("Cash on Delivery is currently disabled", 400);
      }
      const shippingAddress = this.normalizeJson(order.shipping_address, {});
      if (!commerceSettingsService.isCodAllowedForAddress(commerceSettings, shippingAddress)) {
        throw new AppError("Cash on Delivery is not available for this delivery pincode", 400);
      }
      const hydratedOrder = await this.orderRepository.findByIdWithItems(payload.orderId);
      const sellerCod = await sellerChargeSettingsService.evaluateCodForItems(
        (hydratedOrder?.items || []).map((item) => ({
          sellerId: item.seller_id || item.sellerId,
          discountedLineTotal: Number(item.line_total || 0) - Number(item.discount_amount || 0),
          quantity: Number(item.quantity || 0),
        })),
        shippingAddress,
      );
      if (!sellerCod.allowed) {
        throw new AppError("Cash on Delivery is no longer available for one or more sellers in this order", 400);
      }
      const productCodBlocker = (hydratedOrder?.items || []).find((item) => {
        const snapshot = (typeof item.product_snapshot === "object" && item.product_snapshot)
          ? item.product_snapshot
          : {};
        const shipping = (typeof snapshot.shipping === "object" && snapshot.shipping)
          ? snapshot.shipping
          : {};
        return shipping.codAvailable === false;
      });
      if (productCodBlocker) {
        throw new AppError("Cash on Delivery is not available for one or more products in this order", 400);
      }
      const payment = await this.createOfflinePayment({
        ...payload,
        buyerId: actor.userId,
        order,
        payableAmount,
        status: PAYMENT_STATUS.AUTHORIZED,
        metadata: {
          cod: true,
          collectAmount: payableAmount,
          codChargeAmount: Number(order.cod_charge_amount || metadata.codCharge?.chargeAmount || 0),
          notes: payload.notes || {},
        },
      });
      await this.orderService.markPaymentAuthorized(payload.orderId, {
        userId: actor.userId,
        role: actor.role,
        reason: "cod_authorized",
        metadata: { provider: PAYMENT_PROVIDER.COD, paymentId: payment.id, collectLater: true },
      });
      return mapPaymentResponse(payment);
    }

    if ([PAYMENT_PROVIDER.MANUAL_BANK_TRANSFER, PAYMENT_PROVIDER.MANUAL_UPI].includes(payload.provider)) {
      throw new AppError(
        "Manual UPI and bank transfer are unavailable until beneficiary instructions and payment-proof verification are configured",
        409,
      );
    }

    if (order.status === ORDER_STATUS.PAYMENT_FAILED) {
      await this.orderService.reopenPayment(payload.orderId, {
        userId: actor.userId,
        role: actor.role,
        source: "payment-module",
      });
    }
    const providerOrder = await provider.createOrder({
      amount: payableAmount,
      currency: payload.currency || order.currency,
      receipt: buildProviderReceipt(payload.orderId),
      notes: {
        orderId: payload.orderId,
        buyerId: actor.userId,
        ...payload.notes,
      },
    });

    const paymentEvent = makeEvent(
      DOMAIN_EVENTS.PAYMENT_INITIATED_V1,
      {
        buyerId: actor.userId,
        orderId: payload.orderId,
        provider: payload.provider,
        amount: payableAmount,
        currency: payload.currency || order.currency || "INR",
        providerOrderId: providerOrder.providerOrderId,
      },
      {
        source: "payment-module",
      },
    );

    const payment = await this.paymentRepository.createPayment(
      {
        ...payload,
        buyerId: actor.userId,
        status: PAYMENT_STATUS.INITIATED,
        amount: payableAmount,
        currency: payload.currency || order.currency || "INR",
        providerOrderId: providerOrder.providerOrderId,
        metadata: providerOrder.metadata,
        idempotencyKey: payload.idempotencyKey || null,
      },
      paymentEvent,
    );


    return mapPaymentResponse({
      ...payment,
      checkout: providerOrder.checkout,
    });
  }

  async createOfflinePayment(payload) {
    const paymentEvent = makeEvent(
      DOMAIN_EVENTS.PAYMENT_INITIATED_V1,
      {
        buyerId: payload.buyerId,
        orderId: payload.orderId,
        provider: payload.provider,
        amount: payload.payableAmount,
        currency: payload.currency || payload.order.currency || "INR",
      },
      { source: "payment-module" },
    );

    return this.paymentRepository.createPayment(
      {
        orderId: payload.orderId,
        buyerId: payload.buyerId,
        provider: payload.provider,
        status: payload.status,
        amount: payload.payableAmount,
        currency: payload.currency || payload.order.currency || "INR",
        transactionReference: payload.referenceId || payload.transactionReference,
        providerOrderId: payload.referenceId || null,
        providerPaymentId: payload.referenceId || null,
        verificationMethod: payload.provider === PAYMENT_PROVIDER.COD ? "cod_authorized" : "manual_pending",
        metadata: payload.metadata || {},
        idempotencyKey: payload.idempotencyKey || null,
      },
      paymentEvent,
    );
  }

  async reconcileOrderPayments(orderId, actor) {
    return this.paymentRepository.withOrderPaymentLock(orderId, () => this.reconcileOrderPaymentsLocked(orderId, actor));
  }

  async refundCaptureReview(paymentId, providerPaymentId, actor) {
    if (!["admin", "sub-admin", "super-admin"].includes(actor.role)) throw new AppError("Only platform finance/admin can refund capture exceptions", 403);
    const payment = await this.paymentRepository.findById(paymentId);
    if (!payment) throw new AppError("Payment not found", 404);
    return this.paymentRepository.withOrderPaymentLock(payment.order_id, async () => {
      const current = await this.paymentRepository.findById(paymentId);
      const metadata = this.normalizeJson(current.metadata);
      const reviews = metadata.captureReviews || {};
      const review = reviews[providerPaymentId];
      if (!review || !["duplicate_capture", "late_capture"].includes(review.type)) throw new AppError("No refundable capture exception exists", 409);
      if (review.status === "resolved") return current;
      const provider = paymentProviderRegistry.get("razorpay");
      const entities = await provider.fetchOrderPayments({ razorpayOrderId: current.provider_order_id, amount: current.amount, currency: current.currency });
      const entity = entities.find((item) => item.id === providerPaymentId);
      if (!entity || !["captured", "refunded"].includes(entity.status)) throw new AppError("Provider capture must be confirmed before refund", 409);
      let refund;
      if (review.providerRefundId) {
        refund = await provider.fetchRefund(review.providerRefundId);
        if (refund.status === "failed") {
          review.previousRefundIds = [...(review.previousRefundIds || []), review.providerRefundId];
          review.refundAttemptKey = review.providerRefundId;
          review.providerRefundId = null;
          refund = null;
        }
      }
      if (!refund && Number(entity.amount_refunded || 0) === Number(entity.amount)) refund = { status: "processed", refundId: null };
      if (!refund) {
        if (Number(entity.amount_refunded || 0) > 0) throw new AppError("This exception was partially refunded outside this workflow. Reconcile its remaining balance before proceeding.", 409);
        review.refundSubmissionStarted = true;
        review.reviewedBy = actor.userId || actor.sub;
        await this.paymentRepository.updatePaymentStatus(current.id, { status: current.status, metadata: { captureReviews: reviews } });
        refund = await provider.createRefund({ providerPaymentId, amount: Number(entity.amount) / 100,
          returnId: `capture-review:${providerPaymentId}`, idempotencyKey: review.refundAttemptKey,
          notes: { orderId: current.order_id, financePaymentId: current.id } });
      }
      review.providerRefundId = refund.refundId;
      review.status = ["processed", "completed"].includes(refund.status) ? "resolved" : "refund_pending";
      review.updatedAt = new Date().toISOString();
      const open = Object.values(reviews).find((item) => item.status !== "resolved");
      return this.paymentRepository.updatePaymentStatus(current.id, { status: current.status, metadata: {
        captureReviews: reviews, captureReview: open || review,
      } });
    });
  }

  async applyCapturedPayment(payment, entity, actor) {
    const order = await this.orderRepository.findById(payment.order_id);
    if (!order) throw new AppError("Order not found", 404);
    const payments = await this.paymentRepository.listOrderPayments(payment.order_id, payment.buyer_id);
    const canonical = payments.find((item) => ["captured", "partially_refunded", "refunded"].includes(item.status) && item.provider_payment_id);
    const duplicate = canonical && canonical.provider_payment_id !== entity.id;
    const closed = ["cancelled", "canceled", "expired"].includes(String(order.status || "").toLowerCase());
    if (!closed && !duplicate && canonical?.id === payment.id && order.payment_status === "captured") return canonical;
    if (duplicate || closed) {
      const current = await this.paymentRepository.findById(payment.id);
      const previous = this.normalizeJson(current.metadata).captureReviews?.[entity.id];
      if (previous) return this.paymentRepository.findById(canonical?.id || payment.id);
      const exception = { type: duplicate ? "duplicate_capture" : "late_capture", providerPaymentId: entity.id,
        amount: Number(entity.amount) / 100, currency: entity.currency, status: "review_required", recordedAt: new Date().toISOString() };
      await this.paymentRepository.updatePaymentStatus(payment.id, { status: current.status,
        metadata: { captureReview: exception, captureReviews: { ...this.normalizeJson(current.metadata).captureReviews, [entity.id]: exception } } });
      return this.paymentRepository.findById(canonical?.id || payment.id);
    }
    if (entity.status === "refunded") return this.paymentRepository.updatePaymentStatus(payment.id, {
      status: "refunded", providerPaymentId: entity.id, verificationMethod: "gateway_reconciliation" });
    const updated = await this.paymentRepository.updatePaymentStatus(payment.id, { status: "captured",
      providerPaymentId: entity.id, verificationMethod: "gateway_reconciliation", verifiedAt: new Date() },
    makeEvent(DOMAIN_EVENTS.PAYMENT_VERIFIED_V1, { buyerId: payment.buyer_id, orderId: payment.order_id,
      paymentId: payment.id, provider: "razorpay", providerPaymentId: entity.id, providerOrderId: entity.order_id }, { source: "payment-reconciliation" }));
    if (updated.status !== "captured") return updated;
    if (order.status === ORDER_STATUS.PAYMENT_FAILED) await this.orderService.reopenPayment(order.id, actor);
    await this.orderService.markPaymentCaptured(order.id, { ...actor, metadata: { paymentId: payment.id,
      provider: "razorpay", providerPaymentId: entity.id, providerOrderId: entity.order_id, verificationMethod: "gateway_reconciliation" } });
    return updated;
  }

  async reconcileOrderPaymentsLocked(orderId, actor) {
    const order = await this.orderRepository.findByIdAndBuyer(orderId, actor.userId);
    if (!order) throw new AppError("Order not found", 404);
    const payments = await this.paymentRepository.listOrderPayments(orderId, actor.userId);
    let result = payments[payments.length - 1];
    for (const payment of payments) {
      if (payment.provider !== "razorpay" || !payment.provider_order_id) continue;
      this.assertRealCheckoutPayment(payment);
      const provider = paymentProviderRegistry.get("razorpay");
      const gatewayPayments = await provider.fetchOrderPayments({ razorpayOrderId: payment.provider_order_id, amount: payment.amount, currency: payment.currency });
      for (const entity of gatewayPayments) {
        if (entity.status === "captured" || entity.status === "refunded") {
          result = await this.applyCapturedPayment(payment, entity, actor);
        } else if (entity.status === "authorized" && !["captured", "partially_refunded", "refunded"].includes(result?.status)) {
          result = await this.paymentRepository.updatePaymentStatus(payment.id, { status: "authorized", providerPaymentId: entity.id });
        }
      }
    }
    const latest = await this.paymentRepository.listOrderPayments(orderId, actor.userId);
    const review = latest.some((payment) => Object.values(this.normalizeJson(payment.metadata).captureReviews || {}).some((item) => item.status !== "resolved"));
    return { ...(result ? mapPaymentResponse(result) : { status: "not_started" }), reviewRequired: review };
  }

  async verifyPayment(payload, actor) {
    return this.paymentRepository.withOrderPaymentLock(payload.orderId, () => this.verifyPaymentLocked(payload, actor));
  }

  async verifyPaymentLocked(payload, actor) {
    const payment = await this.paymentRepository.findByOrderId(payload.orderId, actor.userId);
    if (!payment) {
      throw new AppError("Payment record not found for this order", 404);
    }

    if (payment.provider !== payload.provider) {
      throw new AppError("Payment provider does not match the existing payment record", 400);
    }

    this.assertRealCheckoutPayment(payment);
    const storedProviderOrderId = payment.provider_order_id || payment.providerOrderId;
    if (payload.provider === PAYMENT_PROVIDER.RAZORPAY &&
        (!storedProviderOrderId || storedProviderOrderId !== payload.razorpayOrderId)) {
      throw new AppError("Razorpay order does not match this order's payment", 400);
    }
    const provider = paymentProviderRegistry.get(payload.provider);
    const verification = await provider.verifyPayment({ ...payload, amount: payment.amount, currency: payment.currency });
    if (verification.status === "captured") {
      return mapPaymentResponse(await this.applyCapturedPayment(payment, { id: verification.providerPaymentId,
        order_id: verification.providerOrderId, amount: Math.round(Number(payment.amount) * 100), currency: payment.currency, status: "captured" }, actor));
    }
    const paymentEvent = makeEvent(
      DOMAIN_EVENTS.PAYMENT_VERIFIED_V1,
      {
        buyerId: actor.userId,
        orderId: payload.orderId,
        paymentId: payment.id,
        provider: payment.provider,
        providerPaymentId: verification.providerPaymentId,
        providerOrderId: verification.providerOrderId,
      },
      {
        source: "payment-module",
      },
    );

    const updatedPayment = await this.paymentRepository.updatePaymentStatus(
      payment.id,
      {
        status: verification.status,
        providerPaymentId: verification.providerPaymentId,
        verificationMethod: verification.verificationMethod,
        metadata: verification.metadata,
        verifiedAt: new Date(),
      },
      paymentEvent,
    );

    if (updatedPayment?.status === PAYMENT_STATUS.CAPTURED) {
      await this.orderService.markPaymentCaptured(payload.orderId, {
        userId: actor.userId,
        role: actor.role,
        metadata: {
          paymentId: payment.id,
          provider: payment.provider,
          providerPaymentId: verification.providerPaymentId,
          providerOrderId: verification.providerOrderId,
          verificationMethod: verification.verificationMethod,
        },
      });
    }

    if (updatedPayment?.status === PAYMENT_STATUS.FAILED) {
      await this.orderService.markPaymentFailed(payload.orderId, {
        userId: actor.userId,
        role: actor.role,
        reason: verification.metadata?.error_description || "payment_failed",
        metadata: {
          paymentId: payment.id,
          provider: payment.provider,
          providerPaymentId: verification.providerPaymentId,
          providerOrderId: verification.providerOrderId,
          verificationMethod: verification.verificationMethod,
        },
      });
    }

    return mapPaymentResponse(updatedPayment);
  }

  async handleWebhook(signature, rawBody) {
    const { verifyRazorpayWebhookSignature } = require("../../../infrastructure/payments/razorpay-client");
    logger.warn({
      hasSignature: Boolean(signature),
      hasRawBody: Boolean(rawBody),
      rawBodyLength: rawBody?.length || 0,
      razorpayMode: env.razorpay.mode,
      razorpayXMode: env.razorpayX.mode,
      hasRazorpayWebhookSecret: Boolean(env.razorpay.webhookSecret),
      hasRazorpayXWebhookSecret: Boolean(env.razorpayX.webhookSecret),
    }, "Razorpay webhook request received");

    if (!env.razorpay.enabled && !env.razorpayX.enabled) {
      return {
        acknowledged: true,
        ignored: true,
        mode: { razorpay: env.razorpay.mode, razorpayX: env.razorpayX.mode },
        reason: "Razorpay webhook ignored because Razorpay and RazorpayX are disabled.",
      };
    }

    if (!signature || !rawBody) {
      throw new AppError("Invalid Razorpay webhook request", 400);
    }

    if (!env.razorpay.webhookSecret && !env.razorpayX.webhookSecret) {
      throw new AppError("Razorpay webhook secret is not configured", 503);
    }

    const validPaymentWebhook = verifyRazorpayWebhookSignature(rawBody, signature, env.razorpay.webhookSecret);
    const validPayoutWebhook = verifyRazorpayWebhookSignature(rawBody, signature, env.razorpayX.webhookSecret);
    logger.warn({
      validPaymentWebhook,
      validPayoutWebhook,
    }, "Razorpay webhook signature checked");
    if (!validPaymentWebhook && !validPayoutWebhook) {
      logger.warn({
        hasSignature: Boolean(signature),
        rawBodyLength: rawBody?.length || 0,
      }, "Invalid Razorpay webhook signature");
      throw new AppError("Invalid Razorpay webhook signature", 401);
    }

    let payload;
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch (error) {
      throw new AppError("Invalid Razorpay webhook payload", 400);
    }
    const eventType = payload.event;
    logger.warn({
      eventType,
      providerEventId: payload.id || null,
      containsPayout: Boolean(payload.payload?.payout?.entity),
      containsPayment: Boolean(payload.payload?.payment?.entity),
      containsRefund: Boolean(payload.payload?.refund?.entity),
    }, "Razorpay webhook payload parsed");

    if (["fund_account.validation.completed", "fund_account.validation.failed"].includes(eventType)) {
      if (!validPayoutWebhook) throw new AppError("Invalid RazorpayX webhook signature", 401);
      const entity = payload.payload?.["fund_account.validation"]?.entity;
      if (!entity?.id) throw new AppError("Invalid bank validation webhook", 400);
      const { BankVerificationService } = require("../../seller/services/bank-verification.service");
      const duplicate = await this.processWebhookEvent({ provider: "razorpayx",
        providerEventId: payload.id || `${eventType}:${entity.id}`, eventType, payload,
      }, () => new BankVerificationService().handleWebhook(entity));
      return duplicate || { acknowledged: true };
    }

    if (["payout.created", "payout.queued", "payout.pending", "payout.processed", "payout.reversed", "payout.failed", "payout.rejected", "payout.cancelled"].includes(eventType)) {
      if (!validPayoutWebhook) {
        logger.warn({
          eventType,
          providerEventId: payload.id || null,
          validPaymentWebhook,
          validPayoutWebhook,
        }, "RazorpayX payout webhook rejected because RazorpayX signature did not match");
        throw new AppError("Invalid RazorpayX webhook signature", 401);
      }
      const entity = payload.payload?.payout?.entity;
      if (!entity?.id) throw new AppError("Invalid RazorpayX payout webhook payload", 400);
      logger.warn({
        eventType,
        providerPayoutId: entity.id,
        providerStatus: entity.status || null,
        referenceId: entity.reference_id || null,
        reversalId: entity.reversal_id || entity.reversal?.id || null,
      }, "Processing RazorpayX payout webhook");
      const eventId = payload.id || `${eventType}:${entity.id}:${entity.status || "unknown"}`;
      const duplicate = await this.processWebhookEvent({
        provider: "razorpayx",
        providerEventId: eventId,
        eventType,
        paymentId: null,
        orderId: null,
        payload,
      }, async () => {
        const { CommissionService } = require("../../seller/services/commission.service");
        await CommissionService.handleRazorpayXPayoutWebhook(entity, eventType, {
          userId: "razorpayx-webhook",
          role: "system",
        });
      });
      if (duplicate) return duplicate;
      return { acknowledged: true };
    }

    if (["refund.created", "refund.processed", "refund.failed"].includes(eventType)) {
      if (!validPaymentWebhook) {
        throw new AppError("Invalid Razorpay payment webhook signature", 401);
      }
      const entity = payload.payload?.refund?.entity;
      if (!entity?.id) throw new AppError("Invalid Razorpay refund webhook payload", 400);
      const eventId = payload.id || `${eventType}:${entity.id}:${entity.status || "unknown"}`;
      const orderId = entity.notes?.orderId || null;
      const duplicate = await this.processWebhookEvent({
        provider: "razorpay",
        providerEventId: eventId,
        eventType,
        paymentId: null,
        orderId,
        payload,
      }, async () => {
        const refundService = entity.notes?.cancellationId || String(entity.notes?.returnId || "").startsWith("cancellation:")
          ? this.cancellationService
          : this.returnService;
        await refundService.handleProviderRefundWebhook(entity, eventType, {
          userId: "razorpay-webhook",
          role: "system",
        });
      });
      if (duplicate) return duplicate;
      return { acknowledged: true };
    }

    if (eventType === "payment.captured") {
      if (!validPaymentWebhook) {
        throw new AppError("Invalid Razorpay payment webhook signature", 401);
      }
      const entity = payload.payload?.payment?.entity;
      if (!entity?.id || !entity?.order_id) {
        throw new AppError("Invalid Razorpay payment captured payload", 400);
      }
      const eventId = payload.id || `${eventType}:${entity.id}`;
      const payment = await this.paymentRepository.findByProviderOrderId(entity.order_id);
      if (!payment) {
        return { acknowledged: true, ignored: true };
      }
      const duplicate = await this.processWebhookEvent({
        provider: "razorpay",
        providerEventId: eventId,
        eventType,
        paymentId: payment.id,
        orderId: payment.order_id,
        payload,
      }, async () => {
        await this.paymentRepository.withOrderPaymentLock(payment.order_id, async () => {
          const provider = paymentProviderRegistry.get("razorpay");
          const actual = await provider.fetchPayment({ razorpayOrderId: entity.order_id, razorpayPaymentId: entity.id,
            amount: payment.amount, currency: payment.currency });
          if (actual.status !== "captured") throw new AppError("Gateway capture is not confirmed", 409);
          const current = await this.paymentRepository.findById(payment.id);
          await this.applyCapturedPayment(current, actual, { userId: payment.buyer_id, role: "system" });
        });
      });
      if (duplicate) return duplicate;
    }

    if (eventType === "payment.failed") {
      if (!validPaymentWebhook) {
        throw new AppError("Invalid Razorpay payment webhook signature", 401);
      }
      const entity = payload.payload?.payment?.entity;
      if (!entity?.id || !entity?.order_id) {
        throw new AppError("Invalid Razorpay payment failed payload", 400);
      }
      const eventId = payload.id || `${eventType}:${entity.id}`;
      const payment = await this.paymentRepository.findByProviderOrderId(entity.order_id);
      if (!payment) {
        return { acknowledged: true, ignored: true };
      }

      const duplicate = await this.processWebhookEvent({
        provider: "razorpay",
        providerEventId: eventId,
        eventType,
        paymentId: payment.id,
        orderId: payment.order_id,
        payload,
      }, async () => {
        const paymentEvent = makeEvent(
          DOMAIN_EVENTS.PAYMENT_FAILED_V1,
          {
            buyerId: payment.buyer_id,
            orderId: payment.order_id,
            paymentId: payment.id,
            provider: payment.provider,
            providerPaymentId: entity.id,
            reason: entity.error_description || entity.error_reason || "payment_failed",
          },
          { source: "payment-webhook" },
        );
        const updatedPayment = await this.paymentRepository.updatePaymentStatus(
          payment.id,
          {
            status: PAYMENT_STATUS.FAILED,
            providerPaymentId: entity.id,
            verificationMethod: "webhook",
            metadata: entity,
            failedReason: entity.error_description || entity.error_reason || "payment_failed",
          },
          paymentEvent,
        );
        if (updatedPayment?.status !== PAYMENT_STATUS.FAILED) return;
        await this.orderService.markPaymentFailed(payment.order_id, {
          userId: payment.buyer_id,
          role: "system",
          reason: entity.error_description || entity.error_reason || "payment_failed",
          metadata: {
            paymentId: payment.id,
            provider: payment.provider,
            providerPaymentId: entity.id,
            providerOrderId: entity.order_id,
            verificationMethod: "webhook",
          },
        });
      });
      if (duplicate) return duplicate;
    }

    if (eventType === "refund.processed" || eventType === "payment.refunded") {
      if (!validPaymentWebhook) {
        throw new AppError("Invalid Razorpay payment webhook signature", 401);
      }
      const entity = payload.payload?.refund?.entity || payload.payload?.payment?.entity;
      if (!entity?.id) {
        throw new AppError("Invalid Razorpay refund payload", 400);
      }
      const providerPaymentId = entity.payment_id || entity.id;
      const eventId = payload.id || entity.id;
      const payment = await this.paymentRepository.findByProviderPaymentId(providerPaymentId);
      if (!payment) {
        return { acknowledged: true, ignored: true };
      }
      const duplicate = await this.processWebhookEvent({
        provider: "razorpay",
        providerEventId: eventId,
        eventType,
        paymentId: payment.id,
        orderId: payment.order_id,
        payload,
      }, async () => {
        const paymentAmount = Number(payment.amount || 0);
        const rawRefundAmount = Number(entity.amount || 0);
        const refundAmount = rawRefundAmount > paymentAmount && rawRefundAmount >= 100
          ? Number((rawRefundAmount / 100).toFixed(2))
          : rawRefundAmount;
        const metadata = typeof payment.metadata === "object" && payment.metadata ? payment.metadata : {};
        const knownRefundedAmount = Math.max(
          Number(metadata.returnRefund?.refundedAmount || 0),
          Number(metadata.refundWebhook?.totalRefundedAmount || 0),
          refundAmount,
        );
        const paymentStatus = paymentAmount > 0 && knownRefundedAmount >= paymentAmount - 0.01
          ? PAYMENT_STATUS.REFUNDED
          : PAYMENT_STATUS.PARTIALLY_REFUNDED;
        await this.paymentRepository.updatePaymentStatus(payment.id, {
          status: paymentStatus,
          providerPaymentId,
          verificationMethod: "webhook",
          metadata: {
            ...entity,
            refundWebhook: {
              refundId: entity.id,
              refundAmount,
              totalRefundedAmount: knownRefundedAmount,
              paymentAmount,
              paymentStatus,
              eventType,
            },
          },
          verifiedAt: new Date(),
        });
        const refundEvent = makeEvent(
          DOMAIN_EVENTS.PAYMENT_REFUNDED_V1,
          {
            buyerId: payment.buyer_id,
            orderId: payment.order_id,
            paymentId: payment.id,
            provider: payment.provider,
            providerPaymentId,
            refundId: entity.id,
            amount: refundAmount,
            paymentStatus,
          },
          { source: "payment-webhook" },
        );
        const { eventPublisher } = require("../../../infrastructure/events/event-publisher");
        await eventPublisher.publish(refundEvent);
      });
      if (duplicate) return duplicate;
    }

    return { acknowledged: true };
  }

  async listPayments(actor) {
    const payments = await this.paymentRepository.listPaymentsByBuyer(actor.userId);
    return payments.map(mapPaymentResponse);
  }

  async listPaymentsForAdmin(query, actor) {
    if (!["admin", "sub-admin", "super-admin"].includes(actor.role) && !actor.isSuperAdmin) {
      throw new AppError("Only admin users can list payments", 403);
    }
    const result = await this.paymentRepository.listPaymentsForAdmin({
      ...query,
      limit: Number(query.limit || 50),
      offset: Number(query.offset || 0),
    });
    return { ...result, items: await this.enrichAdminPayments(result.items || []) };
  }

  async getPaymentForAdmin(paymentId, actor) {
    if (!["admin", "sub-admin", "super-admin"].includes(actor.role) && !actor.isSuperAdmin) {
      throw new AppError("Only admin users can view payment details", 403);
    }
    const payment = await this.paymentRepository.findById(paymentId);
    if (!payment) throw new AppError("Payment not found", 404);
    return (await this.enrichAdminPayments([payment]))[0];
  }

  async approveManualPayment(paymentId, payload, actor) {
    if (!["admin", "sub-admin", "super-admin"].includes(actor.role) && !actor.isSuperAdmin) {
      throw new AppError("Only admin users can approve manual payments", 403);
    }

    const payment = await this.paymentRepository.findById(paymentId);
    if (!payment) throw new AppError("Payment not found", 404);
    if (![PAYMENT_PROVIDER.MANUAL_BANK_TRANSFER, PAYMENT_PROVIDER.MANUAL_UPI, PAYMENT_PROVIDER.COD].includes(payment.provider)) {
      throw new AppError("Only manual/COD payments can be approved here", 400);
    }
    if (payment.status === PAYMENT_STATUS.CAPTURED) return mapPaymentResponse(payment);
    if (![PAYMENT_STATUS.INITIATED, PAYMENT_STATUS.AUTHORIZED].includes(payment.status)) {
      throw new AppError(`Payment in '${payment.status}' status cannot be approved`, 409);
    }

    const updatedPayment = await this.paymentRepository.updatePaymentStatus(paymentId, {
      status: PAYMENT_STATUS.CAPTURED,
      providerPaymentId: payload.referenceId || payment.provider_payment_id,
      verificationMethod: "admin_approval",
      metadata: {
        approvalReason: payload.reason || null,
        referenceId: payload.referenceId,
        approvedBy: actor.userId,
        approvedByRole: actor.role,
      },
      verifiedAt: new Date(),
      approvedBy: actor.userId,
      approvedAt: new Date(),
    });

    await this.orderService.markPaymentCaptured(payment.order_id, {
      userId: actor.userId,
      role: actor.role,
      metadata: { provider: payment.provider, paymentId },
    });
    // A captured COD payment is the platform/courier collection confirmation.
    // Seller-direct COD remains pending until the seller submits it and Admin verifies it.
    await settlementLifecycleService.verifyPlatformCollectionsForPayment(updatedPayment, actor);

    return mapPaymentResponse(updatedPayment);
  }

  async rejectManualPayment(paymentId, payload, actor) {
    if (!["admin", "sub-admin", "super-admin"].includes(actor.role) && !actor.isSuperAdmin) {
      throw new AppError("Only admin users can reject manual payments", 403);
    }
    const payment = await this.paymentRepository.findById(paymentId);
    if (!payment) throw new AppError("Payment not found", 404);
    if (![PAYMENT_PROVIDER.MANUAL_BANK_TRANSFER, PAYMENT_PROVIDER.MANUAL_UPI, PAYMENT_PROVIDER.COD].includes(payment.provider)) {
      throw new AppError("Only manual/COD payments can be rejected here", 400);
    }
    if (payment.status === PAYMENT_STATUS.FAILED) return mapPaymentResponse(payment);
    if (![PAYMENT_STATUS.INITIATED, PAYMENT_STATUS.AUTHORIZED].includes(payment.status)) {
      throw new AppError(`Payment in '${payment.status}' status cannot be rejected`, 409);
    }

    const updatedPayment = await this.paymentRepository.updatePaymentStatus(paymentId, {
      status: PAYMENT_STATUS.FAILED,
      verificationMethod: "admin_rejection",
      metadata: {
        rejectionReason: payload.reason,
        rejectedBy: actor.userId,
        rejectedByRole: actor.role,
      },
      failedReason: payload.reason || "manual_payment_rejected",
    });

    await this.orderService.markPaymentFailed(payment.order_id, {
      userId: actor.userId,
      role: actor.role,
      reason: payload.reason || "manual_payment_rejected",
      metadata: { provider: payment.provider, paymentId },
    });

    return mapPaymentResponse(updatedPayment);
  }
}

module.exports = { PaymentService, buildProviderReceipt, buildRazorpayCheckout };
