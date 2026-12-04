const { AppError } = require("../errors/app-error");
const { isOpenReturn } = require("./return-lifecycle");

const statusOf = (request) => String(request.status || "").toLowerCase();
const inactiveCancellations = new Set([
  "completed",
  "rejected",
  "withdrawn",
  "cancelled",
  "canceled",
]);
const releasedReturns = new Set(["withdrawn", "cancelled", "canceled"]);
const itemId = (item = {}) =>
  String(item.orderItemId || item.order_item_id || item.id || item._id || "");
const parseItems = (items) => {
  if (typeof items === "string") {
    try {
      const parsed = JSON.parse(items);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(items) ? items : [];
};
const matchesItem = (candidate, item) => {
  const id = candidate.orderItemId || candidate.order_item_id;
  if (id) return String(id) === itemId(item);
  const product = candidate.productId || candidate.product_id;
  if (
    !product ||
    String(product) !== String(item.productId || item.product_id || "")
  )
    return false;
  const variant =
    candidate.variantId ||
    candidate.variant_id ||
    candidate.variantSku ||
    candidate.variant_sku;
  return (
    !variant ||
    [item.variantId, item.variant_id, item.variantSku, item.variant_sku].some(
      (value) => value != null && String(value) === String(variant),
    )
  );
};
const activeRequestLocks = (cancellations = [], returns = []) =>
  [
    ...cancellations
      .filter((request) => !inactiveCancellations.has(statusOf(request)))
      .map((request) => ({ request, type: "cancellation" })),
    ...returns
      .filter(
        (request) =>
          !releasedReturns.has(statusOf(request)) && isOpenReturn(request),
      )
      .map((request) => ({
        request,
        type: ["replacement", "exchange"].includes(request.resolution)
          ? "replacement"
          : "return",
      })),
  ].map(({ request, type }) => ({
    requestId: String(request.id || request._id || ""),
    type,
    status: statusOf(request),
    items: parseItems(request.items),
    message: `A ${type} request is active for this item. Further requests and fulfillment actions are unavailable until it is resolved.`,
  }));
const lockForItem = (item, locks = []) =>
  locks.find(
    (lock) =>
      !lock.items.length ||
      lock.items.some((candidate) => matchesItem(candidate, item)),
  ) || null;
const selectOrderItems = (order, requested = []) =>
  !requested.length
    ? order.items || []
    : (order.items || []).filter((item) =>
        requested.some(
          (candidate) =>
            matchesItem(candidate, item) || itemId(candidate) === itemId(item),
        ),
      );
const assertItemsUnlocked = (items, locks) => {
  for (const item of items) {
    const lock = lockForItem(item, locks);
    if (lock)
      throw new AppError(
        lock.message,
        409,
        {
          requestId: lock.requestId,
          requestType: lock.type,
          requestStatus: lock.status,
          orderItemId: itemId(item),
        },
        "ORDER_ITEM_REQUEST_ACTIVE",
      );
  }
};
const attachRequestLocks = (order) => {
  const locks = activeRequestLocks(
    order.relations?.cancellations || [],
    order.relations?.returns || [],
  );
  if (!Array.isArray(order.items)) return order;
  return {
    ...order,
    items: (order.items || []).map((item) => ({
      ...item,
      requestLock: (() => {
        const lock = lockForItem(item, locks);
        if (!lock) return null;
        const { items, ...visible } = lock;
        return visible;
      })(),
    })),
  };
};
module.exports = {
  activeRequestLocks,
  lockForItem,
  selectOrderItems,
  assertItemsUnlocked,
  attachRequestLocks,
};
