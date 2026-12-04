const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const {
  activeRequestLocks,
  lockForItem,
  selectOrderItems,
  assertItemsUnlocked,
  attachRequestLocks,
} = require("../src/shared/domain/order-request-lock");
const root = path.join(__dirname, "../src");
function load(relative, overrides = {}) {
  const filename = path.join(root, relative);
  const localRequire = createRequire(filename);
  const sandbox = {
    module: { exports: {} },
    console,
    Date,
    Set,
    Map,
    Buffer,
    process,
    require(name) {
      if (Object.hasOwn(overrides, name)) return overrides[name];
      if (
        name.startsWith("node:") ||
        name === "crypto" ||
        name.includes("/shared/domain/") ||
        name === "./return-lifecycle" ||
        name === "./order-request-lock" ||
        name.includes("/errors/app-error")
      )
        return localRequire(name);
      return new Proxy({}, { get: () => class {} });
    },
  };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), sandbox, { filename });
  return sandbox.module.exports;
}
const a = {
  id: "a",
  product_id: "p",
  variant_sku: "red",
  seller_id: "s",
  quantity: 3,
  cancelled_quantity: 0,
};
const b = {
  id: "b",
  product_id: "p",
  variant_sku: "blue",
  seller_id: "s",
  quantity: 1,
  cancelled_quantity: 0,
};
const makeRequest = (type, status = "requested") => ({
  id: "r",
  _id: "r",
  orderId: "o",
  status,
  resolution: type === "replacement" ? "replacement" : "refund",
  items: [{ orderItemId: "a", quantity: 1 }],
});
function locks(type, status) {
  const r = makeRequest(type, status);
  return activeRequestLocks(
    type === "cancellation" ? [r] : [],
    type === "cancellation" ? [] : [r],
  );
}
for (const type of ["cancellation", "return", "replacement"]) {
  test(`${type} locks the entire item for every competing request, including repeated/partial requests`, () => {
    for (const action of ["cancel", "return", "replace", "ship"]) {
      assert.throws(
        () => assertItemsUnlocked([a], locks(type)),
        (error) =>
          error.code === "ORDER_ITEM_REQUEST_ACTIVE" &&
          error.statusCode === 409 &&
          error.details.orderItemId === "a",
        action,
      );
    }
    assert.doesNotThrow(() => assertItemsUnlocked([b], locks(type)));
  });
  test(`${type} rejection/withdrawal releases the item; approval keeps it locked`, () => {
    for (const status of ["rejected", "withdrawn", "cancelled"])
      assert.equal(lockForItem(a, locks(type, status)), null);
    assert.ok(lockForItem(a, locks(type, "approved")));
  });
}
test("refund failure, replacement dispatch and unknown future states remain locked", () => {
  for (const status of [
    "refund_failed",
    "refund_pending",
    "partially_refunded",
    "replacement_pending",
    "replacement_created",
    "replacement_shipped",
    "replacement_delivered",
    "pickup_failed",
    "qc_failed",
    "future_state",
  ])
    assert.ok(lockForItem(a, locks("return", status)), status);
  assert.ok(lockForItem(a, locks("cancellation", "failed")));
});
test("completed workflows release active lock while quantity eligibility remains a separate check", () => {
  for (const status of ["refunded", "replaced", "closed", "qc_failure_upheld"])
    assert.equal(lockForItem(a, locks("return", status)), null);
  assert.equal(lockForItem(a, locks("cancellation", "completed")), null);
});
test("legacy whole-order requests and JSON item lists cannot bypass locking", () => {
  for (const items of [[], undefined, '[{"order_item_id":"a"}]']) {
    const l = activeRequestLocks([{ id: "r", status: "requested", items }], []);
    assert.ok(lockForItem(a, l));
    if (items !== '[{"order_item_id":"a"}]') assert.ok(lockForItem(b, l));
  }
});
test("legacy product/variant matching distinguishes variants and handles product-only requests", () => {
  let l = activeRequestLocks(
    [],
    [{ status: "requested", items: [{ productId: "p", variantSku: "red" }] }],
  );
  assert.ok(lockForItem(a, l));
  assert.equal(lockForItem(b, l), null);
  l = activeRequestLocks(
    [],
    [{ status: "requested", items: [{ productId: "p" }] }],
  );
  assert.ok(lockForItem(a, l));
  assert.ok(lockForItem(b, l));
});
test("request selection and response expose item locks without other request item data", () => {
  const order = {
    id: "o",
    items: [a, b],
    relations: { cancellations: [makeRequest("cancellation")], returns: [] },
  };
  assert.deepEqual(selectOrderItems(order, [{ orderItemId: "b" }]), [b]);
  assert.deepEqual(
    selectOrderItems(order, [{ productId: "p", variantSku: "red" }]),
    [a],
  );
  const result = attachRequestLocks(order);
  assert.equal(result.items[0].requestLock.type, "cancellation");
  assert.equal(result.items[0].requestLock.items, undefined);
  assert.equal(result.items[1].requestLock, null);
  assert.equal(a.requestLock, undefined);
  assert.equal(attachRequestLocks({ id: "o" }).items, undefined);
});
function harness() {
  const state = { returns: [], cancellations: [], locks: 0 };
  const ReturnModel = {
    find: () => ({
      select() {
        return this;
      },
      lean: async () => state.returns,
    }),
  };
  let tail = Promise.resolve();
  const repository = {
    withCheckoutLocks(keys, callback) {
      assert.deepEqual(Array.from(keys), ["order-action:o"]);
      const result = tail.then(async () => {
        state.locks++;
        return callback();
      });
      tail = result.catch(() => {});
      return result;
    },
    listCancellationsByOrderId: async () => state.cancellations,
    findByIdWithItems: async () => ({
      id: "o",
      buyer_id: "buyer",
      status: "confirmed",
      payment_status: "captured",
      items: [a, b],
    }),
    findById: async () => ({
      id: "o",
      status: "confirmed",
      payment_status: "captured",
      items: [a, b],
    }),
  };
  const guard = load("shared/domain/order-action-guard.js", {
    "../../modules/returns/models/return.model": { ReturnModel },
  });
  return { state, repository, guard, ReturnModel };
}
test("simultaneous cross-type submissions have exactly one winner", async () => {
  const { state, repository, guard } = harness();
  const submit = (type) =>
    guard.withOrderActionLock(repository, "o", async () => {
      await guard.assertNoActiveRequests(repository, "o", [a]);
      await new Promise((resolve) => setImmediate(resolve));
      (type === "cancellation" ? state.cancellations : state.returns).push(
        makeRequest(type),
      );
    });
  const results = await Promise.allSettled([
    submit("cancellation"),
    submit("return"),
    submit("replacement"),
  ]);
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );
  assert.equal(
    results.filter(
      (result) =>
        result.status === "rejected" &&
        result.reason.code === "ORDER_ITEM_REQUEST_ACTIVE",
    ).length,
    2,
  );
});
test("nested fulfillment calls reuse the lock; thrown operations release it", async () => {
  const { state, repository, guard } = harness();
  await guard.withOrderActionLock(repository, "o", () =>
    guard.withOrderActionLock(repository, "o", async () => {}),
  );
  assert.equal(state.locks, 1);
  await assert.rejects(
    guard.withOrderActionLock(repository, "o", async () => {
      throw Error("failed");
    }),
  );
  await guard.withOrderActionLock(repository, "o", async () => {});
  assert.equal(state.locks, 3);
});
test("approved workflow can exclude itself but cannot ignore another active request", async () => {
  const { state, repository, guard } = harness();
  state.returns.push(makeRequest("replacement", "approved"));
  await guard.assertNoActiveRequests(repository, "o", [a], {
    id: "r",
    type: "return",
  });
  state.cancellations.push(makeRequest("cancellation"));
  await assert.rejects(
    guard.assertNoActiveRequests(repository, "o", [a], {
      id: "r",
      type: "return",
    }),
    /cancellation request/,
  );
});
test("return API blocks pending cancellation before policy, inventory or money side effects", async () => {
  const h = harness();
  h.state.cancellations.push(makeRequest("cancellation"));
  const { ReturnServiceClass } = load(
    "modules/returns/services/return.service.js",
    {
      "../../../shared/domain/order-action-guard": h.guard,
      "../models/return.model": { ReturnModel: h.ReturnModel },
    },
  );
  const service = Object.assign(Object.create(ReturnServiceClass.prototype), {
    orderRepository: h.repository,
    findOrderItem: (items, item) =>
      items.find((candidate) => candidate.id === item.orderItemId),
    isOrderItemDelivered: () => true,
    resolveReturnPolicy: async () => {
      throw Error("policy reached");
    },
  });
  await assert.rejects(
    service.requestReturn(
      "o",
      "buyer",
      [{ orderItemId: "a" }],
      "defective",
      "",
      {},
    ),
    /cancellation request/,
  );
  await assert.rejects(
    service.requestReturn(
      "o",
      "buyer",
      [{ orderItemId: "b" }],
      "defective",
      "",
      {},
    ),
    /policy reached/,
  );
});
test("cancellation API blocks an active return even when only one of three units is requested", async () => {
  const h = harness();
  h.state.returns.push(makeRequest("return"));
  const { CancellationService } = load(
    "modules/cancellation/services/cancellation.service.js",
    { "../../../shared/domain/order-action-guard": h.guard },
  );
  const service = Object.assign(Object.create(CancellationService.prototype), {
    orderRepository: h.repository,
  });
  await assert.rejects(
    service.cancelOrder(
      "o",
      { items: [{ orderItemId: "a" }] },
      { userId: "buyer", role: "buyer" },
    ),
    /return request/,
  );
});
test("manual order status endpoint rejects all status changes on a locked item", async () => {
  const h = harness();
  h.state.cancellations.push(makeRequest("cancellation"));
  const { OrderService } = load("modules/order/services/order.service.js", {
    "../../../shared/domain/order-action-guard": h.guard,
  });
  const service = Object.assign(Object.create(OrderService.prototype), {
    orderRepository: h.repository,
    assertOrderTransitionAllowed: async () => {},
  });
  for (const status of [
    "processing",
    "packed",
    "ready_to_ship",
    "shipped",
    "delivered",
    "fulfilled",
    "return_approved",
    "refunded",
    "on_hold",
  ])
    await assert.rejects(
      service.updateOrderStatus("o", status, { role: "admin" }),
      /cancellation request/,
      status,
    );
});
function deliveryHarness() {
  const h = harness();
  const { DeliveryService } = load(
    "modules/delivery/services/delivery.service.js",
    {
      "../../../shared/domain/order-action-guard": h.guard,
      "../../returns/models/return.model": { ReturnModel: h.ReturnModel },
      "../../../infrastructure/postgres/postgres-client": {
        knex: (table) => ({
          where: async () => h.state.cancellations,
          whereIn: async () =>
            table === "order_items"
              ? [a, b].map((item) => ({ ...item, order_id: "o" }))
              : h.state.cancellations.map((request) => ({
                  ...request,
                  order_id: "o",
                })),
        }),
      },
      "../models/delivery.model": require("../src/modules/delivery/models/delivery.model"),
    },
  );
  const service = Object.assign(Object.create(DeliveryService.prototype), {
    orderRepository: h.repository,
    assertCanManageOrder: async () => {},
    assertCanManageShipment: async () => {},
    resolveShipmentOrganizationId: () => null,
    resolveDealFulfillment: () => ({}),
  });
  return { ...h, service };
}
test("fulfillment excludes every unit of locked items while preserving another variant", async () => {
  const h = deliveryHarness();
  h.state.returns.push(makeRequest("replacement"));
  const result = await h.service.getForwardFulfillmentItems(
    { id: "o", items: [a, b] },
    "s",
  );
  assert.equal(result[0].quantity, 0);
  assert.equal(result[0].excludedQuantity, 3);
  assert.equal(result[1].quantity, 1);
});
test("new shipment includes only unaffected items", async () => {
  const h = deliveryHarness();
  h.state.cancellations.push(makeRequest("cancellation"));
  let manifest;
  h.service.deliveryRepository = {
    createShipment: async (payload) => {
      manifest = payload.packageSnapshot.items;
      throw Error("saved");
    },
  };
  await assert.rejects(
    h.service.createShipment(
      { orderId: "o", sellerId: "s" },
      { role: "admin" },
    ),
    /saved/,
  );
  assert.deepEqual(
    Array.from(manifest, (item) => item.orderItemId),
    ["b"],
  );
});
test("shipment created before cancellation cannot dispatch locked manifest items", async () => {
  const h = deliveryHarness();
  h.state.cancellations.push(makeRequest("cancellation"));
  h.service.deliveryRepository = {
    findShipmentById: async () => ({
      id: "ship",
      order_id: "o",
      seller_id: "s",
      status: "initiated",
      metadata: { orderItemIds: ["a"] },
    }),
  };
  await assert.rejects(
    h.service.addTrackingEvent(
      "ship",
      { status: "picked_up" },
      { role: "admin" },
    ),
    /cancellation request/,
  );
});
test("unaffected parcel can dispatch even when another item in the seller group is locked", async () => {
  const h = deliveryHarness();
  h.state.cancellations.push(makeRequest("cancellation"));
  h.service.deliveryRepository = {
    findShipmentById: async () => ({
      id: "ship",
      order_id: "o",
      seller_id: "s",
      status: "initiated",
      metadata: { orderItemIds: ["b"] },
    }),
  };
  await assert.rejects(
    h.service.addTrackingEvent(
      "ship",
      { status: "picked_up" },
      { role: "admin" },
    ),
    /Courier name is required/,
  );
});
test("tracking facts on parcels already in transit are not blocked by a later request", async () => {
  const h = deliveryHarness();
  h.state.returns.push(makeRequest("return"));
  h.service.deliveryRepository = {
    findShipmentById: async () => ({
      id: "ship",
      order_id: "o",
      seller_id: "s",
      status: "in_transit",
      shipped_at: "2026-01-01",
      metadata: { orderItemIds: ["a"] },
    }),
    addTrackingEvent: async () => {
      throw Error("tracking saved");
    },
  };
  h.service.assertTrackingTransition = () => {};
  await assert.rejects(
    h.service.addTrackingEvent(
      "ship",
      { status: "delivered" },
      { role: "admin" },
    ),
    /tracking saved/,
  );
});
test("reverse pickup continues through its approved return workflow", async () => {
  const h = deliveryHarness();
  h.state.returns.push(makeRequest("return", "approved"));
  h.service.deliveryRepository = {
    findShipmentById: async () => ({
      id: "ship",
      order_id: "o",
      seller_id: "s",
      status: "initiated",
      direction: "reverse",
      return_id: "r",
    }),
  };
  h.ReturnModel.findById = async () => null;
  // Reaches return ownership verification rather than being rejected by the original item lock.
  await assert.rejects(
    h.service.addTrackingEvent(
      "ship",
      { status: "picked_up" },
      { role: "admin" },
    ),
    /Shipment does not belong to the active return pickup/,
  );
});
test("shipment detail exposes the correct item lock without breaking seller summaries", async () => {
  const h = deliveryHarness();
  h.state.cancellations.push(makeRequest("cancellation"));
  h.repository.findByIdWithItems = async () =>
    attachRequestLocks({
      id: "o",
      items: [a, b],
      relations: { cancellations: h.state.cancellations, returns: [] },
    });
  h.service.loadUserSummaries = async () => new Map();
  const [record] = await h.service.enrichShipmentRecords([
    {
      id: "ship",
      order_id: "o",
      seller_id: "s",
      status: "initiated",
      metadata: { orderItemIds: ["a"] },
    },
  ]);
  assert.equal(record.requestLock.type, "cancellation");
  assert.equal(record.requestLock.items, undefined);
  const [unlocked] = await h.service.enrichShipmentRecords([
    {
      id: "ship",
      order_id: "o",
      seller_id: "s",
      metadata: { orderItemIds: ["b"] },
    },
  ]);
  assert.equal(unlocked.requestLock, null);
  assert.equal(
    (await h.service.enrichSellerRecords([{ seller_id: "s" }])).length,
    1,
  );
});
test("deferred work reacquires a lock after the outer operation releases it", async () => {
  const { state, repository, guard } = harness();
  let finish;
  const ready = new Promise((resolve) => {
    finish = resolve;
  });
  let deferred;
  await guard.withOrderActionLock(repository, "o", async () => {
    deferred = ready.then(() =>
      guard.withOrderActionLock(repository, "o", async () => {}),
    );
  });
  finish();
  await deferred;
  assert.equal(state.locks, 2);
});

test("in-transit progress preserves the dispatched manifest when an item later has a request", async () => {
  const h = deliveryHarness();
  h.state.returns.push(makeRequest("return"));
  h.service.deliveryRepository = {
    findShipmentById: async () => ({id:"ship", order_id:"o", seller_id:"s", status:"in_transit", metadata:{orderItemIds:["a"]}}),
    updateShipmentFulfillmentSnapshot: async () => { throw Error("manifest must not change"); },
    addTrackingEvent: async () => { throw Error("tracking saved"); },
  };
  h.service.assertTrackingTransition = () => {};
  await assert.rejects(h.service.addTrackingEvent("ship", {status:"out_for_delivery"}, {role:"admin"}), /tracking saved/);
});
