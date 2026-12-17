const Joi = require("joi");
const { panPattern, gstPattern, aadhaarPattern } = require("../../../shared/validation/kyc");
const { KYC_STATUS, ORDER_STATUS } = require("../../../shared/domain/commerce-constants");
const { DELIVERY_STATUS } = require("../../delivery/models/delivery.model");
const {
  makeKycDocumentsSchema,
} = require("../../../shared/validation/document-upload");

const sellerKycDocumentKeys = [
  "panDocumentUrl",
  "gstCertificateUrl",
  "aadhaarFrontUrl",
  "aadhaarBackUrl",
  "bankProofUrl",
  "addressProofUrl",
  "udyogAadhaarDocumentUrl",
];

const organizationStatuses = ["draft", "pending_review", "resubmitted", "approved", "rejected", "suspended", "blocked", "active"];
const organizationKycStatuses = ["not_submitted", "submitted", "under_review", "verified", "rejected"];
const organizationBankStatuses = ["not_submitted", "submitted", "verified", "rejected"];
const organizationGoLiveStatuses = ["pending", "ready", "live", "blocked", "rejected"];
const personNamePattern = /^[A-Za-z][A-Za-z .'-]{1,119}$/;
const indianMobilePattern = /^[6-9]\d{9}$/;
const bankNamePattern = /^[A-Za-z][A-Za-z .&'-]{1,119}$/;
const branchNamePattern = /^[A-Za-z0-9][A-Za-z0-9 .,&'/-]{1,119}$/;
const businessNamePattern = /^[A-Za-z0-9][A-Za-z0-9 .,&'()/-]{1,179}$/;
const legalBusinessNamePattern = /^[A-Za-z][A-Za-z ]{1,179}$/;
const udyogAadhaarPattern = /^UDYAM-[A-Z0-9-]{1,14}$/;
const optionalUdyogAadhaarSchema = Joi.string()
  .uppercase()
  .empty("")
  .empty("UDYAM")
  .empty("UDYAM-")
  .pattern(udyogAadhaarPattern)
  .allow(null);
const ifscPattern = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const bankAccountPattern = /^[0-9]{9,18}$/;
const bankHolderNamePattern = /^[A-Za-z0-9][A-Za-z0-9 .,&'()/-]{1,179}$/;
const indianPostalCodePattern = /^[1-9][0-9]{5}$/;
const addressLinePattern = /^(?=.*\p{L})[\p{L}\p{N}][\p{L}\p{N} ,.'#()/\-]*$/u;
const optionalAddressLinePattern = /^(?=.*\p{L})[\p{L}\p{N} ,.'#()/\-]+$/u;

const sellerOrganizationAddressSchema = Joi.object({
  line1: Joi.string().allow("", null),
  line2: Joi.string().allow("", null),
  city: Joi.string().allow("", null),
  state: Joi.string().allow("", null),
  country: Joi.string().default("India"),
  postalCode: Joi.string().min(5).max(10).allow("", null),
});

const sellerOrganizationBankSchema = Joi.object({
  accountHolderName: Joi.string().trim().pattern(bankHolderNamePattern).allow("", null),
  accountNumber: Joi.string().pattern(bankAccountPattern).allow("", null),
  ifscCode: Joi.string().uppercase().pattern(ifscPattern).allow("", null),
  bankName: Joi.string().pattern(bankNamePattern).allow("", null),
  branchName: Joi.string().pattern(branchNamePattern).allow("", null),
});

const sellerOrganizationBodySchema = Joi.object({
  legalBusinessName: Joi.string().pattern(legalBusinessNamePattern).min(2).max(180),
  legalName: Joi.string().pattern(personNamePattern).min(2).max(180),
  storeDisplayName: Joi.string().pattern(businessNamePattern).min(2).max(180),
  displayName: Joi.string().pattern(businessNamePattern).min(2).max(180),
  businessName: Joi.string().pattern(businessNamePattern).min(2).max(180),
  businessType: Joi.string().valid("individual", "proprietorship", "partnership", "private_limited", "llp", "public_limited").allow("", null),
  description: Joi.string().max(2000).allow("", null),
  supportEmail: Joi.string().email(),
  supportPhone: Joi.string().pattern(indianMobilePattern),
  registrationNumber: Joi.string().max(128).allow("", null),
  udyogAadhaarNumber: optionalUdyogAadhaarSchema,
  aadhaarNumber: Joi.string().pattern(aadhaarPattern).allow("", null),
  dateOfBirth: Joi.date().iso().allow("", null),
  businessWebsite: Joi.string().uri().max(2048).allow("", null),
  primaryContactName: Joi.string().pattern(personNamePattern).min(2).max(180),
  gstin: Joi.string().uppercase().pattern(gstPattern).allow("", null),
  gstNumber: Joi.string().uppercase().pattern(gstPattern).allow("", null),
  pan: Joi.string().pattern(panPattern).allow("", null),
  panNumber: Joi.string().pattern(panPattern).allow("", null),
  documents: makeKycDocumentsSchema(sellerKycDocumentKeys),
  kycDocuments: makeKycDocumentsSchema(sellerKycDocumentKeys),
  bankDetails: sellerOrganizationBankSchema.default({}),
  billingAddress: sellerOrganizationAddressSchema.default({}),
  businessAddress: sellerOrganizationAddressSchema.default({}),
  pickupAddress: sellerOrganizationAddressSchema.default({}),
  returnAddress: sellerOrganizationAddressSchema.default({}),
  taxSettings: Joi.object().default({}),
  invoiceSettings: Joi.object().default({}),
  payoutSettings: Joi.object().default({}),
  complianceSettings: Joi.object().default({}),
  metadata: Joi.object({
    udyogAadhaarNumber: optionalUdyogAadhaarSchema,
  }).unknown(true).default({}),
  isDefault: Joi.boolean(),
});

const createSellerOrganizationSchema = Joi.object({
  body: sellerOrganizationBodySchema
    .fork([
      "legalBusinessName",
      "businessType",
      "supportEmail",
      "supportPhone",
      "gstin",
      "pan",
      "aadhaarNumber",
      "dateOfBirth",
      "documents",
      "bankDetails",
      "billingAddress",
      "pickupAddress",
    ], (schema) => schema.required())
    .required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const updateSellerOrganizationSchema = Joi.object({
  body: sellerOrganizationBodySchema.prefs({ noDefaults: true }).min(1).required(),
  query: Joi.object({}).required(),
  params: Joi.object({
    organizationId: Joi.string().guid({ version: "uuidv4" }).required(),
  }).required(),
});

const sellerOrganizationParamSchema = Joi.object({
  body: Joi.object({}).required(),
  query: Joi.object({}).required(),
  params: Joi.object({
    organizationId: Joi.string().guid({ version: "uuidv4" }).required(),
  }).required(),
});

const listSellerOrganizationsSchema = Joi.object({
  body: Joi.object({}).required(),
  query: Joi.object({
    q: Joi.string().allow(""),
    approvalStatus: Joi.string().valid(...organizationStatuses),
    kycStatus: Joi.string().valid(...organizationKycStatuses),
    bankVerificationStatus: Joi.string().valid(...organizationBankStatuses),
    goLiveStatus: Joi.string().valid(...organizationGoLiveStatuses),
    organizationId: Joi.string().guid({ version: "uuidv4" }).allow("", null),
    sellerId: Joi.string().allow("", null),
    limit: Joi.number().integer().min(1).max(200),
    offset: Joi.number().integer().min(0),
  }).required(),
  params: Joi.object({}).required(),
});

const adminListSellerOrganizationsSchema = Joi.object({
  body: Joi.object({}).required(),
  query: listSellerOrganizationsSchema.extract("query"),
  params: Joi.object({
    sellerId: Joi.string().required(),
  }).required(),
});

const adminListAllSellerOrganizationsSchema = Joi.object({
  body: Joi.object({}).required(),
  query: listSellerOrganizationsSchema.extract("query"),
  params: Joi.object({}).required(),
});

const adminCreateSellerOrganizationSchema = Joi.object({
  body: sellerOrganizationBodySchema
    .keys({
      approvalStatus: Joi.string().valid(...organizationStatuses),
      kycStatus: Joi.string().valid(...organizationKycStatuses),
      bankVerificationStatus: Joi.string().valid(...organizationBankStatuses),
      goLiveStatus: Joi.string().valid(...organizationGoLiveStatuses),
      rejectionReason: Joi.string().max(2000).allow("", null),
      requiredChanges: Joi.array().items(Joi.string().max(200)).default([]),
    })
    .fork([
      "legalBusinessName",
      "businessType",
      "supportEmail",
      "supportPhone",
      "gstin",
      "pan",
      "aadhaarNumber",
      "dateOfBirth",
      "documents",
      "bankDetails",
      "billingAddress",
      "pickupAddress",
    ], (schema) => schema.required())
    .required(),
  query: Joi.object({}).required(),
  params: Joi.object({
    sellerId: Joi.string().required(),
  }).required(),
});

const adminSellerOrganizationParamSchema = Joi.object({
  body: Joi.object({}).default({}),
  query: Joi.object({}).required(),
  params: Joi.object({
    sellerId: Joi.string().required(),
    organizationId: Joi.string().guid({ version: "uuidv4" }).required(),
  }).required(),
});

const adminUpdateSellerOrganizationSchema = Joi.object({
  body: sellerOrganizationBodySchema.keys({
    approvalStatus: Joi.string().valid(...organizationStatuses),
    kycStatus: Joi.string().valid(...organizationKycStatuses),
    bankVerificationStatus: Joi.string().valid(...organizationBankStatuses),
    goLiveStatus: Joi.string().valid(...organizationGoLiveStatuses),
    suspendedAt: Joi.date().allow(null),
    rejectionReason: Joi.string().max(2000).allow("", null),
    requiredChanges: Joi.array().items(Joi.string().max(200)).default([]),
  }).min(1).required(),
  query: Joi.object({}).required(),
  params: Joi.object({
    sellerId: Joi.string().required(),
    organizationId: Joi.string().guid({ version: "uuidv4" }).required(),
  }).required(),
});

const adminReviewSellerOrganizationSchema = Joi.object({
  body: Joi.object({
    approvalStatus: Joi.string().valid(...organizationStatuses),
    status: Joi.string().valid(...organizationStatuses),
    kycStatus: Joi.string().valid(...organizationKycStatuses),
    bankVerificationStatus: Joi.string().valid(...organizationBankStatuses),
    goLiveStatus: Joi.string().valid(...organizationGoLiveStatuses),
    rejectionReason: Joi.string().max(2000).allow("", null),
    requiredChanges: Joi.array().items(Joi.string().max(200)).default([]),
    stepRejections: Joi.object({
      kyc: Joi.string().max(500).allow("", null),
      gst: Joi.string().max(500).allow("", null),
      bank: Joi.string().max(500).allow("", null),
      address: Joi.string().max(500).allow("", null),
      documents: Joi.string().max(500).allow("", null),
    }).allow(null).default(null),
    notes: Joi.string().allow("", null),
    metadata: Joi.object({
      udyogAadhaarNumber: optionalUdyogAadhaarSchema,
    }).unknown(true).default({}),
  }).or("approvalStatus", "status", "kycStatus", "bankVerificationStatus", "goLiveStatus").required(),
  query: Joi.object({}).required(),
  params: Joi.object({
    sellerId: Joi.string().required(),
    organizationId: Joi.string().guid({ version: "uuidv4" }).required(),
  }).required(),
});

const submitKycSchema = Joi.object({
  body: Joi.object({
    panNumber: Joi.string().pattern(panPattern).required(),
    gstNumber: Joi.string().uppercase().pattern(gstPattern).allow("", null),
    aadhaarNumber: Joi.string().pattern(aadhaarPattern).allow("", null),
    legalName: Joi.string().pattern(personNamePattern).min(2).max(120).required(),
    businessType: Joi.string().valid("individual", "proprietorship", "partnership", "private_limited"),
    dateOfBirth: Joi.date().iso().allow("", null),
    documents: makeKycDocumentsSchema(sellerKycDocumentKeys, { allowDocumentIds: true }),
    bankDetails: sellerOrganizationBankSchema.default({}),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const sendAadhaarOtpSchema = Joi.object({
  body: Joi.object({
    aadhaarNumber: Joi.string().pattern(aadhaarPattern).required(),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const precheckAadhaarSchema = Joi.object({
  body: Joi.object({
    aadhaarNumber: Joi.string().pattern(aadhaarPattern).required(),
    reference_id: Joi.string().allow("", null),
    referenceId: Joi.string().allow("", null),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const verifyAadhaarOtpSchema = Joi.object({
  body: Joi.object({
    reference_id: Joi.string().required(),
    otp: Joi.string().pattern(/^[0-9]{4,8}$/).required(),
    aadhaarNumber: Joi.string().pattern(aadhaarPattern).allow("", null),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const verifyPanSchema = Joi.object({
  body: Joi.object({
    panNumber: Joi.string().pattern(panPattern).required(),
    legalName: Joi.string().pattern(personNamePattern).min(2).max(120).required(),
    dateOfBirth: Joi.date().iso().allow("", null),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const precheckPanSchema = Joi.object({
  body: Joi.object({
    panNumber: Joi.string().pattern(panPattern).required(),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const uploadSellerKycDocumentsSchema = Joi.object({
  body: Joi.object({
    documents: makeKycDocumentsSchema(sellerKycDocumentKeys).min(1).required(),
    identity: Joi.object({
      panNumber: Joi.string().uppercase().pattern(panPattern).allow(''),
      aadhaarNumber: Joi.string().pattern(aadhaarPattern).allow(''),
    }),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const reviewSellerKycSchema = Joi.object({
  body: Joi.object({
    verificationStatus: Joi.string()
      .valid(KYC_STATUS.UNDER_REVIEW, KYC_STATUS.VERIFIED, KYC_STATUS.REJECTED)
      .required(),
    rejectionReason: Joi.string().allow("", null),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({
    sellerId: Joi.string().required(),
  }).required(),
});

const updateSellerProfileSchema = Joi.object({
  body: Joi.object({
    organizationId: Joi.string().guid({ version: "uuidv4" }),
    submitOnboarding: Joi.boolean(),
    displayName: Joi.string().pattern(businessNamePattern).min(2).max(120).allow("", null),
    businessName: Joi.string().pattern(businessNamePattern).min(2).max(160).allow("", null),
    legalBusinessName: Joi.string().pattern(legalBusinessNamePattern).min(2).max(160).required(),
    description: Joi.string().max(2000).allow("", null),
    supportEmail: Joi.string().email().required(),
    supportPhone: Joi.string().pattern(indianMobilePattern).required(),
    businessType: Joi.string().valid("individual", "proprietorship", "partnership", "private_limited", "llp", "public_limited").allow("", null),
    registrationNumber: Joi.string().allow("", null),
    gstNumber: Joi.string().uppercase().pattern(gstPattern).allow("", null),
    panNumber: Joi.string().pattern(panPattern).allow("", null),
    aadhaarNumber: Joi.string().pattern(aadhaarPattern).allow("", null),
    dateOfBirth: Joi.date().iso().allow("", null),
    businessWebsite: Joi.string().uri().max(2048).allow("", null),
    primaryContactName: Joi.string().pattern(personNamePattern).max(120).allow("", null),
    bankDetails: sellerOrganizationBankSchema.default({}),
    businessAddress: Joi.object({
      line1: Joi.string().trim().min(5).max(120).pattern(addressLinePattern).allow("", null),
      line2: Joi.string().trim().max(120).pattern(optionalAddressLinePattern).allow("", null),
      city: Joi.string().allow("", null),
      state: Joi.string().allow("", null),
      country: Joi.string().default("India"),
      postalCode: Joi.string().pattern(indianPostalCodePattern).allow("", null),
    }).default({}),
    billingAddress: Joi.object({
      line1: Joi.string().allow("", null),
      line2: Joi.string().allow("", null),
      city: Joi.string().allow("", null),
      state: Joi.string().allow("", null),
      country: Joi.string().default("India"),
      postalCode: Joi.string().min(5).max(10).allow("", null),
    }).default({}),
    pickupAddress: Joi.object({
      line1: Joi.string().trim().min(5).max(120).pattern(addressLinePattern).required(),
      line2: Joi.string().trim().max(120).pattern(optionalAddressLinePattern).allow("", null),
      city: Joi.string().required(),
      state: Joi.string().required(),
      country: Joi.string().default("India"),
      postalCode: Joi.string().pattern(indianPostalCodePattern).required(),
    }).required(),
    returnAddress: Joi.object({
      line1: Joi.string().allow("", null),
      line2: Joi.string().allow("", null),
      city: Joi.string().allow("", null),
      state: Joi.string().allow("", null),
      country: Joi.string().default("India"),
      postalCode: Joi.string().min(5).max(10).allow("", null),
    }).default({}),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const updateSellerSettingsSchema = Joi.object({
  body: Joi.object({
    autoAcceptOrders: Joi.boolean(),
    handlingTimeHours: Joi.number().integer().min(1).max(168),
    ndrResponseHours: Joi.number().integer().min(1).max(72),
    shippingModes: Joi.array().items(Joi.string().valid("standard", "express", "same_day", "hyperlocal")),
    payoutSchedule: Joi.string().valid("daily", "weekly", "biweekly", "monthly"),
  })
    .min(1)
    .required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const sellerChargeSettingsBodySchema = Joi.object({
  delivery: Joi.object({
    mode: Joi.string().valid("none", "flat", "free_over_amount", "product", "order", "region", "rule_based"),
    chargeAmount: Joi.number().min(0),
    freeDeliveryMinOrderAmount: Joi.number().min(0).allow(null),
    serviceabilityMode: Joi.string().valid("all_pincodes", "allowlist", "regions", "disabled"),
    allowPincodes: Joi.alternatives().try(
      Joi.array().items(Joi.string().trim()),
      Joi.string().allow("", null),
    ),
    regions: Joi.alternatives().try(
      Joi.array().items(Joi.string().trim()),
      Joi.string().allow("", null),
    ),
    productRules: Joi.array().items(Joi.object().unknown(true)),
    orderRules: Joi.array().items(Joi.object().unknown(true)),
    regionRules: Joi.array().items(Joi.object().unknown(true)),
    estimatedDaysMin: Joi.number().integer().min(0).allow(null),
    estimatedDaysMax: Joi.number().integer().min(0).allow(null),
    shippingPartner: Joi.string().max(160).allow("", null),
    shippingMethod: Joi.string().max(80).allow("", null),
    handlingCharge: Joi.number().min(0),
    notes: Joi.string().max(1000).allow("", null),
  }),
  metadata: Joi.object(),
}).min(1);

const updateSellerChargeSettingsSchema = Joi.object({
  body: sellerChargeSettingsBodySchema.required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const updateSellerAddressSchema = Joi.object({
  body: Joi.object({
    line1: Joi.string().required(),
    line2: Joi.string().allow("", null),
    city: Joi.string().required(),
    state: Joi.string().required(),
    country: Joi.string().default("India"),
    postalCode: Joi.string().min(5).max(10).required(),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const updateSellerBankSchema = Joi.object({
  body: Joi.object({
    accountHolderName: Joi.string().trim().pattern(bankHolderNamePattern).required(),
    accountNumber: Joi.string().trim().pattern(bankAccountPattern).invalid("000000000", "0000000000").required(),
    ifscCode: Joi.string().uppercase().pattern(ifscPattern).required(),
    bankName: Joi.string().pattern(bankNamePattern).required(),
    branchName: Joi.string().allow("", null),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const verifySellerBankSchema = Joi.object({
  body: Joi.object({
    organizationId: Joi.string().guid({ version: "uuidv4" }),
    accountNumberConfirmation: Joi.string().pattern(bankAccountPattern).required(),
  }).required(),
  query: Joi.object({}).required(), params: Joi.object({}).required(),
});
const manualSellerBankSchema = Joi.object({
  body: Joi.object({ organizationId: Joi.string().guid({ version: "uuidv4" }), bankDetails: sellerOrganizationBankSchema,
    bankProofUrl: Joi.string().uri({ scheme: ["http", "https"] }).allow("", null), }).required(),
  query: Joi.object({}).required(), params: Joi.object({}).required(),
});
const sellerBankStatusSchema = Joi.object({
  body: Joi.object({ organizationId: Joi.string().guid({ version: "uuidv4" }), bankDetails: sellerOrganizationBankSchema }).required(),
  query: Joi.object({}).required(), params: Joi.object({}).required(),
});
const reviewSellerBankSchema = Joi.object({
  body: Joi.object({ organizationId: Joi.string().guid({ version: "uuidv4" }).required(),
    validationId: Joi.string().pattern(/^fav_[a-zA-Z0-9]+$/),
    contactId: Joi.string().pattern(/^cont_[a-zA-Z0-9]+$/).when("action", { is: "recover_contact", then: Joi.required() }),
    fundAccountId: Joi.string().pattern(/^fa_[a-zA-Z0-9]+$/).when("action", { is: "recover_fund_account", then: Joi.required() }),
    // Live provider sync/name-review/recovery actions are temporarily disabled.
    // action: Joi.string().valid("sync", "approve_name_mismatch", "manual_approve", "recover_contact", "recover_fund_account", "reset_attempts").required(),
    action: Joi.string().valid("manual_approve").required(),
    note: Joi.string().trim().min(10).max(2000).when("action", { is: Joi.valid("approve_name_mismatch", "manual_approve", "recover_contact", "recover_fund_account", "reset_attempts"), then: Joi.required() }),
  }).required(),
  query: Joi.object({}).required(), params: Joi.object({ sellerId: Joi.string().required() }).required(),
});

const updateSellerMoreInfoSchema = Joi.object({
  body: Joi.object({
    description: Joi.string().max(2000).allow("", null),
    businessWebsite: Joi.string().uri().max(2048).allow("", null),
    primaryContactName: Joi.string().max(120).allow("", null),
    registrationNumber: Joi.string().allow("", null),
    supportEmail: Joi.string().email(),
    supportPhone: Joi.string().pattern(indianMobilePattern),
  })
    .min(1)
    .required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const sellerDashboardSchema = Joi.object({
  body: Joi.object({}).required(),
  query: Joi.object({
    fromDate: Joi.date().iso(),
    toDate: Joi.date().iso(),
    granularity: Joi.string().valid("hour", "day", "week", "month"),
    organizationId: Joi.string().guid({ version: "uuidv4" }),
  }).required(),
  params: Joi.object({}).required(),
});

const sellerWebStatusSchema = Joi.object({
  body: Joi.object({}).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const sellerTrackingSchema = Joi.object({
  body: Joi.object({}).required(),
  query: Joi.object({
    status: Joi.string().valid(...Object.values(ORDER_STATUS)),
    deliveryStatus: Joi.string().valid(...Object.values(DELIVERY_STATUS), "not_created"),
    organizationId: Joi.string().guid({ version: "uuidv4" }),
    fromDate: Joi.date().iso(),
    toDate: Joi.date().iso(),
    limit: Joi.number().integer().min(1).max(100).default(20),
    offset: Joi.number().integer().min(0).default(0),
  }).required(),
  params: Joi.object({}).required(),
});

const sellerTrackingOrderSchema = Joi.object({
  body: Joi.object({}).required(),
  query: Joi.object({}).required(),
  params: Joi.object({
    orderId: Joi.string().required(),
  }).required(),
});

const permissionActions = [
  "view",
  "create",
  "add",
  "edit",
  "update",
  "delete",
  "approve",
  "approval",
  "reject",
  "assign",
  "export",
  "import",
  "status_change",
  "status",
  "restore",
  "bulk_action",
  "adjust",
  "action",
];

const modulePermissionSchema = Joi.array().items(
  Joi.object({
    module: Joi.string().required(),
    actions: Joi.array()
      .items(Joi.string().valid(...permissionActions))
      .min(1)
      .required(),
  }),
);

const listSellerAccessModulesSchema = Joi.object({
  body: Joi.object({}).required(),
  query: Joi.object({
    role: Joi.string().valid("seller", "seller-admin", "seller-sub-admin").default("seller-sub-admin"),
    roleId: Joi.string().guid({ version: "uuidv4" }),
    roleSlug: Joi.string().trim().min(2).max(128),
    userId: Joi.string().trim(),
    active: Joi.boolean().default(true),
    includePermissions: Joi.boolean().default(true),
  })
    .oxor("roleId", "roleSlug")
    .required(),
  params: Joi.object({}).required(),
});

const createSellerSubAdminSchema = Joi.object({
  body: Joi.object({
    email: Joi.string().email().required(),
    phone: Joi.string().allow("", null),
    password: Joi.string().min(8).required(),
    profile: Joi.object({
      firstName: Joi.string().required(),
      lastName: Joi.string().allow("", null),
    }).required(),
    role: Joi.string().valid("seller-admin", "seller-sub-admin"),
    allowedModules: Joi.array().items(Joi.string()).min(1).required(),
    modulePermissions: modulePermissionSchema,
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const listSellerSubAdminsSchema = Joi.object({
  body: Joi.object({}).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const updateSellerSubAdminModulesSchema = Joi.object({
  body: Joi.object({
    allowedModules: Joi.array().items(Joi.string()).required(),
    modulePermissions: modulePermissionSchema,
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({
    userId: Joi.string().required(),
  }).required(),
});

const updateSellerSubAdminStatusSchema = Joi.object({
  body: Joi.object({
    accountStatus: Joi.string().valid("active", "suspended").required(),
    status: Joi.string().valid("active", "suspended"),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({
    userId: Joi.string().required(),
  }).required(),
});

const sellerSubAdminParamSchema = Joi.object({
  body: Joi.object({}).required(),
  query: Joi.object({}).required(),
  params: Joi.object({
    userId: Joi.string().required(),
  }).required(),
});

module.exports = {
  submitKycSchema,
  precheckAadhaarSchema,
  sendAadhaarOtpSchema,
  verifyAadhaarOtpSchema,
  verifyPanSchema,
  precheckPanSchema,
  uploadSellerKycDocumentsSchema,
  reviewSellerKycSchema,
  updateSellerProfileSchema,
  updateSellerSettingsSchema,
  updateSellerChargeSettingsSchema,
  updateSellerAddressSchema,
  updateSellerBankSchema,
  verifySellerBankSchema,
  manualSellerBankSchema,
  sellerBankStatusSchema,
  reviewSellerBankSchema,
  updateSellerMoreInfoSchema,
  sellerDashboardSchema,
  sellerWebStatusSchema,
  sellerTrackingSchema,
  sellerTrackingOrderSchema,
  listSellerAccessModulesSchema,
  createSellerSubAdminSchema,
  listSellerSubAdminsSchema,
  updateSellerSubAdminModulesSchema,
  updateSellerSubAdminStatusSchema,
  sellerSubAdminParamSchema,
  createSellerOrganizationSchema,
  updateSellerOrganizationSchema,
  sellerOrganizationParamSchema,
  listSellerOrganizationsSchema,
  adminListAllSellerOrganizationsSchema,
  adminListSellerOrganizationsSchema,
  adminCreateSellerOrganizationSchema,
  adminSellerOrganizationParamSchema,
  adminUpdateSellerOrganizationSchema,
  adminReviewSellerOrganizationSchema,
};
