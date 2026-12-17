const { knex, postgresPool } = require("../../../infrastructure/postgres/postgres-client");
const { v4: uuidv4 } = require("uuid");
const { AppError } = require("../../../shared/errors/app-error");
const { verificationFingerprint } = require("../../../shared/domain/bank-verification");
const { UserModel } = require("../../user/models/user.model");
const { makeEvent } = require("../../../contracts/events/event");
const { DOMAIN_EVENTS } = require("../../../contracts/events/domain-events");
const { OutboxRepository } = require("../../../infrastructure/postgres/outbox.repository");

class BankVerificationRepository {
  async withLock(organizationId, callback) {
    const client = await postgresPool.connect();
    const onError = (error) => { releaseError = error; };
    const lock = `seller-bank:${organizationId}`;
    let acquired = false;
    let releaseError;
    client.on("error", onError);
    try {
      const { rows } = await client.query("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [lock]);
      acquired = rows[0].locked;
      if (!acquired) throw new AppError("Bank verification is already running. Check its status shortly.", 409);
      return await callback();
    } finally {
      if (acquired) {
        try { await client.query("SELECT pg_advisory_unlock(hashtext($1))", [lock]); }
        catch (error) { releaseError = error; }
      }
      client.removeListener("error", onError);
      client.release(releaseError);
    }
  }

  find(organizationId, fingerprint, mode) {
    return knex("seller_bank_verifications").where({ organization_id: organizationId, bank_fingerprint: fingerprint, mode }).first();
  }
  findLatestManual(organizationId) {
    return knex("seller_bank_verifications").where({ organization_id: organizationId, mode: "manual" })
      .orderBy("created_at", "desc").first();
  }

  findByValidationId(validationId) {
    return knex("seller_bank_verifications").where({ validation_id: validationId }).first();
  }
  findById(id) { return knex("seller_bank_verifications").where({ id }).first(); }

  async create(sellerId, organizationId, fingerprint, mode) {
    const [record] = await knex("seller_bank_verifications").insert({
      id: uuidv4(), seller_id: sellerId, organization_id: organizationId, bank_fingerprint: fingerprint, mode,
    }).returning("*");
    return record;
  }

  async update(id, patch) {
    const [record] = await knex("seller_bank_verifications").where({ id })
      .update({ ...patch, history: knex.raw("COALESCE(history, '[]'::jsonb) || ?::jsonb", [JSON.stringify([{ ...patch, at: new Date().toISOString() }])]),
        updated_at: knex.fn.now() }).returning("*");
    return record;
  }

  async publishResult(record) {
    return knex.transaction(async (trx) => {
      const org = await trx("seller_organizations").where({ id: record.organization_id, seller_id: record.seller_id }).forUpdate().first();
      if (!org || verificationFingerprint({ bankDetails: org.bank_details, legalBusinessName: org.legal_business_name, pan: org.pan }) !== record.bank_fingerprint) return;
      const previousStatus = org.metadata?.bankVerification?.status;
      const sameEvidence = org.metadata?.bankVerification?.id === record.id;
      const manuallyApproved = record.mode === "manual" && record.status === "verified" &&
        record.stage === "manual_reviewed" && record.reviewed_by;
      const revokedAt = org.metadata?.bankApprovalRevokedAt;
      if (record.mode === "manual" && record.status === "verified" &&
          (org.kyc_status !== "verified" || (revokedAt && !(new Date(record.verified_at) > new Date(revokedAt))))) return;
      const publishedStatus = manuallyApproved ? "verified"
        : sameEvidence && ["verified", "rejected"].includes(org.bank_verification_status)
          ? org.bank_verification_status
          : record.status === "failed" ? "rejected" : "submitted";
      await trx("seller_organizations").where({ id: org.id }).update({
        bank_verification_status: publishedStatus,
        metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ bankVerification: {
          id: record.id, status: record.status, message: record.message, beneficiaryName: record.beneficiary_name,
          bankFingerprint: record.bank_fingerprint, verifiedAt: record.verified_at, mode: record.mode, stage: record.stage,
        }, ...(manuallyApproved ? { bankAdminApproval: {
          verificationId: record.id,
          approvedBy: record.reviewed_by,
          approvedAt: record.verified_at,
        } } : {}) })]),
        updated_at: trx.fn.now(),
      });
      if (previousStatus !== record.status || org.metadata?.bankVerification?.id !== record.id || org.bank_verification_status !== publishedStatus) {
        await new OutboxRepository().enqueue(trx, makeEvent(DOMAIN_EVENTS.SELLER_BANK_VERIFICATION_UPDATED_V1, {
          sellerId: record.seller_id, organizationId: record.organization_id, verificationId: record.id,
          status: record.status, message: record.message, accountNumberLast4: org.bank_details.accountNumber.slice(-4),
        }, { aggregateId: record.id, source: "seller-bank-verification" }));
      }
    });
  }

  // Mongo is a projection of committed SQL state. The outbox retries this work
  // after a crash; never publish a Mongo approval inside an uncommitted SQL tx.
  async syncSellerProfile(organizationId) {
    return knex.transaction(async (trx) => {
      const org = await trx("seller_organizations").where({ id: organizationId }).forUpdate().first();
      const summary = org?.metadata?.bankVerification;
      if (!org || !org.is_default || !summary?.id) return;
      const record = await trx("seller_bank_verifications").where({ id: summary.id, organization_id: org.id }).first();
      if (!record || verificationFingerprint({ bankDetails: org.bank_details, legalBusinessName: org.legal_business_name, pan: org.pan }) !== record.bank_fingerprint) return;
      await UserModel.updateOne({ _id: org.seller_id,
        "sellerProfile.bankDetails.accountNumber": org.bank_details.accountNumber,
        "sellerProfile.bankDetails.ifscCode": org.bank_details.ifscCode,
        "sellerProfile.bankDetails.accountHolderName": org.bank_details.accountHolderName,
        "sellerProfile.legalBusinessName": org.legal_business_name,
        ...(org.pan ? { "sellerProfile.panNumber": org.pan } : {}),
      }, { $set: {
        "sellerProfile.bankVerificationStatus": org.bank_verification_status,
        "sellerProfile.bankVerification": summary,
      } });
    });
  }
}

module.exports = { BankVerificationRepository };
