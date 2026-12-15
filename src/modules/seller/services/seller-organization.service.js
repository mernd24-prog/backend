const { AppError } = require("../../../shared/errors/app-error");
const { SellerOrganizationRepository } = require("../repositories/seller-organization.repository");
const { UserModel } = require("../../user/models/user.model");
const { storageService: defaultStorageService } = require("../../../shared/storage/storage-service");
const { logger } = require("../../../shared/logger/logger");
const { postgresPool } = require("../../../infrastructure/postgres/postgres-client");
const { v4: uuidv4 } = require("uuid");
const { makeEvent } = require("../../../contracts/events/event");
const { DOMAIN_EVENTS } = require("../../../contracts/events/domain-events");
const { eventPublisher } = require("../../../infrastructure/events/event-publisher");
const { bankFingerprint, verificationFingerprint } = require("../../../shared/domain/bank-verification");
const { BankVerificationService } = require("./bank-verification.service");

const SELLER_ROLES = ["seller", "seller-admin", "seller-sub-admin"];
const ADMIN_ROLES = ["admin", "sub-admin", "super-admin"];
const APPROVED_STATUSES = new Set(["approved", "active"]);
const RESUBMITTABLE_STATUSES = new Set(["rejected", "blocked"]);
const BUSINESS_BLOCKING_GO_LIVE_STATUSES = new Set(["blocked", "rejected"]);
const REQUIRED_ADDRESS_FIELDS = ["line1", "city", "state", "postalCode"];
const REQUIRED_BANK_FIELDS = ["accountHolderName", "accountNumber", "ifscCode", "bankName"];
const REQUIRED_DOCUMENT_FIELDS = [
  "panDocumentUrl",
  "gstCertificateUrl",
  "aadhaarFrontUrl",
  "aadhaarBackUrl",
  "bankProofUrl",
  "addressProofUrl",
];
const IDENTITY_FIELDS = ["gstin", "pan", "aadhaarNumber", "registrationNumber"];
const APPROVING_STATUSES = new Set(["verified", "approved", "active", "live"]);
const IDENTITY_FIELD_LABELS = {
  gstin: "GSTIN",
  pan: "PAN",
  aadhaarNumber: "Aadhaar number",
  registrationNumber: "Registration number",
};

const maskAadhaar = (aadhaarNumber = "") => {
  const normalized = String(aadhaarNumber || "").replace(/\D/g, "");
  if (normalized.length <= 4) return "************";
  return `${"*".repeat(Math.max(normalized.length - 4, 0))}${normalized.slice(-4)}`;
};

class SellerOrganizationService {
  constructor({
    organizationRepository = new SellerOrganizationRepository(),
    storageService = defaultStorageService,
  } = {}) {
    this.organizationRepository = organizationRepository;
    this.storageService = storageService;
  }

  isSellerActor(actor = {}) {
    return SELLER_ROLES.includes(actor.role);
  }

  isAdminActor(actor = {}) {
    return actor.isSuperAdmin || ADMIN_ROLES.includes(actor.role);
  }

  getSellerId(actor = {}) {
    return actor.ownerSellerId || actor.sellerId || actor.userId || actor.sub || null;
  }

  normalizeText(value, fallback = "") {
    const text = String(value || "").trim();
    return text || fallback;
  }

  normalizeCode(value) {
    const text = String(value || "").trim().toUpperCase();
    return text || null;
  }

  normalizeDigits(value) {
    const text = String(value || "").replace(/\D/g, "");
    return text || null;
  }

  normalizeBankDetails(bankDetails = {}) {
    const source = bankDetails || {};
    return {
      accountHolderName: this.normalizeText(source.accountHolderName),
      accountNumber: this.normalizeDigits(source.accountNumber) || "",
      ifscCode: this.normalizeCode(source.ifscCode) || "",
      bankName: this.normalizeText(source.bankName),
      branchName: this.normalizeText(source.branchName),
    };
  }

  normalizeIdentityValues(payload = {}) {
    return {
      gstin: this.normalizeCode(payload.gstin || payload.gstNumber),
      pan: this.normalizeCode(payload.pan || payload.panNumber),
      aadhaarNumber: this.normalizeDigits(payload.aadhaarNumber) || null,
      registrationNumber: this.normalizeCode(payload.registrationNumber),
    };
  }

  duplicateMessage(field, value) {
    const label = IDENTITY_FIELD_LABELS[field] || "Document number";
    if (field === "aadhaarNumber") {
      return "This Aadhaar number is already linked to another seller account.";
    }
    return `${label}${value ? ` ${value}` : ""} is already linked to another seller account or organization.`;
  }

  makeDuplicateFieldErrors(conflicts = [], fieldMap = {}) {
    const byField = new Map();
    conflicts.forEach((conflict) => {
      const field = conflict.field;
      if (!field || byField.has(field)) return;
      const mappedField = fieldMap[field] || field;
      byField.set(field, {
        field: mappedField,
        path: ["body", mappedField],
        message: this.duplicateMessage(field, conflict.value),
      });
    });
    return Array.from(byField.values());
  }

  async filterMissingSellerConflicts(conflicts = [], options = {}) {
    if (!options.ignoreMissingSellerConflicts || !conflicts.length) return conflicts;

    const sellerIds = Array.from(new Set(
      conflicts
        .map((conflict) => String(conflict.sellerId || "").trim())
        .filter(Boolean),
    ));
    if (!sellerIds.length) return conflicts;

    const sellers = await UserModel.find({ _id: { $in: sellerIds } })
      .select("_id")
      .lean();
    const existingSellerIds = new Set(sellers.map((seller) => String(seller._id)));
    const filtered = conflicts.filter((conflict) => {
      const conflictSellerId = String(conflict.sellerId || "").trim();
      return !conflictSellerId || existingSellerIds.has(conflictSellerId);
    });

    if (filtered.length !== conflicts.length) {
      logger.warn(
        {
          droppedConflictCount: conflicts.length - filtered.length,
          droppedConflicts: conflicts
            .filter((conflict) => {
              const conflictSellerId = String(conflict.sellerId || "").trim();
              return conflictSellerId && !existingSellerIds.has(conflictSellerId);
            })
            .map((conflict) => ({
              source: conflict.source,
              field: conflict.field,
              sellerId: conflict.sellerId,
              organizationId: conflict.organizationId || null,
            })),
        },
        "Ignoring identity conflicts for missing seller accounts",
      );
    }

    return filtered;
  }

  async assertNoIdentityConflicts(payload = {}, options = {}) {
    const identityValues = this.normalizeIdentityValues(payload);
    const aadhaarForVerifiedCheck = options.aadhaarVerifiedOnly
      ? identityValues.aadhaarNumber
      : null;
    const panForVerifiedCheck = options.panVerifiedOnly
      ? identityValues.pan
      : null;
    const broadIdentityValues = {
      ...identityValues,
      ...(options.aadhaarVerifiedOnly ? { aadhaarNumber: null } : {}),
      ...(options.panVerifiedOnly ? { pan: null } : {}),
    };
    if (
      !Object.values(broadIdentityValues).some(Boolean) &&
      !aadhaarForVerifiedCheck &&
      !panForVerifiedCheck
    ) return;

    const conflictOptions = {
      excludeSellerId: options.sellerId || null,
      excludeOrganizationId: options.organizationId || null,
    };
    const conflicts = [];
    if (Object.values(broadIdentityValues).some(Boolean)) {
      conflicts.push(
        ...(await this.organizationRepository.findIdentityConflicts(
          broadIdentityValues,
          conflictOptions,
        )),
      );
    }
    if (aadhaarForVerifiedCheck) {
      conflicts.push(
        ...(await this.organizationRepository.findVerifiedAadhaarConflicts(
          aadhaarForVerifiedCheck,
          conflictOptions,
        )),
      );
    }
    if (panForVerifiedCheck) {
      conflicts.push(
        ...(await this.organizationRepository.findVerifiedPanConflicts(
          panForVerifiedCheck,
          conflictOptions,
        )),
      );
    }
    const effectiveConflicts = await this.filterMissingSellerConflicts(conflicts, options);
    if (!effectiveConflicts.length) return;

    const fields = this.makeDuplicateFieldErrors(effectiveConflicts, options.fieldMap || {});
    throw new AppError(
      fields.length === 1
        ? fields[0].message
        : "One or more KYC or organization identity details are already in use.",
      409,
      fields,
      "DUPLICATE_ENTRY",
    );
  }

  async assertNoVerifiedAadhaarConflict(aadhaarNumber, options = {}) {
    const normalizedAadhaar = this.normalizeDigits(aadhaarNumber);
    if (!normalizedAadhaar) return;

    const conflicts = await this.organizationRepository.findVerifiedAadhaarConflicts(
      normalizedAadhaar,
      {
        excludeSellerId: options.sellerId || null,
        excludeOrganizationId: options.organizationId || null,
      },
    );
    const effectiveConflicts = await this.filterMissingSellerConflicts(conflicts, options);
    if (!effectiveConflicts.length) {
      logger.info(
        {
          sellerId: options.sellerId || null,
          aadhaarNumber: maskAadhaar(normalizedAadhaar),
        },
        "Verified Aadhaar conflict query returned no conflicts",
      );
      return;
    }

    logger.warn(
      {
        sellerId: options.sellerId || null,
        aadhaarNumber: maskAadhaar(normalizedAadhaar),
        conflictCount: effectiveConflicts.length,
        conflicts: effectiveConflicts.map((conflict) => ({
          source: conflict.source,
          field: conflict.field,
          sellerId: conflict.sellerId,
          organizationId: conflict.organizationId || null,
        })),
      },
      "Verified Aadhaar conflict query found conflicts",
    );

    const fields = this.makeDuplicateFieldErrors(
      effectiveConflicts,
      options.fieldMap || {},
    );
    throw new AppError(
      fields.length === 1
        ? fields[0].message
        : "One or more KYC or organization identity details are already in use.",
      409,
      fields,
      "DUPLICATE_ENTRY",
    );
  }

  hasIdentityPayload(payload = {}) {
    return IDENTITY_FIELDS.some((field) =>
      Object.prototype.hasOwnProperty.call(payload, field),
    );
  }

  requiresIdentityApprovalCheck(payload = {}) {
    return (
      APPROVING_STATUSES.has(String(payload.kycStatus || "")) ||
      APPROVING_STATUSES.has(String(payload.approvalStatus || payload.status || "")) ||
      APPROVING_STATUSES.has(String(payload.goLiveStatus || ""))
    );
  }

  normalizeAddress(address = {}) {
    return {
      line1: address.line1 || address.addressLine1 || address.address_line1 || "",
      line2: address.line2 || address.addressLine2 || address.address_line2 || "",
      city: address.city || "",
      state: address.state || "",
      country: address.country || "India",
      postalCode: address.postalCode || address.postal_code || address.pincode || address.zip || "",
    };
  }

  normalizeDocuments(documents = {}) {
    const source = documents || {};
    return {
      ...source,
      bankProofUrl:
        source.bankProofUrl ||
        source.bankStatementUrl ||
        source.cancelledChequeUrl ||
        source.cancelledCheque ||
        source.passbookUrl ||
        source.bankDocumentUrl ||
        "",
      addressProofUrl:
        source.addressProofUrl ||
        source.addressDocumentUrl ||
        source.proofOfAddressUrl ||
        source.businessAddressProofUrl ||
        source.utilityBillUrl ||
        "",
    };
  }

  getAddressValue(address = {}, field) {
    if (field === "postalCode") {
      return address.postalCode || address.postal_code || address.pincode || address.zip || "";
    }
    return address[field] || "";
  }

  getDocumentValue(documents = {}, field) {
    return this.normalizeDocuments(documents)[field] || "";
  }

  isOrganizationApprovedForBusiness(organization = {}) {
    return (
      APPROVED_STATUSES.has(String(organization.approvalStatus || "")) &&
      organization.kycStatus === "verified" &&
      organization.bankVerificationStatus === "verified" &&
      !BUSINESS_BLOCKING_GO_LIVE_STATUSES.has(String(organization.goLiveStatus || ""))
    );
  }

  isOrganizationLiveForBusiness(organization = {}) {
    return (
      this.isOrganizationApprovedForBusiness(organization) &&
      organization.goLiveStatus === "live"
    );
  }

  hasApprovedOrganization(organizations = []) {
    return (Array.isArray(organizations) ? organizations : []).some((organization) =>
      this.isOrganizationApprovedForBusiness(organization),
    );
  }

  canUseAsDefaultOrganization(organization = {}, organizations = []) {
    if (this.isOrganizationApprovedForBusiness(organization)) return true;
    return !this.hasApprovedOrganization(organizations);
  }

  getOrganizationBusinessStatus(organization = {}, missingFields = null) {
    if (this.isOrganizationApprovedForBusiness(organization)) return "approved";

    const approvalStatus = String(organization.approvalStatus || "draft");
    if (["rejected", "blocked", "suspended"].includes(approvalStatus)) return approvalStatus;
    if (
      organization.kycStatus === "rejected" ||
      organization.bankVerificationStatus === "rejected" ||
      organization.goLiveStatus === "rejected"
    ) {
      return "rejected";
    }
    if (["pending_review", "resubmitted"].includes(approvalStatus)) return "pending";
    if (["submitted", "under_review"].includes(String(organization.kycStatus || ""))) return "pending";
    if (String(organization.bankVerificationStatus || "") === "submitted") return "pending";

    const missing = Array.isArray(missingFields)
      ? missingFields
      : this.getOrganizationMissingRequiredFields(organization);
    if (missing.length) return "incomplete";
    return approvalStatus || "draft";
  }

  getOperationDisabledReason(organization = {}, missingFields = null) {
    if (this.isOrganizationApprovedForBusiness(organization)) return null;

    const approvalStatus = String(organization.approvalStatus || "draft");
    if (["rejected", "blocked", "suspended"].includes(approvalStatus)) {
      return organization.rejectionReason || `Organization is ${approvalStatus}`;
    }
    if (organization.kycStatus === "rejected") return organization.rejectionReason || "KYC was rejected";
    if (organization.bankVerificationStatus === "rejected") return organization.rejectionReason || "Bank verification was rejected";
    if (organization.goLiveStatus === "rejected") return organization.rejectionReason || "Go-live approval was rejected";
    if (!APPROVED_STATUSES.has(approvalStatus)) return "Organization approval is pending";
    if (organization.kycStatus !== "verified") return "KYC must be verified";
    if (organization.bankVerificationStatus !== "verified") return "Bank details must be verified";
    if (BUSINESS_BLOCKING_GO_LIVE_STATUSES.has(String(organization.goLiveStatus || ""))) {
      return "Organization is not enabled for selling";
    }

    const missing = Array.isArray(missingFields)
      ? missingFields
      : this.getOrganizationMissingRequiredFields(organization);
    if (missing.length) return `Missing required fields: ${missing.join(", ")}`;
    return "Organization is not approved for selling";
  }

  getOrganizationMissingRequiredFields(organization = {}) {
    const missing = [];
    if (!this.normalizeText(organization.legalBusinessName)) missing.push("legalBusinessName");
    if (!this.normalizeText(organization.storeDisplayName)) missing.push("storeDisplayName");
    if (!this.normalizeText(organization.businessType)) missing.push("businessType");
    if (!this.normalizeText(organization.supportEmail)) missing.push("supportEmail");
    if (!this.normalizeText(organization.supportPhone)) missing.push("supportPhone");
    if (!this.normalizeText(organization.gstin)) missing.push("gstin");
    if (!this.normalizeText(organization.pan)) missing.push("pan");
    if (!this.normalizeText(organization.aadhaarNumber)) missing.push("aadhaarNumber");
    if (!organization.dateOfBirth) missing.push("dateOfBirth");

    REQUIRED_ADDRESS_FIELDS.forEach((field) => {
      if (!this.normalizeText(this.getAddressValue(organization.billingAddress, field))) {
        missing.push(`billingAddress.${field}`);
      }
      if (!this.normalizeText(this.getAddressValue(organization.pickupAddress, field))) {
        missing.push(`pickupAddress.${field}`);
      }
    });

    REQUIRED_BANK_FIELDS.forEach((field) => {
      if (!this.normalizeText(organization.bankDetails?.[field])) {
        missing.push(`bankDetails.${field}`);
      }
    });

    REQUIRED_DOCUMENT_FIELDS.forEach((field) => {
      if (!this.normalizeText(this.getDocumentValue(organization.documents, field))) {
        missing.push(`documents.${field}`);
      }
    });

    return missing;
  }

  assertOrganizationRequiredFields(organization = {}) {
    const missing = this.getOrganizationMissingRequiredFields(organization);
    if (missing.length) {
      throw new AppError(`Organization is missing required fields: ${missing.join(", ")}`, 400, { missing });
    }
  }

  mergeOrganizationPatch(existing = {}, patch = {}) {
    const mergeObject = (key) =>
      patch[key] !== undefined
        ? { [key]: { ...(existing[key] || {}), ...(patch[key] || {}) } }
        : {};

    return {
      ...existing,
      ...patch,
      ...mergeObject("documents"),
      ...mergeObject("bankDetails"),
      ...mergeObject("billingAddress"),
      ...mergeObject("pickupAddress"),
      ...mergeObject("returnAddress"),
      ...mergeObject("taxSettings"),
      ...mergeObject("invoiceSettings"),
      ...mergeObject("payoutSettings"),
      ...mergeObject("complianceSettings"),
      ...mergeObject("metadata"),
    };
  }

  normalizeOrganizationPayload(payload = {}, actor = {}, { admin = false, create = false } = {}) {
    const legalBusinessName = this.normalizeText(
      payload.legalBusinessName || payload.legalName || payload.businessName,
    );
    const storeDisplayName = this.normalizeText(
      payload.storeDisplayName || payload.displayName || payload.storeName,
      legalBusinessName,
    );
    const metadata = {
      ...(payload.metadata || {}),
      ...(payload.udyogAadhaarNumber !== undefined
        ? { udyogAadhaarNumber: this.normalizeCode(payload.udyogAadhaarNumber) }
        : {}),
    };
    delete metadata.bankVerification;
    if (metadata.udyogAadhaarNumber !== undefined) {
      metadata.udyogAadhaarNumber = this.normalizeCode(metadata.udyogAadhaarNumber);
    }

    const normalized = {
      ...(legalBusinessName ? { legalBusinessName } : {}),
      ...(storeDisplayName ? { storeDisplayName } : {}),
      ...(payload.businessType !== undefined ? { businessType: payload.businessType || null } : {}),
      ...(payload.description !== undefined ? { description: this.normalizeText(payload.description) || null } : {}),
      ...(payload.supportEmail !== undefined ? { supportEmail: this.normalizeText(payload.supportEmail).toLowerCase() } : {}),
      ...(payload.supportPhone !== undefined ? { supportPhone: this.normalizeText(payload.supportPhone) } : {}),
      ...(payload.registrationNumber !== undefined ? { registrationNumber: this.normalizeText(payload.registrationNumber) || null } : {}),
      ...(payload.aadhaarNumber !== undefined ? { aadhaarNumber: this.normalizeDigits(payload.aadhaarNumber) || null } : {}),
      ...(payload.dateOfBirth !== undefined ? { dateOfBirth: payload.dateOfBirth || null } : {}),
      ...(payload.businessWebsite !== undefined ? { businessWebsite: this.normalizeText(payload.businessWebsite) || null } : {}),
      ...(payload.primaryContactName !== undefined ? { primaryContactName: this.normalizeText(payload.primaryContactName) } : {}),
      ...(payload.gstin !== undefined || payload.gstNumber !== undefined
        ? { gstin: this.normalizeCode(payload.gstin || payload.gstNumber) }
        : {}),
      ...(payload.pan !== undefined || payload.panNumber !== undefined
        ? { pan: this.normalizeCode(payload.pan || payload.panNumber) }
        : {}),
      ...(payload.documents !== undefined || payload.kycDocuments !== undefined
        ? { documents: this.normalizeDocuments(this.firstObjectWithValue(payload.documents, payload.kycDocuments)) }
        : {}),
      ...(payload.bankDetails !== undefined ? { bankDetails: this.normalizeBankDetails(payload.bankDetails || {}) } : {}),
      ...(payload.billingAddress !== undefined || payload.businessAddress !== undefined
        ? { billingAddress: this.normalizeAddress(this.firstObjectWithValue(payload.billingAddress, payload.businessAddress)) }
        : {}),
      ...(payload.pickupAddress !== undefined ? { pickupAddress: this.normalizeAddress(payload.pickupAddress || {}) } : {}),
      ...(payload.returnAddress !== undefined ? { returnAddress: this.normalizeAddress(payload.returnAddress || {}) } : {}),
      ...(payload.taxSettings !== undefined ? { taxSettings: payload.taxSettings || {} } : {}),
      ...(payload.invoiceSettings !== undefined ? { invoiceSettings: payload.invoiceSettings || {} } : {}),
      ...(payload.payoutSettings !== undefined ? { payoutSettings: payload.payoutSettings || {} } : {}),
      ...(payload.complianceSettings !== undefined ? { complianceSettings: payload.complianceSettings || {} } : {}),
      ...(payload.metadata !== undefined || payload.udyogAadhaarNumber !== undefined ? { metadata } : {}),
      updatedBy: actor.userId || actor.sub || null,
    };

    if (create) {
      normalized.kycStatus = "submitted";
      normalized.bankVerificationStatus = "submitted";
      normalized.goLiveStatus = "pending";
      normalized.approvalStatus = "pending_review";
      normalized.createdBy = actor.userId || actor.sub || null;
      if (payload.isDefault !== undefined) normalized.isDefault = Boolean(payload.isDefault);
    }

    if (admin && !create) {
      if (payload.kycStatus !== undefined) normalized.kycStatus = payload.kycStatus;
      if (payload.bankVerificationStatus !== undefined) normalized.bankVerificationStatus = payload.bankVerificationStatus;
      if (payload.goLiveStatus !== undefined) normalized.goLiveStatus = payload.goLiveStatus;
      if (payload.approvalStatus !== undefined) normalized.approvalStatus = payload.approvalStatus;
      if (payload.rejectionReason !== undefined) normalized.rejectionReason = payload.rejectionReason || null;
      if (payload.requiredChanges !== undefined) normalized.requiredChanges = payload.requiredChanges || [];
      if (payload.isDefault !== undefined) normalized.isDefault = Boolean(payload.isDefault);
      if (payload.suspendedAt !== undefined) normalized.suspendedAt = payload.suspendedAt;
    }

    return normalized;
  }

  buildVerificationEvent(existing = {}, updates = {}, actor = {}, { action = "organization_update", notes = null } = {}) {
    return {
      action,
      status: updates.approvalStatus || existing.approvalStatus || "draft",
      kycStatus: updates.kycStatus || existing.kycStatus || "not_submitted",
      bankVerificationStatus:
        updates.bankVerificationStatus ||
        existing.bankVerificationStatus ||
        "not_submitted",
      goLiveStatus: updates.goLiveStatus || existing.goLiveStatus || "pending",
      rejectionReason:
        updates.rejectionReason !== undefined
          ? updates.rejectionReason || null
          : existing.rejectionReason || null,
      requiredChanges:
        updates.requiredChanges !== undefined
          ? updates.requiredChanges || []
          : existing.requiredChanges || [],
      actorId: actor.userId || actor.sub || null,
      actorRole: actor.role || null,
      notes: notes || updates.notes || null,
      at: new Date().toISOString(),
    };
  }

  appendVerificationEvent(existing = {}, updates = {}, actor = {}, options = {}) {
    const previous = Array.isArray(existing.verificationHistory)
      ? existing.verificationHistory
      : [];
    const event = this.buildVerificationEvent(existing, updates, actor, options);
    return [...previous, event].slice(-100);
  }

  buildLifecyclePatch(existing = {}, updates = {}, actor = {}, options = {}) {
    const status = updates.approvalStatus || existing.approvalStatus || "draft";
    const now = new Date();
    const actorId = actor.userId || actor.sub || null;
    const hasStatusUpdate = Object.prototype.hasOwnProperty.call(updates, "approvalStatus");
    const event = this.buildVerificationEvent(existing, updates, actor, options);
    const verificationHistory = [
      ...(Array.isArray(existing.verificationHistory) ? existing.verificationHistory : []),
      event,
    ].slice(-100);
    const metadata = {
      ...(existing.metadata || {}),
      ...(updates.metadata || {}),
      lastVerificationEvent: event,
    };

    const patch = {
      metadata,
      verificationHistory,
    };
    if ((updates.kycStatus !== undefined && updates.kycStatus !== "verified") ||
        (updates.bankVerificationStatus !== undefined && updates.bankVerificationStatus !== "verified")) {
      patch.metadata.bankApprovalRevokedAt = now.toISOString();
      patch.metadata.bankAdminApproval = null;
    }
    if (hasStatusUpdate && !APPROVED_STATUSES.has(String(status))) {
      patch.goLiveStatus = ["blocked", "suspended"].includes(status) ? "blocked" : "pending";
      patch.goLiveApprovedAt = null;
      patch.goLiveApprovedBy = null;
    }
    if (verificationFingerprint(existing) !== verificationFingerprint(this.mergeOrganizationPatch(existing, updates))) {
      patch.bankVerificationStatus = "submitted";
      patch.goLiveStatus = "pending";
      patch.metadata.bankVerification = null;
    }

    if (hasStatusUpdate && (status === "approved" || status === "active")) {
      Object.assign(patch, {
        approvedAt: now,
        approvedBy: actorId,
        rejectedAt: null,
        rejectedBy: null,
        rejectionReason: null,
        requiredChanges: [],
        blockedAt: null,
        blockedBy: null,
        suspendedAt: null,
      });
    } else if (hasStatusUpdate && status === "rejected") {
      Object.assign(patch, {
        rejectedAt: now,
        rejectedBy: actorId,
        rejectionReason: updates.rejectionReason || null,
        requiredChanges: updates.requiredChanges || [],
        approvedAt: null,
        approvedBy: null,
      });
      if (updates.stepRejections) {
        patch.metadata = { ...patch.metadata, stepRejections: updates.stepRejections };
      }
    } else if (hasStatusUpdate && status === "resubmitted") {
      Object.assign(patch, {
        resubmittedAt: now,
        resubmittedBy: actorId,
        rejectionReason: null,
        requiredChanges: [],
      });
      patch.metadata = { ...patch.metadata, stepRejections: null };
    } else if (hasStatusUpdate && (status === "blocked" || status === "suspended")) {
      Object.assign(patch, {
        blockedAt: now,
        blockedBy: actorId,
        suspendedAt: status === "suspended" ? now : updates.suspendedAt || existing.suspendedAt || null,
      });
    } else if (hasStatusUpdate && status === "pending_review") {
      Object.assign(patch, {
        blockedAt: null,
        blockedBy: null,
      });
    }

    return patch;
  }

  validateCreatePayload(payload = {}) {
    this.assertOrganizationRequiredFields(payload);
  }

  async uploadOrganizationDocuments(organizationId, documents = {}, existingDocuments = {}) {
    const filteredDocuments = Object.entries(documents || {}).reduce((result, [key, value]) => {
      if (value === null || value === undefined) return result;
      if (typeof value === "string" && !value.trim()) return result;
      if (typeof value === "object" && !Object.keys(value).length) return result;
      result[key] = value;
      return result;
    }, {});
    if (!Object.keys(filteredDocuments).length) return existingDocuments || {};
    const uploaded = await this.storageService.uploadKycDocuments(filteredDocuments, {
      ownerType: "seller-organizations",
      ownerId: organizationId,
      folder: `ecommerce/kyc/seller-organizations/${organizationId}`,
    });
    return { ...(existingDocuments || {}), ...uploaded };
  }

  assertBankDetailsComplete(organization = {}) {
    const missing = ["accountHolderName", "accountNumber", "ifscCode", "bankName"]
      .filter((key) => !String(organization.bankDetails?.[key] || "").trim());
    if (missing.length) {
      throw new AppError("Complete organization bank details before bank verification", 400, {
        missingFields: missing.map((key) => `bankDetails.${key}`),
      });
    }
  }

  buildStageReviewPatch(existing = {}, payload = {}, actor = {}) {
    const now = new Date();
    const actorId = actor.userId || actor.sub || null;
    const patch = {};

    if (payload.kycStatus !== undefined) {
      patch.kycStatus = payload.kycStatus;
      patch.kycReviewedAt = now;
      patch.kycReviewedBy = actorId;
      if (payload.kycStatus !== "verified") {
        patch.bankVerificationStatus = existing.bankVerificationStatus === "verified"
          ? "submitted"
          : existing.bankVerificationStatus;
        patch.goLiveStatus = "pending";
        patch.approvalStatus = payload.kycStatus === "rejected" ? "rejected" : "pending_review";
      }
    }

    const effectiveKycStatus = patch.kycStatus || existing.kycStatus;
    if (payload.bankVerificationStatus !== undefined) {
      if (payload.bankVerificationStatus === "verified" && effectiveKycStatus !== "verified") {
        throw new AppError("Organization KYC must be verified before bank approval", 409);
      }
      if (payload.bankVerificationStatus === "verified") this.assertBankDetailsComplete(existing);
      patch.bankVerificationStatus = payload.bankVerificationStatus;
      patch.bankReviewedAt = now;
      patch.bankReviewedBy = actorId;
      if (payload.bankVerificationStatus !== "verified") {
        patch.goLiveStatus = "pending";
        patch.approvalStatus = payload.bankVerificationStatus === "rejected" ? "rejected" : "pending_review";
      } else if (effectiveKycStatus === "verified") {
        if (APPROVED_STATUSES.has(String(existing.approvalStatus || ""))) {
          patch.approvalStatus = "pending_review";
          patch.goLiveStatus = "ready";
        } else {
          patch.goLiveStatus = "ready";
          patch.approvalStatus = "pending_review";
        }
      }
    }

    const effectiveBankStatus = patch.bankVerificationStatus || existing.bankVerificationStatus;
    const requestedApprovalStatus = payload.approvalStatus || payload.status;
    if (["approved", "active"].includes(requestedApprovalStatus)) {
      if (effectiveKycStatus !== "verified" || effectiveBankStatus !== "verified") {
        throw new AppError("KYC and bank must be verified before organization approval", 409, {
          kycStatus: effectiveKycStatus,
          bankVerificationStatus: effectiveBankStatus,
        });
      }
      this.validateCreatePayload(existing);
      patch.approvalStatus = requestedApprovalStatus;
      if (!patch.goLiveStatus && existing.goLiveStatus !== "live") {
        patch.goLiveStatus = "ready";
      }
    }

    if (payload.goLiveStatus !== undefined) {
      if (payload.goLiveStatus === "live") {
        const effectiveApprovalStatus = existing.approvalStatus;
        if (!APPROVED_STATUSES.has(String(effectiveApprovalStatus || ""))) {
          throw new AppError("Organization must be approved before go-live", 409, {
            approvalStatus: effectiveApprovalStatus || "pending_review",
          });
        }
        if (effectiveKycStatus !== "verified" || effectiveBankStatus !== "verified") {
          throw new AppError("KYC and bank must be verified before organization go-live", 409, {
            kycStatus: effectiveKycStatus,
            bankVerificationStatus: effectiveBankStatus,
          });
        }
        this.validateCreatePayload(existing);
        patch.goLiveStatus = "live";
        patch.approvalStatus = effectiveApprovalStatus;
        patch.goLiveApprovedAt = now;
        patch.goLiveApprovedBy = actorId;
      } else {
        patch.goLiveStatus = payload.goLiveStatus;
        patch.goLiveApprovedAt = null;
        patch.goLiveApprovedBy = null;
      }
    }

    return patch;
  }

  buildSnapshot(organization = {}) {
    if (!organization?.id) return null;
    return {
      organizationId: organization.id,
      sellerId: organization.sellerId,
      legalBusinessName: organization.legalBusinessName,
      storeDisplayName: organization.storeDisplayName,
      businessType: organization.businessType || null,
      registrationNumber: organization.registrationNumber || null,
      supportEmail: organization.supportEmail || null,
      supportPhone: organization.supportPhone || null,
      gstin: organization.gstin || null,
      pan: organization.pan || null,
      billingAddress: organization.billingAddress || {},
      pickupAddress: organization.pickupAddress || {},
      taxSettings: organization.taxSettings || {},
      invoiceSettings: organization.invoiceSettings || {},
      payoutSettings: organization.payoutSettings || {},
      complianceSettings: organization.complianceSettings || {},
      approvalStatus: organization.approvalStatus || null,
      kycStatus: organization.kycStatus || null,
      bankVerificationStatus: organization.bankVerificationStatus || null,
      goLiveStatus: organization.goLiveStatus || "pending",
    };
  }

  hasObjectValue(value = {}) {
    return value && typeof value === "object" && Object.values(value).some((item) => {
      if (item === null || item === undefined) return false;
      if (typeof item === "object") return Object.keys(item).length > 0;
      return String(item).trim().length > 0;
    });
  }

  firstObjectWithValue(...values) {
    return values.find((value) => this.hasObjectValue(value)) || {};
  }

  parseDocuments(value = {}) {
    if (!value) return {};
    if (typeof value === "object") return value;
    try {
      return JSON.parse(value);
    } catch {
      return {};
    }
  }

  async getSellerKycDocuments(sellerId) {
    if (!sellerId) return {};
    const { rows } = await postgresPool.query(
      "SELECT documents FROM seller_kyc WHERE seller_id = $1 LIMIT 1",
      [sellerId],
    );
    return this.parseDocuments(rows[0]?.documents);
  }

  buildSellerProfileMirror(sellerProfile = {}, organization = null) {
    const profile = { ...(sellerProfile || {}) };
    if (!organization?.id) return profile;

    const bankDetails = this.hasObjectValue(organization.bankDetails)
      ? organization.bankDetails
      : profile.bankDetails;
    const billingAddress = this.hasObjectValue(organization.billingAddress)
      ? organization.billingAddress
      : profile.businessAddress;
    const pickupAddress = this.hasObjectValue(organization.pickupAddress)
      ? organization.pickupAddress
      : profile.pickupAddress;
    const returnAddress = this.hasObjectValue(organization.returnAddress)
      ? organization.returnAddress
      : profile.returnAddress;

    return {
      ...profile,
      businessName: profile.businessName || organization.legalBusinessName || organization.storeDisplayName || "",
      displayName: organization.storeDisplayName || profile.displayName,
      legalBusinessName: organization.legalBusinessName || profile.legalBusinessName,
      businessType: organization.businessType || profile.businessType,
      description: organization.description || profile.description,
      supportEmail: organization.supportEmail || profile.supportEmail,
      supportPhone: organization.supportPhone || profile.supportPhone,
      udyogAadhaarNumber:
        organization.metadata?.udyogAadhaarNumber ||
        profile.metadata?.udyogAadhaarNumber ||
        profile.udyogAadhaarNumber,
      aadhaarNumber: organization.aadhaarNumber || profile.aadhaarNumber,
      dateOfBirth: organization.dateOfBirth || profile.dateOfBirth,
      businessWebsite: organization.businessWebsite || profile.businessWebsite,
      primaryContactName: organization.primaryContactName || profile.primaryContactName,
      gstNumber: organization.gstin || profile.gstNumber,
      panNumber: organization.pan || profile.panNumber,
      bankDetails,
      businessAddress: billingAddress,
      pickupAddress,
      returnAddress,
      billingAddress,
      documents: organization.documents || profile.documents || profile.kycDocuments || {},
      metadata: {
        ...(profile.metadata || {}),
        ...(organization.metadata || {}),
      },
      kycStatus: organization.kycStatus || profile.kycStatus,
      bankVerificationStatus: organization.bankVerificationStatus || profile.bankVerificationStatus,
      bankVerification: organization.metadata?.bankVerification || null,
      goLiveStatus: organization.goLiveStatus || profile.goLiveStatus || "pending",
      rejectionReason: organization.rejectionReason || profile.rejectionReason,
      organizationId: organization.id,
      organizationApprovalStatus: organization.approvalStatus,
      organizationGoLiveStatus: organization.goLiveStatus || "pending",
      organizationRejectionReason: organization.rejectionReason || null,
      organizationRequiredChanges: organization.requiredChanges || [],
      organizationVerificationHistory: organization.verificationHistory || [],
    };
  }

  buildPublicSummary(organization = null) {
    if (!organization?.id) return null;
    const canSell = this.isOrganizationApprovedForBusiness(organization);
    const missingRequiredFields = this.getOrganizationMissingRequiredFields(organization);
    const businessStatus = this.getOrganizationBusinessStatus(organization, missingRequiredFields);
    return {
      id: organization.id,
      organizationId: organization.id,
      legalBusinessName: organization.legalBusinessName,
      storeDisplayName: organization.storeDisplayName,
      businessType: organization.businessType || null,
      supportEmail: organization.supportEmail || null,
      supportPhone: organization.supportPhone || null,
      registrationNumber: organization.registrationNumber || null,
      gstin: organization.gstin || null,
      pan: organization.pan || null,
      approvalStatus: organization.approvalStatus || "draft",
      kycStatus: organization.kycStatus || "not_submitted",
      bankVerificationStatus: organization.bankVerificationStatus || "not_submitted",
      goLiveStatus: organization.goLiveStatus || "pending",
      businessStatus,
      canSell,
      canOperate: canSell,
      canSwitch: canSell,
      operationDisabledReason: this.getOperationDisabledReason(organization, missingRequiredFields),
      rejectionReason: organization.rejectionReason || null,
      requiredChanges: organization.requiredChanges || [],
      missingRequiredFields,
      approvedAt: organization.approvedAt || null,
      rejectedAt: organization.rejectedAt || null,
      resubmittedAt: organization.resubmittedAt || null,
      blockedAt: organization.blockedAt || null,
      isDefault: Boolean(organization.isDefault),
    };
  }

  enrichOrganization(organization = null) {
    if (!organization?.id) return organization || null;
    const metadata = { ...(organization.metadata || {}) };
    if ((metadata.bankVerification && metadata.bankVerification.bankFingerprint !== verificationFingerprint(organization)) ||
        (organization.bankVerificationStatus === "verified" && (!["live", "static", "manual"].includes(metadata.bankVerification?.mode) || metadata.bankVerification?.status !== "verified"))) {
      metadata.bankVerification = { status: "not_submitted", mode: null,
        message: "Verify bank ownership for the current legal business identity before receiving new payouts." };
    }
    return {
      ...organization,
      ...this.buildPublicSummary(organization),
      documents: organization.documents || {},
      bankDetails: organization.bankDetails || {},
      billingAddress: organization.billingAddress || {},
      pickupAddress: organization.pickupAddress || {},
      returnAddress: organization.returnAddress || {},
      taxSettings: organization.taxSettings || {},
      invoiceSettings: organization.invoiceSettings || {},
      payoutSettings: organization.payoutSettings || {},
      complianceSettings: organization.complianceSettings || {},
      metadata,
      verificationHistory: organization.verificationHistory || [],
    };
  }

  assertApproved(organization = {}) {
    if (!APPROVED_STATUSES.has(String(organization.approvalStatus || ""))) {
      throw new AppError("Organization must be approved before products can be listed", 403, {
        organizationId: organization.id,
        approvalStatus: organization.approvalStatus,
      });
    }
    if (organization.kycStatus !== "verified") {
      throw new AppError("Organization KYC must be verified before products can be listed", 403, {
        organizationId: organization.id,
        kycStatus: organization.kycStatus,
      });
    }
    if (organization.bankVerificationStatus !== "verified") {
      throw new AppError("Organization bank details must be verified before products can be listed", 403, {
        organizationId: organization.id,
        bankVerificationStatus: organization.bankVerificationStatus,
      });
    }
    if (BUSINESS_BLOCKING_GO_LIVE_STATUSES.has(String(organization.goLiveStatus || ""))) {
      throw new AppError("Organization is not enabled for selling", 403, {
        organizationId: organization.id,
        goLiveStatus: organization.goLiveStatus || "pending",
      });
    }
  }

  async assertOrganizationForSeller(sellerId, organizationId, options = {}) {
    if (!sellerId) {
      throw new AppError("Seller account could not be resolved", 403);
    }
    if (!organizationId) {
      throw new AppError("organizationId is required for seller products", 400);
    }
    const organization = await this.organizationRepository.findByIdForSeller(sellerId, organizationId);
    if (!organization) {
      throw new AppError("Organization not found for seller", 404);
    }
    if (options.requireApproved) {
      this.assertApproved(organization);
    }
    return organization;
  }

  async getDefaultOrOnlyOrganization(sellerId) {
    return (
      await this.organizationRepository.findDefaultBySeller(sellerId)
    ) || (
      await this.organizationRepository.findOnlyBySeller(sellerId)
    );
  }

  async getDefaultOrganizationMap(sellerIds = []) {
    const ids = Array.from(new Set(sellerIds.map((id) => String(id || "")).filter(Boolean)));
    if (!ids.length) return new Map();
    const rows = await this.organizationRepository.listDefaultOrLatestBySellerIds(ids);
    return new Map(rows.map((organization) => [String(organization.sellerId), organization]));
  }

  async getOrganizationGroupsMap(sellerIds = []) {
    const ids = Array.from(new Set(sellerIds.map((id) => String(id || "")).filter(Boolean)));
    if (!ids.length) return new Map();
    const rows = await this.organizationRepository.listBySellerIds(ids);
    return rows.reduce((map, organization) => {
      const sellerId = String(organization.sellerId || "");
      if (!map.has(sellerId)) map.set(sellerId, []);
      map.get(sellerId).push(organization);
      return map;
    }, new Map());
  }

  buildOrganizationCollectionSummary(organizations = []) {
    const items = Array.isArray(organizations) ? organizations.filter(Boolean) : [];
    const approvedOrganizations = items.filter((organization) =>
      this.isOrganizationApprovedForBusiness(organization),
    );
    const liveOrganizations = items.filter((organization) =>
      this.isOrganizationLiveForBusiness(organization),
    );
    const rejectedOrganizations = items.filter((organization) =>
      ["rejected", "blocked", "suspended"].includes(String(organization.approvalStatus || "")) ||
      organization.kycStatus === "rejected" ||
      organization.bankVerificationStatus === "rejected" ||
      organization.goLiveStatus === "rejected",
    );
    const incompleteOrganizations = items.filter((organization) =>
      !this.isOrganizationApprovedForBusiness(organization),
    );
    const selected =
      liveOrganizations.find((organization) => organization.isDefault) ||
      liveOrganizations[0] ||
      approvedOrganizations.find((organization) => organization.isDefault) ||
      approvedOrganizations[0] ||
      items.find((organization) => organization.isDefault) ||
      items[0] ||
      null;
    const onboardingTarget =
      incompleteOrganizations.find((organization) => organization.isDefault) ||
      incompleteOrganizations.find((organization) => ["rejected", "blocked"].includes(organization.approvalStatus)) ||
      incompleteOrganizations[0] ||
      null;

    return {
      total: items.length,
      approvedCount: approvedOrganizations.length,
      liveCount: liveOrganizations.length,
      rejectedCount: rejectedOrganizations.length,
      incompleteCount: incompleteOrganizations.length,
      hasApprovedOrganization: approvedOrganizations.length > 0,
      hasLiveOrganization: liveOrganizations.length > 0,
      requiresOrganizationOnboarding: approvedOrganizations.length === 0,
      requiresSelection: approvedOrganizations.length > 1,
      selectedOrganizationId: selected?.id || null,
      onboardingTargetOrganizationId: onboardingTarget?.id || null,
      approvedOrganizationIds: approvedOrganizations.map((organization) => organization.id),
      incompleteOrganizationIds: incompleteOrganizations.map((organization) => organization.id),
    };
  }

  async ensureDefaultOrganizationForSeller(sellerId, sellerProfile = {}, actor = {}) {
    const targetGstin = this.normalizeCode(sellerProfile.gstNumber);
    const existingOrganizations = await this.organizationRepository.listBySeller(sellerId);

    // If the profile has a GSTIN, prefer the org that already owns it — avoids
    // updating a different org row with a GSTIN that the first row already holds.
    if (targetGstin) {
      const gstinOwner = await this.organizationRepository.findByGstinForSeller(
        sellerId,
        targetGstin,
      );
      if (gstinOwner) {
        if (
          !gstinOwner.isDefault &&
          this.canUseAsDefaultOrganization(gstinOwner, existingOrganizations)
        ) {
          return this.organizationRepository.setDefault(
            sellerId,
            gstinOwner.id,
            actor.userId || actor.sub || sellerId,
          );
        }
        return this.organizationRepository.findById(gstinOwner.id);
      }
    }

    const approvedDefault = existingOrganizations.find((organization) =>
      organization.isDefault && this.isOrganizationApprovedForBusiness(organization),
    );
    if (approvedDefault) return approvedDefault;

    const approved = existingOrganizations.find((organization) =>
      this.isOrganizationApprovedForBusiness(organization),
    );
    if (approved) {
      return this.organizationRepository.setDefault(
        sellerId,
        approved.id,
        actor.userId || actor.sub || sellerId,
      );
    }

    const existing = existingOrganizations.find((organization) => organization.isDefault);
    if (existing) return existing;

    // No default org — check if any org exists at all before creating a new one.
    // This prevents duplicate orgs when is_default was not set correctly on older records.
    const anyExisting = existingOrganizations[0] || null;
    if (anyExisting) {
      return this.organizationRepository.setDefault(
        sellerId,
        anyExisting.id,
        actor.userId || actor.sub || sellerId,
      );
    }

    const legalBusinessName =
      sellerProfile.legalBusinessName ||
      sellerProfile.businessName ||
      sellerProfile.displayName ||
      `Seller ${sellerId}`;
    const organizationPayload = {
      sellerId,
      legalBusinessName,
      storeDisplayName: sellerProfile.legalBusinessName || sellerProfile.businessName || legalBusinessName,
      businessType: sellerProfile.businessType || null,
      description: sellerProfile.description || null,
      supportEmail: sellerProfile.supportEmail || null,
      supportPhone: sellerProfile.supportPhone || null,
      registrationNumber: sellerProfile.registrationNumber || null,
      aadhaarNumber: sellerProfile.aadhaarNumber || null,
      dateOfBirth: sellerProfile.dateOfBirth || null,
      businessWebsite: sellerProfile.businessWebsite || null,
      gstin: this.normalizeCode(sellerProfile.gstNumber),
      pan: this.normalizeCode(sellerProfile.panNumber),
      kycStatus: sellerProfile.kycStatus === "verified" ? "verified" : "submitted",
      bankVerificationStatus: sellerProfile.bankVerificationStatus || "submitted",
      approvalStatus: "pending_review",
      goLiveStatus: "pending",
      documents: this.normalizeDocuments(
        this.firstObjectWithValue(sellerProfile.documents, sellerProfile.kycDocuments),
      ),
      bankDetails: Object.prototype.hasOwnProperty.call(sellerProfile, "bankDetails")
        ? sellerProfile.bankDetails
        : {},
      billingAddress: this.normalizeAddress(
        this.firstObjectWithValue(sellerProfile.billingAddress, sellerProfile.businessAddress),
      ),
      pickupAddress: this.normalizeAddress(sellerProfile.pickupAddress || {}),
      returnAddress: this.normalizeAddress(sellerProfile.returnAddress || {}),
      taxSettings: {
        gstin: this.normalizeCode(sellerProfile.gstNumber),
        pan: this.normalizeCode(sellerProfile.panNumber),
        state: sellerProfile.businessAddress?.state || sellerProfile.pickupAddress?.state || "",
      },
      invoiceSettings: {
        invoicePrefix: "INV",
        state: sellerProfile.businessAddress?.state || sellerProfile.pickupAddress?.state || "",
      },
      payoutSettings: {
        payoutSchedule: sellerProfile.payoutSchedule || "weekly",
      },
      isDefault: true,
      metadata: { source: "seller_profile_default_bridge" },
      createdBy: actor.userId || actor.sub || sellerId,
      updatedBy: actor.userId || actor.sub || sellerId,
    };
    await this.assertNoIdentityConflicts(organizationPayload, {
      sellerId,
      aadhaarVerifiedOnly: true,
      panVerifiedOnly: true,
      ignoreMissingSellerConflicts: true,
    });
    const organization = await this.organizationRepository.create({
      ...organizationPayload,
      ...this.buildLifecyclePatch(
        {},
        organizationPayload,
        actor,
        { action: "default_organization_created_from_onboarding" },
      ),
    });
    return organization;
  }

  async listMine(query = {}, actor = {}) {
    const sellerId = this.getSellerId(actor);
    if (!this.isSellerActor(actor) || !sellerId) {
      throw new AppError("Only seller accounts can view organizations", 403);
    }
    const organizations = await this.organizationRepository.listBySeller(sellerId, query);
    const organizationSummary = this.buildOrganizationCollectionSummary(organizations);
    return {
      sellerId,
      organizations: organizations.map((organization) => this.enrichOrganization(organization)),
      organizationSummary,
      selectedOrganizationId:
        query.organizationId || organizationSummary.selectedOrganizationId,
      requiresSelection: organizationSummary.requiresSelection,
      hasApprovedOrganization: organizationSummary.hasApprovedOrganization,
      hasLiveOrganization: organizationSummary.hasLiveOrganization,
      onboardingTargetOrganizationId: organizationSummary.onboardingTargetOrganizationId,
    };
  }

  async createMine(payload = {}, actor = {}) {
    const sellerId = this.getSellerId(actor);
    if (!this.isSellerActor(actor) || !sellerId) {
      throw new AppError("Only seller accounts can create organizations", 403);
    }
    const normalized = this.normalizeOrganizationPayload(payload, actor, { create: true });
    const organizationId = uuidv4();
    await this.assertNoIdentityConflicts(normalized, {
      sellerId,
      aadhaarVerifiedOnly: true,
      panVerifiedOnly: true,
      ignoreMissingSellerConflicts: true,
    });
    normalized.documents = await this.uploadOrganizationDocuments(
      organizationId,
      normalized.documents || {},
    );
    this.validateCreatePayload(normalized);
    const existing = await this.organizationRepository.listBySeller(sellerId);
    const shouldSetDefault =
      existing.length === 0 ||
      (payload.isDefault === true && !this.hasApprovedOrganization(existing));
    const organizationPayload = {
      ...normalized,
      id: organizationId,
      sellerId,
      isDefault: existing.length === 0,
    };
    const lifecyclePatch = this.buildLifecyclePatch(
      {},
      organizationPayload,
      actor,
      { action: "seller_organization_created" },
    );
    const organization = await this.organizationRepository.create({
      ...organizationPayload,
      ...lifecyclePatch,
    });
    await eventPublisher.publish(
      makeEvent(
        DOMAIN_EVENTS.SELLER_ORGANIZATION_CREATED_V1,
        {
          sellerId,
          organizationId: organization.id,
          legalBusinessName: organization.legalBusinessName || organization.storeDisplayName || "",
          storeDisplayName: organization.storeDisplayName || "",
          approvalStatus: organization.approvalStatus,
          kycStatus: organization.kycStatus,
          bankVerificationStatus: organization.bankVerificationStatus,
          goLiveStatus: organization.goLiveStatus,
          createdBy: actor.userId || actor.sub || sellerId,
        },
        {
          source: "seller-organization-module",
          aggregateId: organization.id,
        },
      ),
    );
    if (shouldSetDefault && !organization.isDefault) {
      const defaultOrganization = await this.organizationRepository.setDefault(
        sellerId,
        organization.id,
        actor.userId || actor.sub || sellerId,
      );
      return this.enrichOrganization(defaultOrganization);
    }
    return this.enrichOrganization(organization);
  }

  async updateMine(organizationId, payload = {}, actor = {}) {
    const sellerId = this.getSellerId(actor);
    if (!this.isSellerActor(actor) || !sellerId) {
      throw new AppError("Only seller accounts can update organizations", 403);
    }
    const existing = await this.assertOrganizationForSeller(sellerId, organizationId);
    if (APPROVED_STATUSES.has(String(existing.approvalStatus || ""))) {
      if (Object.keys(payload).some((key) => key !== "bankDetails")) {
        throw new AppError("Approved organizations require admin review for legal/KYC changes. Submit bank changes separately.", 409);
      }
      const bankDetails = this.normalizeBankDetails(payload.bankDetails);
      if (bankFingerprint(bankDetails) === bankFingerprint(existing.bankDetails)) return this.enrichOrganization(existing);
      this.assertBankDetailsComplete({ bankDetails });
      const updates = { bankDetails, bankVerificationStatus: "submitted", goLiveStatus: "pending", approvalStatus: "pending_review" };
      const updated = await this.organizationRepository.update(organizationId, { ...updates,
        ...this.buildLifecyclePatch(existing, updates, actor, { action: "seller_bank_changed", notes: "Seller changed bank destination. Verification and approval required before new payouts." }) });
      await this.publishOrganizationStatusUpdate(existing, updated, actor);
      return this.enrichOrganization(updated);
    }
    const normalized = this.normalizeOrganizationPayload(payload, actor, { create: false });
    const identityCandidate = this.mergeOrganizationPatch(existing, normalized);
    await this.assertNoIdentityConflicts(identityCandidate, {
      sellerId,
      organizationId,
      aadhaarVerifiedOnly: true,
      panVerifiedOnly: true,
      ignoreMissingSellerConflicts: true,
    });
    if (payload.documents !== undefined || payload.kycDocuments !== undefined) {
      normalized.documents = await this.uploadOrganizationDocuments(
        organizationId,
        normalized.documents || {},
        existing.documents || {},
      );
    }
    const approvalStatus = RESUBMITTABLE_STATUSES.has(existing.approvalStatus)
      ? "resubmitted"
      : "pending_review";
    const updates = {
      ...normalized,
      approvalStatus,
      kycStatus: "submitted",
      bankVerificationStatus: verificationFingerprint(existing) === verificationFingerprint(identityCandidate)
        ? existing.bankVerificationStatus : "submitted",
      goLiveStatus: "pending",
    };
    const mergedForReview = this.mergeOrganizationPatch(existing, updates);
    this.validateCreatePayload(mergedForReview);
    const lifecyclePatch = this.buildLifecyclePatch(
      existing,
      updates,
      actor,
      { action: approvalStatus === "resubmitted" ? "seller_organization_resubmitted" : "seller_organization_updated" },
    );
    const updated = await this.organizationRepository.update(organizationId, {
      ...updates,
      ...lifecyclePatch,
    });
    return this.enrichOrganization(updated);
  }

  async setMineDefault(organizationId, actor = {}) {
    const sellerId = this.getSellerId(actor);
    await this.assertOrganizationForSeller(sellerId, organizationId, { requireApproved: true });
    const updated = await this.organizationRepository.setDefault(sellerId, organizationId, actor.userId || actor.sub || null);
    return this.enrichOrganization(updated);
  }

  async adminList(query = {}, actor = {}) {
    if (!this.isAdminActor(actor)) {
      throw new AppError("Only admins can list seller organizations", 403);
    }
    const sellerIds = await this.findSellerIdsForSearch(query.q);
    const result = await this.organizationRepository.list({
      ...query,
      sellerIds,
    });
    const sellerMap = await this.getSellerSummaryMap(result.items.map((item) => item.sellerId));
    return {
      ...result,
      items: result.items.map((item) => ({
        ...this.enrichOrganization(item),
        seller: sellerMap.get(String(item.sellerId)) || null,
      })),
    };
  }

  async findSellerIdsForSearch(term = "") {
    const q = String(term || "").trim();
    if (!q) return [];
    const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const sellers = await UserModel.find({
      role: "seller",
      $or: [
        { email: regex },
        { phone: regex },
        { "profile.firstName": regex },
        { "profile.lastName": regex },
        { "sellerProfile.displayName": regex },
        { "sellerProfile.businessName": regex },
        { "sellerProfile.legalBusinessName": regex },
      ],
    }).select("_id").limit(50).lean();
    return sellers.map((seller) => String(seller._id));
  }

  async getSellerSummaryMap(sellerIds = []) {
    const ids = Array.from(new Set(sellerIds.map((id) => String(id || "")).filter(Boolean)));
    if (!ids.length) return new Map();
    const sellers = await UserModel.find({ _id: { $in: ids } })
      .select("email phone profile sellerProfile accountStatus")
      .lean();
    return new Map(sellers.map((seller) => [
      String(seller._id),
      {
        id: String(seller._id),
        email: seller.email || null,
        phone: seller.phone || null,
        accountStatus: seller.accountStatus || null,
        displayName:
          seller.sellerProfile?.displayName ||
          seller.sellerProfile?.businessName ||
          [seller.profile?.firstName, seller.profile?.lastName].filter(Boolean).join(" ") ||
          seller.email ||
          String(seller._id),
      },
    ]));
  }

  async adminListForSeller(sellerId, query = {}, actor = {}) {
    if (!this.isAdminActor(actor)) {
      throw new AppError("Only admins can view seller organizations", 403);
    }
    const seller = await UserModel.findById(sellerId).select("email role sellerProfile accountStatus").lean();
    if (!seller) throw AppError.notFound("Seller");
    const organizations = await this.organizationRepository.listBySeller(sellerId, query);
    return {
      sellerId,
      seller,
      organizations: organizations.map((organization) => this.enrichOrganization(organization)),
      organizationSummary: this.buildOrganizationCollectionSummary(organizations),
    };
  }

  async adminCreate(sellerId, payload = {}, actor = {}) {
    if (!this.isAdminActor(actor)) {
      throw new AppError("Only admins can create seller organizations", 403);
    }
    const seller = await UserModel.findById(sellerId).select("email role sellerProfile accountStatus").lean();
    if (!seller) throw AppError.notFound("Seller");

    const normalized = this.normalizeOrganizationPayload(payload, actor, { admin: true, create: true });
    const organizationId = uuidv4();
    await this.assertNoIdentityConflicts(normalized, { sellerId });
    normalized.documents = await this.uploadOrganizationDocuments(
      organizationId,
      normalized.documents || {},
    );
    this.validateCreatePayload(normalized);
    const existing = await this.organizationRepository.listBySeller(sellerId);
    const shouldSetDefault =
      existing.length === 0 ||
      (payload.isDefault === true && !this.hasApprovedOrganization(existing));
    const organizationPayload = {
      ...normalized,
      id: organizationId,
      sellerId,
      isDefault: existing.length === 0,
    };
    const lifecyclePatch = this.buildLifecyclePatch(
      {},
      organizationPayload,
      actor,
      { action: "admin_organization_created" },
    );

    const organization = await this.organizationRepository.create({
      ...organizationPayload,
      ...lifecyclePatch,
    });
    if (shouldSetDefault && !organization.isDefault) {
      const defaultOrganization = await this.organizationRepository.setDefault(
        sellerId,
        organization.id,
        actor.userId || actor.sub || sellerId,
      );
      return this.enrichOrganization(defaultOrganization);
    }
    return this.enrichOrganization(organization);
  }

  async adminGet(sellerId, organizationId, actor = {}) {
    if (!this.isAdminActor(actor)) {
      throw new AppError("Only admins can view seller organizations", 403);
    }
    const organization = await this.organizationRepository.findByIdForSeller(sellerId, organizationId);
    if (!organization) throw AppError.notFound("Seller organization");
    return this.enrichOrganization(organization);
  }

  async adminUpdate(sellerId, organizationId, payload = {}, actor = {}, { review = false } = {}) {
    if (!this.isAdminActor(actor)) {
      throw new AppError("Only admins can update seller organizations", 403);
    }
    const existing = await this.organizationRepository.findByIdForSeller(sellerId, organizationId);
    if (!existing) throw AppError.notFound("Seller organization");
    const statusFields = ["approvalStatus", "status", "kycStatus", "bankVerificationStatus", "goLiveStatus"];
    if (!review && statusFields.some((field) => payload[field] !== undefined)) {
      throw new AppError("Use the organization review endpoint for approval status changes", 409);
    }
    const normalized = this.normalizeOrganizationPayload(payload, actor, { admin: true });
    const identityCandidate = this.mergeOrganizationPatch(existing, normalized);
    if (verificationFingerprint(existing) !== verificationFingerprint(identityCandidate)) {
      normalized.bankVerificationStatus = "submitted";
      normalized.goLiveStatus = "pending";
    }
    if (["approved", "active"].includes(normalized.approvalStatus) || normalized.goLiveStatus === "live") {
      if (existing.bankVerificationStatus !== "verified" || normalized.bankVerificationStatus === "submitted") {
        throw new AppError("Approve the current bank details before approving the organization or going live.", 409);
      }
      await new BankVerificationService().assertOnboardingVerified(identityCandidate);
    } else if (normalized.bankVerificationStatus === "verified") {
      const evidence = await new BankVerificationService().assertOnboardingVerified(identityCandidate);
      const revokedAt = identityCandidate.metadata?.bankApprovalRevokedAt;
      if (revokedAt && !(new Date(evidence.verified_at) > new Date(revokedAt))) {
        throw new AppError("Review the bank proof again after its approval was reset", 409);
      }
      normalized.metadata = {
        ...identityCandidate.metadata,
        bankVerification: {
          ...identityCandidate.metadata?.bankVerification,
          id: evidence.id,
          mode: evidence.mode,
          status: evidence.status,
          bankFingerprint: evidence.bank_fingerprint,
          verifiedAt: evidence.verified_at,
          message: evidence.message,
        },
        bankAdminApproval: {
          verificationId: evidence.id,
          approvedBy: actor.userId || actor.sub || null,
          approvedAt: new Date().toISOString(),
        },
      };
    }
    if (
      this.hasIdentityPayload(normalized) ||
      this.requiresIdentityApprovalCheck(normalized)
    ) {
      await this.assertNoIdentityConflicts(identityCandidate, {
        sellerId,
        organizationId,
        ignoreMissingSellerConflicts: review === true,
      });
    }
    if (payload.documents !== undefined || payload.kycDocuments !== undefined) {
      normalized.documents = await this.uploadOrganizationDocuments(
        organizationId,
        normalized.documents || {},
        existing.documents || {},
      );
    }
    const shouldSetDefault = normalized.isDefault === true && !existing.isDefault;
    if (normalized.isDefault !== undefined) {
      delete normalized.isDefault;
    }
    if (shouldSetDefault) {
      const mergedForDefault = this.mergeOrganizationPatch(existing, normalized);
      const sellerOrganizations = await this.organizationRepository.listBySeller(sellerId);
      const hasApprovedOrganizationAfterUpdate = sellerOrganizations.some((organization) =>
        String(organization.id) === String(organizationId)
          ? this.isOrganizationApprovedForBusiness(mergedForDefault)
          : this.isOrganizationApprovedForBusiness(organization),
      );
      if (
        hasApprovedOrganizationAfterUpdate &&
        !this.isOrganizationApprovedForBusiness(mergedForDefault)
      ) {
        throw new AppError("Only approved organizations can be set as default when the seller already has an approved organization", 409, {
          organizationId,
          approvalStatus: mergedForDefault.approvalStatus || "draft",
          kycStatus: mergedForDefault.kycStatus || "not_submitted",
          bankVerificationStatus: mergedForDefault.bankVerificationStatus || "not_submitted",
          goLiveStatus: mergedForDefault.goLiveStatus || "pending",
        });
      }
    }
    if (normalized.approvalStatus === "rejected" && !normalized.rejectionReason) {
      throw new AppError("Rejection reason is required when organization is rejected", 400);
    }
    if (!review && ["approved", "active"].includes(normalized.approvalStatus) && normalized.goLiveStatus !== "live") {
      throw new AppError("Use organization go-live approval after KYC and bank verification", 409);
    }
    const action = payload.approvalStatus || payload.status || payload.kycStatus || payload.bankVerificationStatus || payload.goLiveStatus
      ? "admin_organization_review"
      : "admin_organization_update";
    const updated = await this.organizationRepository.update(organizationId, {
      ...normalized,
      ...this.buildLifecyclePatch(existing, normalized, actor, { action, notes: payload.notes || null }),
    });
    await this.publishOrganizationStatusUpdate(existing, updated, actor);
    const updatedCanOperate = this.isOrganizationApprovedForBusiness(updated);
    if (updated.isDefault) {
      await UserModel.updateOne({ _id: sellerId }, { $set: {
        "sellerProfile.kycStatus": updated.kycStatus,
        "sellerProfile.bankVerificationStatus": updated.bankVerificationStatus,
        "sellerProfile.goLiveStatus": updated.goLiveStatus,
        "sellerProfile.goLiveApprovedAt": updated.goLiveApprovedAt || null,
        "sellerProfile.goLiveApprovedBy": updated.goLiveApprovedBy || null,
      } });
    }
    if (!updatedCanOperate) {
      const organizations = await this.organizationRepository.listBySeller(sellerId);
      if (!organizations.some((organization) => this.isOrganizationApprovedForBusiness(organization))) {
        await UserModel.updateOne({ _id: sellerId, accountStatus: "active" }, { $set: { accountStatus: "pending_approval" } });
      }
    }
    if (updatedCanOperate) {
      const sellerAccount = await UserModel.findById(sellerId).select("accountStatus").lean();
      if (sellerAccount?.accountStatus !== "active") {
        await UserModel.findByIdAndUpdate(sellerId, { $set: { accountStatus: "active" } });
      }
    }
    if (shouldSetDefault) {
      const defaultOrganization = await this.organizationRepository.setDefault(
        sellerId,
        organizationId,
        actor.userId || actor.sub || null,
      );
      return this.enrichOrganization(defaultOrganization);
    }

    if (updatedCanOperate && !updated.isDefault) {
      const sellerOrganizations = await this.organizationRepository.listBySeller(sellerId);
      const hasOtherApprovedDefault = sellerOrganizations.some((organization) =>
        String(organization.id) !== String(organizationId) &&
        organization.isDefault &&
        this.isOrganizationApprovedForBusiness(organization),
      );
      if (!hasOtherApprovedDefault) {
        const defaultOrganization = await this.organizationRepository.setDefault(
          sellerId,
          organizationId,
          actor.userId || actor.sub || null,
        );
        return this.enrichOrganization(defaultOrganization);
      }
    }
    return this.enrichOrganization(updated);
  }

  async publishOrganizationStatusUpdate(previous = {}, current = {}, actor = {}) {
    const statusFields = ["approvalStatus", "kycStatus", "bankVerificationStatus", "goLiveStatus"];
    const changedFields = statusFields.filter((field) => String(previous[field] || "") !== String(current[field] || ""));
    if (!changedFields.length) return;

    const status =
      current.approvalStatus === "rejected" ||
      current.kycStatus === "rejected" ||
      current.bankVerificationStatus === "rejected" ||
      current.goLiveStatus === "rejected"
        ? "rejected"
        : current.goLiveStatus === "live"
          ? "live"
          : current.approvalStatus || current.kycStatus || current.goLiveStatus;

    if (!["approved", "active", "live", "rejected"].includes(String(status || ""))) return;

    await eventPublisher.publish(
      makeEvent(
        DOMAIN_EVENTS.SELLER_ORGANIZATION_STATUS_UPDATED_V1,
        {
          sellerId: current.sellerId,
          organizationId: current.id,
          legalBusinessName: current.legalBusinessName || current.storeDisplayName || "",
          status,
          approvalStatus: current.approvalStatus,
          kycStatus: current.kycStatus,
          bankVerificationStatus: current.bankVerificationStatus,
          goLiveStatus: current.goLiveStatus,
          rejectionReason: current.rejectionReason || null,
          changedFields,
          updatedBy: actor.userId || actor.sub || null,
        },
        {
          source: "seller-organization-module",
          aggregateId: current.id,
        },
      ),
    );
  }

  async adminReview(sellerId, organizationId, payload = {}, actor = {}) {
    const status = payload.approvalStatus || payload.status;
    const hasRejection = status === "rejected" ||
      payload.kycStatus === "rejected" ||
      payload.bankVerificationStatus === "rejected" ||
      payload.goLiveStatus === "rejected";
    if (hasRejection && !payload.rejectionReason) {
      throw new AppError("Rejection reason is required when organization is rejected", 400);
    }
    const existing = await this.adminGet(sellerId, organizationId, actor);
    const isApprovalAttempt =
      ["approved", "active"].includes(status) ||
      payload.bankVerificationStatus === "verified" ||
      payload.goLiveStatus === "live";
    let repairPayload = {};
    if (isApprovalAttempt) {
      const [seller, kycDocuments] = await Promise.all([
        UserModel.findById(sellerId).select("sellerProfile").lean(),
        this.getSellerKycDocuments(sellerId),
      ]);
      const profile = seller?.sellerProfile || {};
      const documents = this.firstObjectWithValue(
        payload.documents,
        payload.kycDocuments,
        profile.documents,
        profile.kycDocuments,
        kycDocuments,
        existing.documents,
      );
      const billingAddress = this.firstObjectWithValue(
        payload.billingAddress,
        payload.businessAddress,
        profile.billingAddress,
        profile.businessAddress,
        profile.pickupAddress,
        existing.billingAddress,
        existing.pickupAddress,
      );
      repairPayload = {
        ...(this.hasObjectValue(documents) ? { documents: this.normalizeDocuments(documents) } : {}),
        ...(this.hasObjectValue(billingAddress)
          ? { billingAddress: this.normalizeAddress(billingAddress) }
          : {}),
        ...(!this.hasObjectValue(existing.bankDetails) && this.hasObjectValue(profile.bankDetails) ? { bankDetails: profile.bankDetails } : {}),
        ...(profile.legalBusinessName || profile.businessName
          ? { legalBusinessName: profile.legalBusinessName || profile.businessName }
          : {}),
        ...(profile.legalBusinessName || profile.businessName
          ? { storeDisplayName: profile.legalBusinessName || profile.businessName }
          : {}),
        ...(profile.businessType ? { businessType: profile.businessType } : {}),
        ...(profile.supportEmail ? { supportEmail: profile.supportEmail } : {}),
        ...(profile.supportPhone ? { supportPhone: profile.supportPhone } : {}),
        ...(!this.normalizeText(existing.gstin) && profile.gstNumber ? { gstin: profile.gstNumber } : {}),
        ...(!this.normalizeText(existing.pan) && profile.panNumber ? { pan: profile.panNumber } : {}),
        ...(!this.normalizeText(existing.aadhaarNumber) && profile.aadhaarNumber ? { aadhaarNumber: profile.aadhaarNumber } : {}),
        ...(!this.normalizeText(existing.dateOfBirth) && profile.dateOfBirth ? { dateOfBirth: profile.dateOfBirth } : {}),
      };
    }
    const reviewBase = this.mergeOrganizationPatch(existing, repairPayload);
    const stagePatch = this.buildStageReviewPatch(reviewBase, payload, actor);
    return this.adminUpdate(sellerId, organizationId, {
      ...repairPayload,
      ...stagePatch,
      ...(status && !stagePatch.approvalStatus ? { approvalStatus: status } : {}),
      ...(payload.rejectionReason !== undefined ? { rejectionReason: payload.rejectionReason || null } : {}),
      ...(payload.requiredChanges !== undefined ? { requiredChanges: payload.requiredChanges || [] } : {}),
      ...(payload.stepRejections !== undefined ? { stepRejections: payload.stepRejections || null } : {}),
      ...(status === "suspended" ? { suspendedAt: new Date() } : {}),
      ...(status && status !== "suspended" ? { suspendedAt: null } : {}),
      metadata: payload.metadata || {},
      notes: payload.notes || null,
    }, actor, { review: true });
  }
}

const sellerOrganizationService = new SellerOrganizationService();

module.exports = {
  SellerOrganizationService,
  sellerOrganizationService,
};
