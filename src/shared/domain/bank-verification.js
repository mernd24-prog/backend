const { createHash } = require("crypto");

const normalizeName = (value = "") => String(value).normalize("NFKD")
  .replace(/[^a-zA-Z0-9]/g, "").toLowerCase();

function bankFingerprint(bank = {}) {
  return createHash("sha256").update(JSON.stringify([
    normalizeName(bank.accountHolderName),
    String(bank.accountNumber || "").trim(),
    String(bank.ifscCode || "").trim().toUpperCase(),
  ])).digest("hex");
}

// Keep destination comparisons separate from ownership evidence. A change to
// the legal entity must never reuse an approval for a previous legal identity.
function verificationFingerprint(organization = {}) {
  return createHash("sha256").update(JSON.stringify([
    "ownership-v2", bankFingerprint(organization.bankDetails), normalizeName(organization.legalBusinessName),
    normalizeName(organization.pan || organization.panNumber),
  ])).digest("hex");
}

function validationResult(entity = {}, bank = {}, mode = "live") {
  if (mode !== "live" || entity.mock || String(entity.id || "").includes("_mock_")) {
    return { status: "unavailable", message: "Live bank verification is required. Test results cannot verify your bank account." };
  }
  const status = String(entity.status || "").toLowerCase();
  if (status === "failed") return { status: "failed", message: "Bank verification failed. Check your bank details before trying again." };
  if (status !== "completed") return { status: "pending", message: "Your bank verification is processing. Check its status shortly." };
  const results = entity.results || {};
  if (String(results.account_status || "").toLowerCase() !== "active") {
    return { status: "failed", message: "The bank has not confirmed this account is active. Check your account details." };
  }
  const beneficiaryName = String(results.registered_name || "").trim();
  if (!beneficiaryName || normalizeName(beneficiaryName) !== normalizeName(bank.accountHolderName) ||
      (bank.legalBusinessName && normalizeName(beneficiaryName) !== normalizeName(bank.legalBusinessName))) {
    return { status: "review_required", beneficiaryName, message: "The bank beneficiary name needs review. Contact support before continuing." };
  }
  return { status: "verified", beneficiaryName, message: "Bank account verified successfully." };
}

function publicVerification(record = {}) {
  return {
    id: record.id || null,
    status: record.status || "not_submitted",
    message: record.message || "Verify your bank account before continuing.",
    beneficiaryName: record.beneficiary_name || null,
    verifiedAt: record.verified_at || null,
    mode: record.mode || null,
    canRetry: ["not_submitted", "failed", "unavailable"].includes(record.status || "not_submitted"),
    stage: record.stage || null,
    attemptsRemaining: Math.max(0, 3 - Number(record.attempt_count || 0)),
  };
}

module.exports = { bankFingerprint, verificationFingerprint, normalizeName, validationResult, publicVerification };
