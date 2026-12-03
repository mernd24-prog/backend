#!/usr/bin/env node
// Read-only launch diagnostics. Never calls a provider or moves money.
const { env } = require("../src/config/env");

async function main() {
  const checks = [];
  const check = (name, ready, detail) => checks.push({ name, ready: Boolean(ready), ...(detail ? { detail } : {}) });
  for (const [label, config] of [["Razorpay", env.razorpay], ["RazorpayX", env.razorpayX]]) {
    check(`${label}: live enabled`, config.enabled && config.live && !config.mock);
    check(`${label}: live credential pair`, String(config.keyId || "").startsWith("rzp_live_") && config.keySecret);
    check(`${label}: webhook secret configured`, config.webhookSecret);
  }
  check("RazorpayX: funding account configured", env.razorpayX.accountNumber);
  check("Periodic recovery jobs enabled", env.enableCron);

  if (process.argv.includes("--database")) {
    const { knex, postgresPool } = require("../src/infrastructure/postgres/postgres-client");
    const { verificationFingerprint } = require("../src/shared/domain/bank-verification");
    try {
      const hasBank = await knex.schema.hasTable("seller_bank_verifications");
      check("Migration 060: bank verification table", hasBank);
      const hasHooks = await knex.schema.hasTable("payment_webhook_events");
      for (const column of ["processing_started_at", "processing_token", "updated_at"]) {
        check(`Migration 061: webhook ${column}`, hasHooks && await knex.schema.hasColumn("payment_webhook_events", column));
      }
      if (hasBank) {
        const organizations = await knex("seller_organizations").where("bank_verification_status", "verified")
          .select("id", "bank_details", "legal_business_name", "pan");
        const records = await knex("seller_bank_verifications").where({ mode: "live", status: "verified" })
          .whereNotNull("fund_account_id").whereNotNull("validation_id")
          .select("organization_id", "bank_fingerprint");
        const verified = new Set(records.map(row => `${row.organization_id}:${row.bank_fingerprint}`));
        const missing = organizations.filter(org => !verified.has(`${org.id}:${verificationFingerprint({
          bankDetails: org.bank_details, legalBusinessName: org.legal_business_name, pan: org.pan,
        })}`)).length;
        check("Existing verified sellers have current live ownership evidence", missing === 0, `${missing} organization(s) need verification`);
        const [{ count }] = await knex("seller_bank_verifications").where({ mode: "live", status: "review_required" }).count("*");
        check("Bank reconciliation queue cleared", Number(count) === 0, `${count} record(s) require review`);
      }
    } finally {
      await knex.destroy();
      await postgresPool.end();
    }
  }

  checks.forEach(item => console.log(`${item.ready ? "PASS" : "BLOCKED"} ${item.name}${item.detail ? ` — ${item.detail}` : ""}`));
  console.log("Manual sign-off still required: account/product activation, marketplace approval, webhook delivery, worker health, IP allowlist, funding, bank-data access review, and controlled payment/refund/payout acceptance.");
  if (checks.some(item => !item.ready)) process.exitCode = 1;
}

main().catch(() => {
  console.error("Readiness check failed. Check database connectivity and migration availability; credentials are not printed.");
  process.exitCode = 1;
});
