const { AsyncLocalStorage } = require("node:async_hooks");
const { ReturnModel } = require("../../modules/returns/models/return.model");
const {
  activeRequestLocks,
  assertItemsUnlocked,
} = require("./order-request-lock");
const heldLocks = new AsyncLocalStorage();
// All competing request and manual fulfillment entry points share a PostgreSQL
// advisory lock, including when requests are stored in MongoDB. Reentrant calls
// in the same operation reuse the lock rather than waiting on themselves.
const withOrderActionLock = (repository, orderId, operation) => {
  const key = String(orderId);
  const held = heldLocks.getStore() || new Map();
  if (held.get(key)?.active) return operation();
  const token = { active: true };
  const run = () =>
    heldLocks.run(new Map([...held, [key, token]]), async () => {
      try {
        return await operation();
      } finally {
        token.active = false;
      }
    });
  return repository.withCheckoutLocks([`order-action:${key}`], run);
};
const loadRequestLocks = async (repository, orderId) => {
  const [cancellations, returns] = await Promise.all([
    repository.listCancellationsByOrderId(orderId),
    ReturnModel.find({ orderId: String(orderId) }).lean(),
  ]);
  return activeRequestLocks(cancellations, returns);
};
const assertNoActiveRequests = async (
  repository,
  orderId,
  items,
  ownRequest = null,
) => {
  const locks = await loadRequestLocks(repository, orderId);
  assertItemsUnlocked(
    items,
    locks.filter(
      (lock) =>
        !ownRequest ||
        lock.requestId !== String(ownRequest.id) ||
        (ownRequest.type === "cancellation"
          ? lock.type !== "cancellation"
          : lock.type === "cancellation"),
    ),
  );
};
module.exports = {
  withOrderActionLock,
  loadRequestLocks,
  assertNoActiveRequests,
};
