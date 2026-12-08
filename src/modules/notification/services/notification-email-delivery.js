const { deliveryDecision } = require("./delivery-preferences");

async function deliverNotificationEmail(data, dependencies) {
  const { lookupPreference, lookupDispatch, updateDispatch, send, defer } = dependencies;
  const dispatch = data.dispatchId ? await lookupDispatch(data.dispatchId) : null;
  if (["provider_accepted", "sent", "delivery_unknown", "skipped"].includes(dispatch?.status)) return { skipped: true, reason: dispatch.status };
  const update = patch => data.dispatchId ? updateDispatch(data.dispatchId, patch) : Promise.resolve();
  if (dispatch?.status === "sending") {
    await update({ status: "delivery_unknown", failureReason: "Previous send interrupted; verify provider logs before resending" });
    return { skipped: true, reason: "delivery_unknown" };
  }
  // Also check queued jobs: these can predate the enqueue-time policy change.
  const recipientType = data.recipientType || data.payload?.recipientType || "customer";
  const payload = data.payload || {};
  const confirmed = String(payload.status || payload.orderStatus || "").toLowerCase() === "confirmed" ||
    ["captured", "paid", "completed"].includes(String(payload.paymentStatus || payload.payment_status || "").toLowerCase());
  if ((data.eventName || payload.eventName) === "order.created.v1" &&
      ["customer", "buyer"].includes(recipientType)) {
    const paymentProvider = String(payload.paymentProvider || payload.payment_provider || "").toLowerCase();
    const isCod = ["cod", "cash_on_delivery"].includes(paymentProvider);
    // For online payments, ORDER_PAID is the single customer confirmation email.
    // COD has no later capture event, so its confirmed ORDER_CREATED email remains.
    if (!isCod || !confirmed) {
      await update({ status: "skipped", failureReason: isCod
        ? "Customer confirmation waits for COD order confirmation"
        : "Customer confirmation is sent by the order paid event" });
      return { skipped: true, reason: isCod ? "order_not_confirmed" : "online_order_confirmation_deferred" };
    }
  }
  const preference = data.userId ? await lookupPreference(data.userId) : null;
  const decision = deliveryDecision(preference, { channel: "email", eventName: data.eventName, payload: data.payload, scheduled: true });
  if (!decision.allowed) {
    await update({ status: "skipped", failureReason: decision.reason });
    return { skipped: true, reason: decision.reason };
  }
  if (decision.delay) {
    await defer(data, decision.delay);
    await update({ status: "deferred", scheduledFor: new Date(Date.now() + decision.delay) });
    return { deferred: true };
  }
  await update({ status: "sending", lastAttemptAt: new Date() });
  try {
    const result = await send(data);
    const accepted = result?.accepted?.length && !String(result?.messageId || "").startsWith("static-");
    await update({ status: accepted ? "provider_accepted" : "skipped", providerMessageId: accepted ? result.messageId : null,
      sentAt: accepted ? new Date() : null, failureReason: accepted ? null : "Email not accepted by live provider" });
    return { accepted: Boolean(accepted) };
  } catch (error) {
    const beforeSend = ["CONN", "AUTH"].includes(error.command);
    await update({ status: beforeSend ? "failed" : "delivery_unknown", failureReason: String(error.message || "Email delivery failed").slice(0, 500) });
    if (beforeSend) throw error;
    return { deliveryUnknown: true };
  }
}
module.exports = { deliverNotificationEmail };
