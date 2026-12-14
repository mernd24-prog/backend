const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");

function setup(rows = []) {
  let lockCalls = 0;
  const trx = () => {
    const filters = [];
    const builder = {
      where(field, operator, value) {
        if (arguments.length === 2) { value = operator; operator = "="; }
        filters.push(row => operator === "=" ? row[field] === value
          : operator === "<" ? new Date(row[field]) < new Date(value)
            : new Date(row[field]) > new Date(value));
        return this;
      },
      whereIn(field, values) { filters.push(row => values.includes(row[field])); return this; },
      whereNot(field, value) { filters.push(row => row[field] !== value); return this; },
      first: async () => rows.find(row => filters.every(filter => filter(row))),
    };
    return builder;
  };
  trx.raw = async () => { lockCalls += 1; };
  const filename = path.resolve(__dirname, "../src/modules/deal/repositories/deal.repository.js");
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module, exports: module.exports, Date,
    require: name => name === "../../../infrastructure/postgres/postgres-client" ? { knex: {} } : localRequire(name),
  }, { filename });
  return { repository: new module.exports.DealRepository(), trx, locks: () => lockCalls };
}

const existing = { id: "d1", deal_number: "DL-1", product_id: "p1", variant_sku: "red",
  status: "scheduled", start_at: "2027-01-10T10:00:00Z", end_at: "2027-01-10T12:00:00Z" };
const candidate = { ...existing, id: "d2", variant_sku: "blue",
  start_at: "2027-01-10T11:00:00Z", end_at: "2027-01-10T13:00:00Z" };

for (const status of ["active", "scheduled", "paused"]) {
  test(`blocks overlap with ${status} deal, including another variant`, async () => {
    const { repository, trx, locks } = setup([{ ...existing, status }]);
    await assert.rejects(repository.assertProductDealWindowAvailable(trx, candidate), error =>
      error.statusCode === 409 && error.code === "PRODUCT_DEAL_OVERLAP" && error.details.conflictingDealId === "d1");
    assert.equal(locks(), 1);
  });
}

test("allows windows touching at start or end, and separate dates", async () => {
  const { repository, trx } = setup([existing]);
  for (const [start_at, end_at] of [
    ["2027-01-10T08:00:00Z", existing.start_at],
    [existing.end_at, "2027-01-10T13:00:00Z"],
    ["2027-02-01T10:00:00Z", "2027-02-01T12:00:00Z"],
  ]) await repository.assertProductDealWindowAvailable(trx, { ...candidate, start_at, end_at });
});

test("allows another product and excludes the deal being edited", async () => {
  const { repository, trx } = setup([existing]);
  await repository.assertProductDealWindowAvailable(trx, { ...candidate, product_id: "p2" });
  await repository.assertProductDealWindowAvailable(trx, existing, existing.id);
});

test("terminal and unapproved existing deals do not occupy the active schedule", async () => {
  for (const status of ["cancelled", "expired", "completed", "rejected", "draft", "pending_approval"]) {
    const { repository, trx } = setup([{ ...existing, status }]);
    await repository.assertProductDealWindowAvailable(trx, candidate);
  }
});

test("draft creation is checked against already reserved schedules; cancellation can release a slot", async () => {
  const { repository, trx } = setup([existing]);
  await assert.rejects(repository.assertProductDealWindowAvailable(trx, { ...candidate, status: "draft" }), { code: "PRODUCT_DEAL_OVERLAP" });
  await repository.assertProductDealWindowAvailable(trx, { ...candidate, status: "cancelled" });
});

test("approval detects a slot taken after a draft was saved", async () => {
  const rows = [];
  const { repository, trx } = setup(rows);
  await repository.assertProductDealWindowAvailable(trx, { ...candidate, status: "draft" });
  rows.push(existing);
  await assert.rejects(repository.assertProductDealWindowAvailable(trx, { ...candidate, status: "scheduled" }, candidate.id), { code: "PRODUCT_DEAL_OVERLAP" });
});
