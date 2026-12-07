const Joi = require("joi");

const CUSTOMER_QUERY_CATEGORIES = [
  "DELIVERY_ISSUE",
  "ORDER_ISSUE",
  "PAYMENT_ISSUE",
  "REFUND_RETURN_ISSUE",
  "PRODUCT_ISSUE",
  "ACCOUNT_ISSUE",
  "OTHER",
];

const SELLER_QUERY_CATEGORIES = [
  "ONBOARDING_ISSUE",
  "ORDER_ISSUE",
  "PRODUCT_LISTING_ISSUE",
  "PAYMENT_SETTLEMENT_ISSUE",
  "COMMISSION_FEE_ISSUE",
  "STORE_KYC_ISSUE",
  "DELIVERY_SHIPPING_ISSUE",
  "OTHER",
];

const SUPPORT_QUERY_STATUSES = [
  "pending",
  "in_progress",
  "resolved",
  "closed",
];

const allCategories = Array.from(
  new Set([...CUSTOMER_QUERY_CATEGORIES, ...SELLER_QUERY_CATEGORIES]),
);

const queryIdParam = Joi.object({
  queryId: Joi.string().trim().min(4).max(60).required(),
});

const createSupportQuerySchema = Joi.object({
  body: Joi.object({
    category: Joi.string().trim().uppercase().valid(...allCategories).required(),
    otherCategory: Joi.string().trim().max(100).allow("", null),
    orderNumber: Joi.string().trim().max(80).allow("", null),
    product: Joi.string().trim().max(160).allow("", null),
    subject: Joi.string().trim().min(5).max(220).required(),
    message: Joi.string().trim().min(10).max(5000).required(),
    attachmentUrls: Joi.array().items(Joi.string().uri().max(1000)).max(10).default([]),
    metadata: Joi.object().default({}),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const createPublicSupportQuerySchema = Joi.object({
  body: Joi.object({
    name: Joi.string().trim().min(2).max(80).required(),
    email: Joi.string().email().max(254).required(),
    phone: Joi.string().trim().pattern(/^[0-9]{10}$/).required(),
    subject: Joi.string().trim().min(5).max(220).required(),
    message: Joi.string().trim().min(10).max(5000).required(),
    inquiryType: Joi.string().trim().valid("General Inquiry").required(),
    metadata: Joi.object().default({}),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const replySupportQuerySchema = Joi.object({
  body: Joi.object({
    message: Joi.string().trim().min(1).max(5000).required(),
  }).required(),
  query: Joi.object({}).required(),
  params: queryIdParam.required(),
});

const listMySupportQueriesSchema = Joi.object({
  body: Joi.object({}).required(),
  query: Joi.object({
    status: Joi.string().valid(...SUPPORT_QUERY_STATUSES),
    category: Joi.string().trim().uppercase().valid(...allCategories),
    search: Joi.string().trim().max(128),
    fromDate: Joi.date().iso(),
    toDate: Joi.date().iso(),
    limit: Joi.number().integer().min(1).max(100).default(20),
    offset: Joi.number().integer().min(0).default(0),
  }).default({}),
  params: Joi.object({}).required(),
});

const supportQueryParamSchema = Joi.object({
  body: Joi.object({}).required(),
  query: Joi.object({}).required(),
  params: queryIdParam.required(),
});

const adminListSupportQueriesSchema = Joi.object({
  body: Joi.object({}).required(),
  query: Joi.object({
    user_type: Joi.string().valid("customer", "seller", "public").required(),
    status: Joi.string().valid(...SUPPORT_QUERY_STATUSES),
    category: Joi.string().trim().uppercase().valid(...allCategories),
    search: Joi.string().trim().max(128),
    // Keep the original ISO string so the repository can expand date-only
    // toDate values to the end of that day.
    fromDate: Joi.date().iso().raw(),
    toDate: Joi.date().iso().raw(),
    limit: Joi.number().integer().min(1).max(200).default(20),
    offset: Joi.number().integer().min(0).default(0),
  }).required(),
  params: Joi.object({}).required(),
});

const adminSupportQueryParamSchema = supportQueryParamSchema;

const updateSupportQueryStatusSchema = Joi.object({
  body: Joi.object({
    status: Joi.string().valid(...SUPPORT_QUERY_STATUSES).required(),
    adminNotes: Joi.string().trim().max(2000).allow("", null),
  }).required(),
  query: Joi.object({}).required(),
  params: queryIdParam.required(),
});

const bulkDeleteSupportQueriesSchema = Joi.object({
  body: Joi.object({
    queryIds: Joi.array()
      .items(Joi.string().trim().min(4).max(60).required())
      .min(1)
      .max(200)
      .required(),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

const aiSupportChatSchema = Joi.object({
  body: Joi.object({
    message: Joi.string().trim().min(1).max(2000).required(),
    history: Joi.array()
      .items(
        Joi.object({
          role: Joi.string().valid("user", "model", "assistant", "system").required(),
          content: Joi.string().trim().max(4000).allow(""),
          text: Joi.string().trim().max(4000).allow(""),
        }),
      )
      .max(20)
      .default([]),
  }).required(),
  query: Joi.object({}).required(),
  params: Joi.object({}).required(),
});

module.exports = {
  CUSTOMER_QUERY_CATEGORIES,
  SELLER_QUERY_CATEGORIES,
  SUPPORT_QUERY_STATUSES,
  createSupportQuerySchema,
  createPublicSupportQuerySchema,
  replySupportQuerySchema,
  listMySupportQueriesSchema,
  supportQueryParamSchema,
  adminListSupportQueriesSchema,
  adminSupportQueryParamSchema,
  updateSupportQueryStatusSchema,
  bulkDeleteSupportQueriesSchema,
  aiSupportChatSchema,
};
