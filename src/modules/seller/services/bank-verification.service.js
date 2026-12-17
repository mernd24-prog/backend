const { BankVerificationRepository } = require("../repositories/bank-verification.repository");
const { SellerOrganizationRepository } = require("../repositories/seller-organization.repository");
const { RazorpayXPayoutProvider } = require("../../../infrastructure/payouts/providers/razorpayx.provider");
const { bankFingerprint, verificationFingerprint, normalizeName, validationResult, publicVerification } = require("../../../shared/domain/bank-verification");
const { AppError } = require("../../../shared/errors/app-error");
const { env } = require("../../../config/env");

class BankVerificationService {
  constructor({ repository = new BankVerificationRepository(), organizations = new SellerOrganizationRepository(),
    provider = new RazorpayXPayoutProvider(), config = env.razorpayX,
    staticMode = env.staticBankVerification } = {}) {
    Object.assign(this, { repository, organizations, provider, config, staticMode });
  }

  async context(actor, organizationId, bankDetailsOverride = null) {
    const sellerId = actor.ownerSellerId || actor.sellerId || actor.userId || actor.sub;
    let organization;
    if (organizationId) organization = await this.organizations.findById(organizationId);
    else {
      const items = await this.organizations.listBySeller(sellerId);
      organization = items.find((item) => item.isDefault) || (items.length === 1 ? items[0] : null);
    }
    if (!organization || String(organization.sellerId) !== String(sellerId)) {
      throw new AppError("Save your business and bank details before verifying this bank account.", 404);
    }
    const storedBank = organization.bankDetails || {};
    const bank = {
      ...storedBank,
      ...(bankDetailsOverride || {}),
      legalBusinessName: organization.legalBusinessName,
    };
    if (!bank.accountHolderName || !/^(?!0+$)\d{9,18}$/.test(bank.accountNumber || "") ||
      !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(bank.ifscCode || "")) {
      throw new AppError("Complete valid bank account details before verification.", 400);
    }
    return {
      sellerId: String(sellerId),
      organization,
      bank,
      fingerprint: verificationFingerprint({ ...organization, bankDetails: bank }),
    };
  }

  async status(payload, actor) {
    // During the fast profile save, organization mirroring can still be queued.
    // Validate the submitted bank details here so that status checking does not
    // fail with a misleading "complete details" error during that short window.
    const initial = await this.context(actor, payload.organizationId, payload.bankDetails || null);
    return this.repository.withLock(initial.organization.id, async () => {
      const context = await this.context(actor, initial.organization.id, payload.bankDetails || null);
      if (payload.bankDetails && bankFingerprint(payload.bankDetails) !== bankFingerprint(context.bank)) {
        return publicVerification(this.staticMode ? { mode: "static" } : {});
      }
      const manual = await this.repository.find(context.organization.id, context.fingerprint, "manual");
      if (context.organization.documents?.bankProofUrl && manual &&
          ["manual_submitted", "manual_reviewed"].includes(manual.stage) &&
          ["review_required", "verified"].includes(manual.status)) {
        await this.repository.publishResult(manual);
        return publicVerification(manual);
      }
      const mode = this.staticMode ? "static" : this.config.mode;
      let record = await this.repository.find(context.organization.id, context.fingerprint, mode);
      if (this.staticMode) {
        if (record) await this.repository.publishResult(record);
        return publicVerification(record || { mode });
      }
      if (record?.validation_id && record.status === "pending") record = await this.refresh(record, context.bank);
      if (record) await this.repository.publishResult(record);
      return publicVerification(record || {});
    });
  }

  async assertVerified(organization) {
    const record = await this.repository.find(organization.id, verificationFingerprint(organization), "live");
    if (!record || record.status !== "verified" || !record.fund_account_id || !record.validation_id) {
      throw new AppError("Verify the current bank account during onboarding before continuing.", 409);
    }
    return record;
  }

  async assertOnboardingVerified(organization, { allowPendingManual = false } = {}) {
    const fingerprint = verificationFingerprint(organization);
    let manual = await this.repository.find(organization.id, fingerprint, "manual");
    // Temporary onboarding compatibility: profile/org synchronization may lag
    // the submitted manual record. Payout verification still uses exact identity.
    if (!manual && allowPendingManual) manual = await this.repository.findLatestManual(organization.id);
    if (organization.documents?.bankProofUrl && manual && (
      (manual.status === "verified" && manual.stage === "manual_reviewed" && manual.reviewed_by && manual.review_note) ||
      (allowPendingManual && manual.status === "review_required" && manual.stage === "manual_submitted")
    )) return manual;
    if (!this.staticMode) return this.assertVerified(organization);
    const record = await this.repository.find(organization.id, verificationFingerprint(organization), "static");
    if (record?.status !== "verified") throw new AppError("Complete the bank details step before submitting onboarding.", 409);
    return record;
  }

  async assertPayoutVerified(organization) {
    if (this.config.mode === "test") {
      if (!this.staticMode || !this.config.enabled || this.config.mock || this.config.live ||
        !String(this.config.keyId || "").startsWith("rzp_test_")) {
        throw new AppError("Test payouts require static bank verification and RazorpayX test credentials.", 409);
      }
      const record = await this.repository.find(organization.id, verificationFingerprint(organization), "static");
      if (record?.status !== "verified" || record.stage !== "static_verified" ||
        !record.contact_id || !record.fund_account_id ||
        record.contact_id.includes("_mock_") || record.fund_account_id.includes("_mock_")) {
        throw new AppError("Verify the current bank account again with RazorpayX test credentials to create a test beneficiary before starting test payouts.", 409);
      }
      return record;
    }
    if (["static", "manual"].includes(organization.metadata?.bankVerification?.mode)) {
      throw new AppError("Complete live bank verification and admin approval before starting bank payouts.", 409);
    }
    return this.assertVerified(organization);
  }

  async submitManual(payload, actor) {
    const initial = await this.context(actor, payload.organizationId, payload.bankDetails || null);
    return this.repository.withLock(initial.organization.id, async () => {
      const context = await this.context(actor, initial.organization.id, payload.bankDetails || null);
      const proof = payload.bankProofUrl || context.organization.documents?.bankProofUrl;
      if (!proof) throw new AppError("Upload a cancelled cheque, bank statement or passbook before requesting manual bank review.", 422, null, "BANK_PROOF_REQUIRED");
      let record = await this.repository.find(context.organization.id, context.fingerprint, "manual");
      if (!record) record = await this.repository.create(context.sellerId, context.organization.id, context.fingerprint, "manual");
      if (record.status === "verified") return publicVerification(record);
      record = await this.repository.update(record.id, {
        status: "review_required", stage: "manual_submitted", message: "Bank proof submitted for admin review. You can continue onboarding; bank approval remains pending.",
        verified_at: null,
      });
      await this.repository.publishResult(record);
      return publicVerification(record);
    });
  }

  async refresh(record, bank) {
    const entity = await this.provider.fetchFundAccountValidation(record.validation_id);
    if (entity.id !== record.validation_id || entity.fund_account?.id !== record.fund_account_id) {
      throw new AppError("The bank verification reference does not match this destination.", 409);
    }
    const result = validationResult(entity, bank, this.config.mode);
    return this.repository.update(record.id, {
      status: result.status, message: result.message, beneficiary_name: result.beneficiaryName || null,
      verified_at: result.status === "verified" ? new Date() : null, stage: "validation_submitted",
    });
  }

  async handleWebhook(entity) {
    let record = await this.repository.findByValidationId(entity.id);
    if (!record && /^[0-9a-f-]{36}$/i.test(String(entity.notes?.bankVerificationId || ""))) {
      record = await this.repository.findById(entity.notes.bankVerificationId);
    }
    if (!record) return { acknowledged: true, ignored: true };
    return this.repository.withLock(record.organization_id, async () => {
      const org = await this.organizations.findById(record.organization_id);
      if (!org || verificationFingerprint(org) !== record.bank_fingerprint) return { acknowledged: true, ignored: true };
      let current = await this.repository.find(record.organization_id, record.bank_fingerprint, record.mode);
      if (!current.validation_id && current.fund_account_id === entity.fund_account?.id) {
        current = await this.repository.update(current.id, { validation_id: entity.id, status: "pending", stage: "validation_submitted" });
      }
      if (current.validation_id !== entity.id) throw new AppError("Bank verification reference mismatch", 409);
      if (current.status === "verified") return { acknowledged: true };
      const updated = await this.refresh(current, { ...org.bankDetails, legalBusinessName: org.legalBusinessName });
      await this.repository.publishResult(updated);
      return { acknowledged: true };
    });
  }

  async review(payload, sellerId, actor) {
    if (payload.action !== "manual_approve" && (!this.config.live || this.config.mock)) throw new AppError("Live bank verification must be enabled before reviewing a live result", 503);
    const initial = await this.context({ userId: sellerId }, payload.organizationId);
    return this.repository.withLock(initial.organization.id, async () => {
      const context = await this.context({ userId: sellerId }, initial.organization.id);
      const reviewMode = payload.action === "manual_approve" ? "manual" : "live";
      let record = await this.repository.find(context.organization.id, context.fingerprint, reviewMode);
      if (["recover_contact", "recover_fund_account", "reset_attempts"].includes(payload.action)) {
        return this.recover(record, payload, context, actor);
      }
      if (payload.action !== "manual_approve" && record && !record.validation_id && payload.validationId && record.fund_account_id) {
        const recovered = await this.provider.fetchFundAccountValidation(payload.validationId);
        if (recovered.mock || recovered.id !== payload.validationId || recovered.fund_account?.id !== record.fund_account_id) throw new AppError("This provider validation belongs to a different bank destination", 409);
        record = await this.repository.update(record.id, { validation_id: recovered.id, stage: "validation_submitted" });
      }
      if (payload.action === "manual_approve") {
        if (context.organization.kycStatus !== "verified") throw new AppError("Organization KYC must be verified before bank approval", 409);
        if (!context.organization.documents?.bankProofUrl) throw new AppError("The seller bank proof is missing.", 409);
        if (String(payload.note || "").trim().length < 10) throw new AppError("A manual bank ownership review note is required", 400);
        // Older sellers may already have uploaded proof before the manual-submit
        // endpoint existed. Admin review can establish evidence for that proof.
        if (!record) record = await this.repository.create(context.sellerId, context.organization.id, context.fingerprint, "manual");
        const revokedAt = context.organization.metadata?.bankApprovalRevokedAt;
        if (record.status === "verified" && record.stage === "manual_reviewed" &&
            (!revokedAt || new Date(record.verified_at) > new Date(revokedAt))) {
          // Repair organization metadata if an older approval saved only the
          // verification row, or publication failed after the review committed.
          await this.repository.publishResult(record);
          return publicVerification(record);
        }
        record = await this.repository.update(record.id, { status: "verified", stage: "manual_reviewed", verified_at: new Date(),
          reviewed_by: actor.userId || actor.sub, review_note: payload.note,
          message: "Bank proof approved manually. Live RazorpayX verification is still required before payouts." });
      } else if (payload.action === "approve_name_mismatch") {
        if (!record?.validation_id) throw new AppError("No confirmed bank validation reference is available. Reconcile the provider request first.", 409);
        const entity = await this.provider.fetchFundAccountValidation(record.validation_id);
        if (entity.id !== record.validation_id || entity.fund_account?.id !== record.fund_account_id) throw new AppError("Bank verification reference mismatch", 409);
        const result = validationResult(entity, context.bank, "live");
        if (result.status !== "review_required" || !result.beneficiaryName) throw new AppError("Only an active bank account with a returned beneficiary name can be reviewed for a name mismatch.", 409);
        if (!String(payload.note || "").trim()) throw new AppError("A bank ownership review note is required", 400);
        record = await this.repository.update(record.id, { status: "verified", verified_at: new Date(),
          beneficiary_name: result.beneficiaryName, reviewed_by: actor.userId || actor.sub, review_note: payload.note,
          message: "Bank account verified following beneficiary name review." });
      } else {
        if (!record?.validation_id) throw new AppError("No confirmed bank validation reference is available. Reconcile the provider request first.", 409);
        const entity = await this.provider.fetchFundAccountValidation(record.validation_id);
        if (entity.id !== record.validation_id || entity.fund_account?.id !== record.fund_account_id) throw new AppError("Bank verification reference mismatch", 409);
        if (record.status !== "verified") record = await this.refresh(record, context.bank);
      }
      await this.repository.publishResult(record);
      return publicVerification(record);
    });
  }

  async recover(record, payload, context, actor) {
    if (!record) throw new AppError("Start verification for the current business and bank details first.", 409);
    if (String(payload.note || "").trim().length < 10) throw new AppError("A reconciliation note of at least 10 characters is required.", 400);
    const audit = { reviewed_by: actor.userId || actor.sub, review_note: payload.note };
    let patch;
    if (payload.action === "recover_contact") {
      if (record.contact_id || record.fund_account_id || record.validation_id || record.stage !== "contact_submitting") {
        throw new AppError("Contact recovery is only available for an interrupted contact creation.", 409);
      }
      const contact = await this.provider.fetchContact(payload.contactId);
      if (contact.mock || contact.id !== payload.contactId || contact.active !== true ||
          String(contact.reference_id) !== String(context.organization.id) ||
          normalizeName(contact.name) !== normalizeName(context.organization.legalBusinessName || context.bank.accountHolderName)) {
        throw new AppError("This active provider contact does not match the current seller organization.", 409);
      }
      patch = { contact_id: contact.id, stage: "contact_created" };
    } else if (payload.action === "recover_fund_account") {
      if (!record.contact_id || record.fund_account_id || record.validation_id || record.stage !== "fund_account_submitting") {
        throw new AppError("Fund account recovery is only available for an interrupted destination creation.", 409);
      }
      const fund = await this.provider.fetchFundAccount(payload.fundAccountId);
      const bank = fund.bank_account || {};
      if (fund.mock || fund.id !== payload.fundAccountId || fund.active !== true || fund.account_type !== "bank_account" ||
          fund.contact_id !== record.contact_id || String(bank.account_number) !== String(context.bank.accountNumber) ||
          String(bank.ifsc || "").toUpperCase() !== context.bank.ifscCode || normalizeName(bank.name) !== normalizeName(context.bank.accountHolderName)) {
        throw new AppError("This active provider fund account does not match the saved contact and bank details.", 409);
      }
      patch = { fund_account_id: fund.id, stage: "fund_account_created" };
    } else {
      if (record.status !== "failed" || String(record.stage || "").endsWith("_submitting")) {
        throw new AppError("Only a confirmed failed attempt can be unlocked. Reconcile uncertain requests first.", 409);
      }
      if (record.validation_id) {
        const result = await this.refresh(record, context.bank);
        if (result.status !== "failed") throw new AppError("The provider has not confirmed failure. Synchronize the existing validation.", 409);
      }
      patch = { validation_id: null, stage: record.fund_account_id ? "fund_account_created" : record.contact_id ? "contact_created" : "not_submitted" };
    }
    record = await this.repository.update(record.id, { ...patch, ...audit, attempt_count: 0, status: "failed", verified_at: null,
      message: "Provider reconciliation completed. Confirm your saved account and retry verification." });
    await this.repository.publishResult(record);
    return publicVerification(record);
  }

  async verify(payload, actor) {
    if (!this.staticMode && (!this.config.enabled || this.config.mock || !this.config.live)) {
      const mode = this.config.mock ? "mock" : this.config.mode || "disabled";
      const reason = mode === "test"
        ? "A RazorpayX test key is configured. Replace it with a live RazorpayX key and restart the backend."
        : "Configure live RazorpayX credentials, account number and webhook secret, then restart the backend.";
      throw new AppError(`Live bank verification is unavailable (${mode}). ${reason}`, 503, null, "BANK_VERIFICATION_UNAVAILABLE");
    }
    const context = await this.context(actor, payload.organizationId);
    if (String(payload.accountNumberConfirmation || "") !== context.bank.accountNumber) {
      throw new AppError("Account number confirmation does not match the saved bank account.", 400);
    }
    return this.repository.withLock(context.organization.id, async () => {
      const current = await this.context(actor, context.organization.id);
      if (current.fingerprint !== context.fingerprint) throw new AppError("Bank details changed. Confirm the current account and try again.", 409);
      if (this.staticMode) {
        if (!current.organization.documents?.bankProofUrl) {
          throw new AppError("Upload bank proof before continuing.", 422, null, "BANK_PROOF_REQUIRED");
        }
        let record = await this.repository.find(current.organization.id, current.fingerprint, "static");
        if (!record) record = await this.repository.create(current.sellerId, current.organization.id, current.fingerprint, "static");
        // Static verification may register real TEST beneficiaries, but must
        // never create a live beneficiary or claim live validation evidence.
        if (this.config.enabled && !this.config.mock && this.config.mode === "test" &&
          String(this.config.keyId || "").startsWith("rzp_test_")) {
          if (String(record.stage || "").endsWith("_submitting")) {
            throw new AppError("Test beneficiary creation needs reconciliation. Check the existing Contact/Fund Account in RazorpayX before retrying.", 409);
          }
          try {
            if (!record.contact_id) {
              record = await this.repository.update(record.id, { status: "pending", stage: "contact_submitting", verified_at: null });
              const contact = await this.provider.createContact({
                name: current.organization.legalBusinessName || current.bank.accountHolderName,
                email: current.organization.supportEmail || undefined,
                contact: current.organization.supportPhone || undefined,
                referenceId: current.organization.id,
              });
              if (!contact.id || contact.mock) throw new AppError("Test Contact creation was not confirmed.", 502);
              record = await this.repository.update(record.id, { contact_id: contact.id, stage: "contact_created" });
            }
            if (!record.fund_account_id) {
              record = await this.repository.update(record.id, { status: "pending", stage: "fund_account_submitting", verified_at: null });
              const fund = await this.provider.createFundAccount({ contactId: record.contact_id,
                accountHolderName: current.bank.accountHolderName,
                accountNumber: current.bank.accountNumber, ifsc: current.bank.ifscCode });
              if (!fund.id || fund.mock) throw new AppError("Test Fund Account creation was not confirmed.", 502);
              record = await this.repository.update(record.id, { fund_account_id: fund.id, stage: "fund_account_created" });
            }
          } catch (error) {
            const rejected = error.code === "RAZORPAYX_AUTHENTICATION_FAILED" || [400, 401, 403, 404, 422, 429].includes(error.statusCode);
            record = await this.repository.update(record.id, {
              status: rejected ? "failed" : "review_required", verified_at: null,
              ...(rejected ? { stage: "rejected" } : {}),
              message: rejected ? "RazorpayX rejected test beneficiary creation. Check bank details and test credentials."
                : "Test beneficiary creation outcome is uncertain. Reconcile the existing RazorpayX record before retrying.",
            });
            await this.repository.publishResult(record);
            throw error;
          }
        }
        record = await this.repository.update(record.id, {
          status: "verified", stage: "static_verified", verified_at: new Date(),
          message: record.fund_account_id
            ? "RazorpayX test beneficiary created. Bank verification is simulated; live payouts remain blocked."
            : "Bank details accepted in static test mode.",
        });
        await this.repository.publishResult(record);
        return publicVerification(record);
      }
      let record = await this.repository.find(context.organization.id, context.fingerprint, this.config.mode);
      if (!record) record = await this.repository.create(context.sellerId, context.organization.id, context.fingerprint, this.config.mode);
      if (record.status === "verified" || record.status === "review_required") {
        await this.repository.publishResult(record);
        return publicVerification(record);
      }
      if (record.validation_id && record.status === "pending") {
        record = await this.refresh(record, context.bank);
        await this.repository.publishResult(record);
        return publicVerification(record);
      }
      // A process may have stopped after the provider accepted a creation.
      // Never repeat a potentially chargeable validation without its reference.
      if (String(record.stage || "").endsWith("_submitting")) {
        record = await this.repository.update(record.id, { status: "review_required", message: "The previous verification request needs reconciliation. Contact support; do not submit another request." });
        await this.repository.publishResult(record);
        return publicVerification(record);
      }
      if (record.attempt_count >= 3 || (record.attempt_count > 0 && Date.now() - new Date(record.updated_at).getTime() < 60000)) {
        throw new AppError("Please wait before retrying verification. After three attempts, contact support or correct your bank details.", 429);
      }
      record = await this.repository.update(record.id, { attempt_count: record.attempt_count + 1, status: "pending", message: "Bank verification is processing." });
      try {
        if (!record.contact_id) {
          record = await this.repository.update(record.id, { stage: "contact_submitting" });
          const contact = await this.provider.createContact({ name: context.organization.legalBusinessName || context.bank.accountHolderName,
            email: context.organization.supportEmail || undefined, contact: context.organization.supportPhone || undefined, referenceId: context.organization.id });
          if (!contact.id || contact.mock) throw new AppError("Live beneficiary creation was not confirmed.", 502);
          record = await this.repository.update(record.id, { contact_id: contact.id, stage: "contact_created" });
        }
        if (!record.fund_account_id) {
          record = await this.repository.update(record.id, { stage: "fund_account_submitting" });
          const fund = await this.provider.createFundAccount({ contactId: record.contact_id,
            accountHolderName: context.bank.accountHolderName, accountNumber: context.bank.accountNumber, ifsc: context.bank.ifscCode });
          if (!fund.id || fund.mock) throw new AppError("Live bank destination creation was not confirmed.", 502);
          record = await this.repository.update(record.id, { fund_account_id: fund.id, stage: "fund_account_created" });
        }
        record = await this.repository.update(record.id, { stage: "validation_submitting" });
        const validation = await this.provider.validateFundAccount({ fundAccountId: record.fund_account_id,
          referenceId: record.id, notes: { bankVerificationId: record.id, sellerId: context.sellerId, organizationId: context.organization.id } });
        if (!validation.id || validation.mock) throw new AppError("Live bank verification was not confirmed.", 502);
        const result = validationResult(validation, context.bank, this.config.mode);
        record = await this.repository.update(record.id, { validation_id: validation.id, stage: "validation_submitted",
          status: result.status, message: result.message, beneficiary_name: result.beneficiaryName || null,
          verified_at: result.status === "verified" ? new Date() : null });
      } catch (error) {
        const definiteRejection = error.code === "RAZORPAYX_AUTHENTICATION_FAILED" || [400, 401, 403, 404, 422, 429].includes(error.statusCode);
        record = await this.repository.update(record.id, { status: definiteRejection ? "failed" : "review_required",
          stage: definiteRejection ? "rejected" : record.stage,
          message: definiteRejection ? "Verification could not be submitted. Check your bank details or contact support."
            : "Verification outcome is uncertain. Contact support to reconcile the existing request." });
      }
      await this.repository.publishResult(record);
      return publicVerification(record);
    });
  }
}

module.exports = { BankVerificationService };
