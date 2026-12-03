const { PAYMENT_STATUS } = require("../../../shared/domain/commerce-constants");
const {
  getRazorpayClient,
  verifyRazorpaySignature,
} = require("../razorpay-client");
const { AppError } = require("../../../shared/errors/app-error");
const { env } = require("../../../config/env");
const { createHash } = require("crypto");

class RazorpayProvider {
  normalizeProviderError(error, operation) {
    if (error?.response) error = { statusCode: error.response.status, error: error.response.data?.error };
    if (error?.statusCode && error?.error) {
      const uncertain = Number(error.statusCode) >= 500 || [408, 409].includes(Number(error.statusCode));
      const providerMessage = String(
        error.error.description || error.error.reason || error.error.code || "",
      ).trim();
      const message =
        !providerMessage || providerMessage.toLowerCase() === "invalid request sent"
          ? `Razorpay rejected the ${operation}. Verify the captured payment ID and remaining refundable amount, or complete this refund manually.`
          : `Razorpay ${operation} failed: ${providerMessage}`;
      return new AppError(
        message,
        uncertain ? 503 : 400,
        {
          provider: "razorpay",
          operation,
          providerCode: error.error.code || null,
          providerField: error.error.field || null,
          providerReason: providerMessage || null,
          retrySafe: !uncertain,
        },
        uncertain ? "PAYMENT_PROVIDER_UNCERTAIN" : "RAZORPAY_REQUEST_REJECTED",
      );
    }
    return new AppError(
      `Razorpay ${operation} could not be confirmed. Please check the transaction status before retrying.`,
      503,
      { operation, retrySafe: false },
      "PAYMENT_PROVIDER_UNCERTAIN",
    );
  }
  createMockOrder(payload) {
    const amount = Number(payload.amount || 0);
    const amountInPaise = Math.round(amount * 100);
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const providerOrderId = `rzp_mock_order_${suffix}`;
    const providerPaymentId = `rzp_mock_payment_${suffix}`;

    return {
      providerOrderId,
      providerPaymentId,
      amount,
      currency: payload.currency || "INR",
      metadata: {
        provider: "razorpay",
        mode: "mock",
        mock: true,
        receipt: payload.receipt,
        notes: payload.notes || {},
      },
      checkout: {
        provider: "razorpay",
        mode: "mock",
        mock: true,
        keyId: env.razorpay.configured ? env.razorpay.keyId : "rzp_mock_key",
        amount: amountInPaise,
        currency: payload.currency || "INR",
        orderId: providerOrderId,
        paymentId: providerPaymentId,
      },
      autoCapture: env.razorpay.mockAutoCapture,
    };
  }

  async createOrder(payload) {
    if (env.razorpay.mock) {
      return this.createMockOrder(payload);
    }

    if (!env.razorpay.live) {
      throw new AppError("Razorpay is disabled. Please select another payment method.", 503);
    }

    const client = getRazorpayClient();
    let order;
    try {
      order = await client.orders.create({
        amount: Math.round(Number(payload.amount) * 100),
        currency: payload.currency || "INR",
        receipt: payload.receipt,
        notes: payload.notes || {},
      });
    } catch (error) {
      throw this.normalizeProviderError(error, "order creation");
    }

    return {
      providerOrderId: order.id,
      amount: Number(order.amount) / 100,
      currency: order.currency,
      metadata: order,
      checkout: {
        keyId: env.razorpay.keyId,
        amount: order.amount,
        currency: order.currency,
        orderId: order.id,
      },
    };
  }

  async createRefund(payload) {
    const { providerPaymentId, amount, notes = {}, returnId } = payload;
    if (!providerPaymentId) {
      throw new AppError("Provider payment ID is required to initiate refund", 400);
    }

    if (!env.razorpay.live || env.razorpay.mock || String(providerPaymentId).startsWith("rzp_mock")) {
      throw new AppError("A real captured payment and configured gateway are required for refunds", 503);
    }
    if (!returnId) throw new AppError("A stable refund obligation reference is required", 400);
    const client = getRazorpayClient();
    const refundBody = { speed: "normal", notes: { ...notes, returnId: String(returnId || "") } };
    if (amount) refundBody.amount = Math.round(Number(amount) * 100);

    let refund;
    try {
      const idempotencyKey = createHash("sha256").update(`${providerPaymentId}:${returnId}:${payload.idempotencyKey || "obligation"}`).digest("hex").slice(0, 36);
      const response = await client.api.rq.post(client.api.getEntityUrl({ url: `/payments/${encodeURIComponent(providerPaymentId)}/refund` }), refundBody,
        { headers: { "X-Refund-Idempotency": idempotencyKey } });
      refund = response.data;
    } catch (error) {
      throw this.normalizeProviderError(error, "refund");
    }

    return {
      refundId: refund.id,
      amount: Number(refund.amount) / 100,
      status: refund.status,
      mock: false,
      metadata: refund,
    };
  }

  async fetchRefund(refundId) {
    if (!refundId) {
      throw new AppError("Provider refund ID is required", 400);
    }
    if (env.razorpay.mock || !env.razorpay.live || String(refundId).startsWith("rfnd_mock")) throw new AppError("Real refund status lookup is unavailable", 503);

    const client = getRazorpayClient();
    let refund;
    try {
      refund = await client.refunds.fetch(refundId);
    } catch (error) {
      throw this.normalizeProviderError(error, "refund lookup");
    }
    return {
      refundId: refund.id,
      amount: Number(refund.amount || 0) / 100,
      status: refund.status,
      failureReason: refund.error_description || refund.error_reason || null,
      mock: false,
      metadata: refund,
    };
  }

  async fetchPayment(payload) {
    if (env.razorpay.mock || !env.razorpay.live) {
      throw new AppError("Real Razorpay verification is unavailable. Payment has not been confirmed.", 503);
    }
    let gatewayPayment;
    try {
      gatewayPayment = await getRazorpayClient().payments.fetch(payload.razorpayPaymentId);
    } catch (error) {
      throw this.normalizeProviderError(error, "payment lookup");
    }
    if (gatewayPayment.order_id !== payload.razorpayOrderId ||
        Number(gatewayPayment.amount) !== Math.round(Number(payload.amount) * 100) ||
        gatewayPayment.currency !== payload.currency) {
      throw new AppError("Razorpay payment details do not match this order", 400);
    }
    if (!["captured", "authorized", "failed"].includes(gatewayPayment.status)) {
      throw new AppError("Razorpay payment confirmation is pending. Check the order before paying again.", 409);
    }

    return gatewayPayment;
  }

  async fetchOrderPayments(payload) {
    if (env.razorpay.mock || !env.razorpay.live) throw new AppError("Gateway status verification is unavailable", 503);
    let result;
    try { result = await getRazorpayClient().orders.fetchPayments(payload.razorpayOrderId); }
    catch (error) { throw this.normalizeProviderError(error, "order payment lookup"); }
    const items = result.items || [];
    if (items.some((item) => item.order_id !== payload.razorpayOrderId || Number(item.amount) !== Math.round(Number(payload.amount) * 100) || item.currency !== payload.currency)) {
      throw new AppError("Gateway payments do not match this order", 409);
    }
    return items;
  }

  async verifyPayment(payload) {
    if (env.razorpay.mock || !env.razorpay.live) {
      throw new AppError("Real Razorpay verification is unavailable. Payment has not been confirmed.", 503);
    }

    const isValid = verifyRazorpaySignature({
      orderId: payload.razorpayOrderId,
      paymentId: payload.razorpayPaymentId,
      signature: payload.razorpaySignature,
    });

    if (!isValid) {
      throw new AppError("Invalid Razorpay payment signature", 401);
    }

    const gatewayPayment = await this.fetchPayment(payload);

    return {
      status: gatewayPayment.status,
      providerPaymentId: payload.razorpayPaymentId,
      providerOrderId: payload.razorpayOrderId,
      verificationMethod: "signature",
      metadata: {
        razorpaySignature: payload.razorpaySignature,
      },
    };
  }
}

module.exports = { RazorpayProvider };
