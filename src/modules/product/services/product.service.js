const { buildProductTextQuery } = require("../../../shared/search/product-text-query");
const { mongoSearchFacetPipeline, colorRuntime, colorFacets } = require("../../../shared/search/search-light-facets");
const { resolveCategorySearchScope } = require("../../../shared/search/category-search-scope");
const { projectDealVariant } = require("../../deal/services/deal-variant");
const {
  productMedia,
  deleteUnreferencedMedia,
} = require("../../../shared/storage/media-cleanup");
const slugify = require("slugify");
const { AUTO_SKU, generateSku, assignGeneratedSku, regenerateSku } = require("./sku-policy");
const { getPage } = require("../../../shared/tools/page");
const {
  decodeProductRouteToken,
} = require("../../../shared/tools/route-token");
const { ProductRepository } = require("../repositories/product.repository");
const { ProductModel } = require("../models/product.model");
const {
  CategoryTreeModel,
} = require("../../platform/models/category-tree.model");
const {
  elasticsearchClient,
  isElasticsearchEnabled,
} = require("../../../shared/search/elasticsearch-client");
const { remember, forget } = require("../../../shared/tools/cache");
const { AppError } = require("../../../shared/errors/app-error");
const { mongoose } = require("../../../infrastructure/mongo/mongo-client");
const {
  InventoryService,
} = require("../../inventory/services/inventory.service");
const {
  PRODUCT_STATUS,
  PRODUCT_APPROVAL_STATUS,
  PRODUCT_TYPE,
  PRODUCT_VISIBILITY,
  PRODUCT_REVISION_STATUS,
  PRODUCT_REVISION_WORKFLOW_STATUS,
} = require("../../../shared/domain/commerce-constants");
const {
  applyPublicProductFilter,
  buildPublicSearchFilters,
  isPublicProduct,
} = require("../../../shared/catalog/public-product-filter");
const {
  buildProductSearchDocument,
  hydrateLatestSearchProducts,
} = require("../../../shared/search/product-search-document");
const { logger } = require("../../../shared/logger/logger");
const {
  PlatformRepository,
} = require("../../platform/repositories/platform.repository");
const { PlatformService } = require("../../platform/services/platform.service");
const {
  OrderRepository,
} = require("../../order/repositories/order.repository");
const { DealRepository } = require("../../deal/repositories/deal.repository");
const { WarehouseModel } = require("../../inventory/models/warehouse.model");
const { UserModel } = require("../../user/models/user.model");
const {
  sellerOrganizationService,
} = require("../../seller/services/seller-organization.service");
const {
  AdminCountryModel,
  AdminStateModel,
  AdminCityModel,
} = require("../../admin/models/common-management.model");
const {
  ShippingProfilesService,
} = require("../../delivery/services/shipping-profiles.service");
const { makeEvent } = require("../../../contracts/events/event");
const { DOMAIN_EVENTS } = require("../../../contracts/events/domain-events");
const {
  eventPublisher,
} = require("../../../infrastructure/events/event-publisher");

// Temporarily disabled: sellers should update approved products directly.
// Set to true when the product-revision approval workflow is reintroduced.
const PRODUCT_REVISIONS_ENABLED = false;
const normalizeHttpUrl = (value) => {
  try {
    const url = new URL(String(value || "").trim());
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
};
const countDecimalPlaces = (value) => {
  const text = String(value ?? "").trim().toLowerCase();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/.test(text)) {
    return Number.POSITIVE_INFINITY;
  }
  const [coefficient, exponentText = "0"] = text.split("e");
  const fractionalDigits = coefficient.split(".")[1]?.length || 0;
  return Math.max(0, fractionalDigits - Number(exponentText));
};

// A seller is a user account; the organization is the seller's business/store.
// Keep these identities separate anywhere product responses expose sellerName.
const sellerAccountDisplayName = (seller) => {
  if (!seller) return null;

  const profileName = [seller.profile?.firstName, seller.profile?.lastName]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .join(" ");

  return (
    profileName ||
    seller.email ||
    seller.sellerProfile?.displayName ||
    seller.sellerProfile?.legalBusinessName ||
    seller.sellerProfile?.businessName ||
    null
  );
};

const SELLER_BLOCKED_COMPLIANCE_FIELDS = [
  "gstRate",
  "cessRate",
  "taxType",
  "taxClass",
  "taxClassId",
  "taxRuleId",
  "platformFee",
  "platformFeeAmount",
  "platformFeeRate",
  "platformFeeConfigId",
  "commissionRate",
  "commissionPercent",
  "commissionAmount",
  "commissionRuleId",
  "settlementRuleId",
  "sellerTier",
];

const buildRevisionPendingConditions = ({
  pendingRevisionProductIds = [],
  latestPendingRevisionProductIds = [],
} = {}) => {
  const pendingIds = [
    ...new Set(
      [...pendingRevisionProductIds, ...latestPendingRevisionProductIds]
        .filter(Boolean)
        .map(String),
    ),
  ];

  return [
    { revisionStatus: PRODUCT_REVISION_WORKFLOW_STATUS.CHANGE_PENDING },
    { pendingRevisionId: { $exists: true, $nin: [null, ""] } },
    ...(pendingIds.length ? [{ _id: { $in: pendingIds } }] : []),
  ];
};

const normalizeRevisionWorkflowStatus = (value = "") => {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!normalized || normalized === "all") return "";
  const withoutPrefix = normalized.startsWith("workflow:")
    ? normalized.replace(/^workflow:/, "")
    : normalized;
  return Object.values(PRODUCT_REVISION_WORKFLOW_STATUS).includes(withoutPrefix)
    ? withoutPrefix
    : "";
};

const buildRevisionStatusFilter = ({
  revisionStatus,
  pendingRevisionProductIds = [],
  latestPendingRevisionProductIds = [],
} = {}) => {
  const normalizedStatus = normalizeRevisionWorkflowStatus(revisionStatus);
  if (!normalizedStatus) return {};

  const pendingConditions = buildRevisionPendingConditions({
    pendingRevisionProductIds,
    latestPendingRevisionProductIds,
  });

  return normalizedStatus === PRODUCT_REVISION_WORKFLOW_STATUS.CHANGE_PENDING
    ? { $or: pendingConditions }
    : { $nor: pendingConditions };
};

const PRODUCT_LIST_PROJECTION = {
  sellerId: 1,
  organizationId: 1,
  storeId: 1,
  warehouseId: 1,
  organizationSnapshot: 1,
  title: 1,
  slug: 1,
  description: 1,
  shortDescription: 1,
  categoryId: 1,
  category: 1,
  brand: 1,
  productFamilyCode: 1,
  tags: 1,
  price: 1,
  mrp: 1,
  salePrice: 1,
  currency: 1,
  gstRate: 1,
  gstInclusive: 1,
  hsnCode: 1,
  sku: 1,
  color: 1,
  attributes: 1,
  specifications: 1,
  images: 1,
  videos: 1,
  stock: 1,
  reservedStock: 1,
  inventorySettings: 1,
  dimensions: 1,
  weight: 1,
  weightUnit: 1,
  warranty: 1,
  "shipping.codAvailable": 1,
  "shipping.freeShipping": 1,
  "shipping.shippingCharge": 1,
  "shipping.additionalCost": 1,
  "shipping.shippingMethod": 1,
  "shipping.shippingClass": 1,
  "shipping.expressDelivery": 1,
  commonImages: 1,
  "shipping.express_delivery": 1,
  "shipping.isExpress": 1,
  "shipping.estimatedDaysMin": 1,
  "shipping.estimatedDaysMax": 1,
  "shipping.processingDays": 1,
  origin: 1,
  options: 1,
  defaultVariantId: 1,
  status: 1,
  approvalStatus: 1,
  approvedAt: 1,
  visibility: 1,
  productType: 1,
  rating: 1,
  reviewCount: 1,
  analytics: 1,
  "metadata.featured": 1,
  "metadata.codAvailable": 1,
  "metadata.isDealProduct": 1,
  "metadata.dealBadge": 1,
  "metadata.dealSource": 1,
  revisionStatus: 1,
  pendingRevisionId: 1,
  createdAt: 1,
  updatedAt: 1,
};

// Public grids only need enough data to render a ProductCard and perform the
// add-to-cart/wishlist action. Detail, compliance and admin fields stay on the
// dedicated product-detail endpoint.
const PRODUCT_CARD_PROJECTION = {
  title: 1,
  slug: 1,
  shortDescription: 1,
  category: 1,
  categoryId: 1,
  categoryKey: 1,
  categoryName: 1,
  brand: 1,
  brandId: 1,
  brandName: 1,
  price: 1,
  mrp: 1,
  salePrice: 1,
  currency: 1,
  images: 1,
  commonImages: 1,
  rating: 1,
  reviewCount: 1,
  stock: 1,
  reservedStock: 1,
  hasVariants: 1,
  defaultVariantId: 1,
  "variants._id": 1,
  "variants.sku": 1,
  "variants.title": 1,
  "variants.price": 1,
  "variants.mrp": 1,
  "variants.salePrice": 1,
  "variants.stock": 1,
  "variants.reservedStock": 1,
  "variants.status": 1,
  "variants.isDefault": 1,
  "variants.attributes": 1,
  "variants.images": 1,
  "shipping.codAvailable": 1,
  "shipping.freeShipping": 1,
  "shipping.shippingCharge": 1,
  "shipping.additionalCost": 1,
  "metadata.featured": 1,
  "metadata.isDealProduct": 1,
  "metadata.dealBadge": 1,
  createdAt: 1,
};

const buildProductListProjection = (query = {}) => ({
  ...PRODUCT_LIST_PROJECTION,
  variants: 1,
  hasVariants: 1,
  variantAxes: 1,
  ...(query.includeVariants === true ||
  query.includeVariants === "true" ||
  query.hasVariants === true ||
  query.hasVariants === "true"
    ? { variants: 1, hasVariants: 1, variantAxes: 1 }
    : {}),
});

class ProductService {
  constructor({
    productRepository = new ProductRepository(),
    platformRepository = new PlatformRepository(),
    platformService = null,
    inventoryService = null,
    shippingProfilesService = null,
    dealRepository = null,
  } = {}) {
    this.productRepository = productRepository;
    this.platformRepository = platformRepository;
    this.platformService =
      platformService || new PlatformService({ platformRepository });
    this.inventoryService =
      inventoryService || new InventoryService({ productRepository });
    this.shippingProfilesService =
      shippingProfilesService || new ShippingProfilesService();
    this.dealRepository = dealRepository || new DealRepository();
  }

  normalizeReturnPolicy(policy = {}, fallback = {}) {
    const source = { ...(fallback || {}), ...(policy || {}) };
    const type = String(source.type || "").toLowerCase();
    const returnable =
      type === "non_returnable" ||
      source.returnable === false ||
      source.eligible === false
        ? false
        : (source.returnable ?? source.eligible ?? true);
    const returnWindowDays = returnable
      ? Math.max(Number((source.returnWindowDays ?? source.days ?? 7) || 7), 0)
      : 0;

    return {
      ...source,
      returnable,
      eligible: returnable,
      returnWindowDays,
      days: returnWindowDays,
      type: returnable ? source.type || "standard" : "non_returnable",
      resolution: type === "replacement_only" ? "replacement" : source.resolution || "refund_or_replacement",
    };
  }

  normalizeWarranty(warranty, fallback = {}, { forceSellerShipping = false } = {}) {
    const supplied = warranty !== undefined && warranty !== null;
    const source = supplied ? warranty : fallback || {};
    const explicitlyDisabled = supplied && source.enabled === false;
    const hasDetails =
      Number(source.period) >= 1 || Boolean(String(source.provider || "").trim());
    const enabled = !explicitlyDisabled && (source.enabled === true || hasDetails);
    const returnPolicy = this.normalizeReturnPolicy(
      source.returnPolicy,
      supplied ? fallback?.returnPolicy : undefined,
    );

    if (forceSellerShipping) returnPolicy.shippingPaidBy = "seller";

    if (!enabled) {
      return { enabled: false, returnPolicy };
    }

    return {
      ...source,
      enabled: true,
      returnPolicy,
    };
  }

  // ─── Category & attribute helpers ─────────────────────────────────────────

  normalizeCategoryAttributes(category = {}) {
    if (
      Array.isArray(category.attributeSchema) &&
      category.attributeSchema.length
    ) {
      return category.attributeSchema;
    }
    const legacy = category.attributesSchema || {};
    return Object.keys(legacy).map((key) => ({
      key,
      type: Array.isArray(legacy[key]) ? "multi_select" : "text",
      required: false,
      options: Array.isArray(legacy[key]) ? legacy[key] : [],
    }));
  }

  validateDynamicAttributes(attributeSchema = [], attributes = {}) {
    const normalizedAttributes =
      attributes instanceof Map ? Object.fromEntries(attributes) : attributes;
    const normalizedKeys = new Set();
    for (const [key, value] of Object.entries(normalizedAttributes || {})) {
      const normalizedKey = String(key || "").trim().toLowerCase();
      if (!normalizedKey || normalizedKeys.has(normalizedKey)) {
        throw new AppError("Attribute names must be unique", 400);
      }
      normalizedKeys.add(normalizedKey);
      if (value === undefined || value === null || value === "") continue;
      if (typeof value === "string" && value.length > 5000) {
        throw new AppError(`Attribute '${key}' exceeds the maximum length`, 400);
      }
    }

    for (const field of attributeSchema) {
      const value = normalizedAttributes?.[field.key];
      const isEmpty =
        value === undefined ||
        value === null ||
        value === "" ||
        (Array.isArray(value) && value.length === 0);
      if (
        field.required &&
        isEmpty
      ) {
        throw new AppError(`Attribute '${field.key}' is required`, 400);
      }
      if (field.type === "multi_select" && Array.isArray(value)) {
        if (
          field.minSelections !== undefined && field.minSelections !== null &&
          value.length < Number(field.minSelections)
        ) {
          throw new AppError(`Attribute '${field.key}' has too few selections`, 400);
        }
        if (
          field.maxSelections !== undefined && field.maxSelections !== null &&
          value.length > Number(field.maxSelections)
        ) {
          throw new AppError(`Attribute '${field.key}' has too many selections`, 400);
        }
      }
      if (isEmpty) continue;

      if (["text", "select"].includes(field.type)) {
        const text = String(value);
        const minLength = Number(field.minLength ?? 0);
        const maxLength = Number(field.maxLength ?? 5000);
        if (text.length < minLength || text.length > maxLength) {
          throw new AppError(
            `Attribute '${field.key}' must be between ${minLength} and ${maxLength} characters`,
            400,
          );
        }
        if (field.pattern) {
          let pattern;
          try {
            pattern = new RegExp(field.pattern);
          } catch {
            throw new AppError(`Attribute '${field.key}' has an invalid pattern`, 400);
          }
          if (!pattern.test(text)) {
            throw new AppError(`Attribute '${field.key}' has an invalid format`, 400);
          }
        }
      }

      if (field.type === "number") {
        const number = Number(value);
        if (!Number.isFinite(number)) {
          throw new AppError(`Attribute '${field.key}' must be a number`, 400);
        }
        if (field.min !== undefined && field.min !== null && field.min !== "" && number < Number(field.min)) {
          throw new AppError(`Attribute '${field.key}' is below the minimum`, 400);
        }
        if (field.max !== undefined && field.max !== null && field.max !== "" && number > Number(field.max)) {
          throw new AppError(`Attribute '${field.key}' exceeds the maximum`, 400);
        }
        if (field.precision !== undefined && field.precision !== null) {
          const decimals = countDecimalPlaces(value);
          if (decimals > Number(field.precision)) {
            throw new AppError(`Attribute '${field.key}' has too many decimal places`, 400);
          }
        }
      }

      if (field.type === "date") {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) {
          throw new AppError(`Attribute '${field.key}' must be a valid date`, 400);
        }
        if (field.min && date < new Date(field.min)) {
          throw new AppError(`Attribute '${field.key}' is before the allowed date range`, 400);
        }
        if (field.max && date > new Date(field.max)) {
          throw new AppError(`Attribute '${field.key}' is after the allowed date range`, 400);
        }
      }

      if (field.type === "boolean" && typeof value !== "boolean") {
        throw new AppError(`Attribute '${field.key}' must be boolean`, 400);
      }
      if (
        field.type === "select" &&
        Array.isArray(field.options) &&
        field.options.length &&
        !field.options.includes(String(value))
      ) {
        throw new AppError(`Attribute '${field.key}' has invalid option`, 400);
      }
      if (field.type === "multi_select") {
        if (!Array.isArray(value))
          throw new AppError(`Attribute '${field.key}' must be an array`, 400);
        if (new Set(value.map((item) => String(item).trim().toLowerCase())).size !== value.length) {
          throw new AppError(`Attribute '${field.key}' contains duplicate selections`, 400);
        }
        if (Array.isArray(field.options) && field.options.length) {
          const bad = value.find(
            (item) => !field.options.includes(String(item)),
          );
          if (bad !== undefined)
            throw new AppError(
              `Attribute '${field.key}' has invalid option`,
              400,
            );
        }
      }
    }
  }

  // ─── Variant helpers ──────────────────────────────────────────────────────

  normalizeVariantAxis(option = {}) {
    return String(option.slug || option.name || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
  }

  normalizeProductOptions(options = []) {
    if (!Array.isArray(options)) return [];
    return options.map((option, index) => {
        const name = String(option?.name || "").trim();
        const slug = this.normalizeVariantAxis(option);
        const values = (Array.isArray(option?.values) ? option.values : [])
          .map((value) => String(value ?? "").trim());

        return {
          ...option,
          name,
          slug,
          values,
          sortOrder: Number(option.sortOrder) || index,
        };
      });
  }

  normalizeVariantAttributes(attributes = {}) {
    const source =
      attributes instanceof Map ? Object.fromEntries(attributes) : attributes;
    return Object.entries(source || {}).reduce((acc, [key, value]) => {
      const axis = this.normalizeVariantAxis({ name: key });
      if (axis) acc[axis] = value;
      return acc;
    }, {});
  }

  validateVariants(variants = [], options = [], { activating = false } = {}) {
    const skus = new Set();
    const optionNames = new Set();
    for (const option of options || []) {
      const name = String(option?.name || "").trim();
      const normalizedName = name.toLowerCase();
      const values = Array.isArray(option?.values) ? option.values : [];
      const normalizedValues = values.map((value) => String(value || "").trim().toLowerCase());
      if (name.length < 2 || name.length > 50 || optionNames.has(normalizedName)) {
        throw new AppError("Variant option names must be unique and 2–50 characters", 400);
      }
      if (
        !values.length ||
        values.some((value) => !String(value || "").trim() || String(value).trim().length > 80) ||
        new Set(normalizedValues).size !== normalizedValues.length
      ) {
        throw new AppError("Variant option values must be unique and 1–80 characters", 400);
      }
      optionNames.add(normalizedName);
    }
    const optionMap = new Map(
      options.map((option) => [
        this.normalizeVariantAxis(option),
        new Set((option.values || []).map((value) => String(value))),
      ]),
    );

    for (const variant of variants) {
      const sku = String(variant?.sku || "").trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{1,62}[A-Za-z0-9]$/.test(sku)) {
        throw new AppError("Variant SKU must be 3–64 letters, numbers, hyphens, underscores, periods, or slashes, and start and end with a letter or number", 400);
      }
      const normalizedSku = sku.toLowerCase();
      if (skus.has(normalizedSku))
        throw new AppError("Variant SKU must be unique", 400);
      skus.add(normalizedSku);
      const moneyFields = ["price", "mrp", "salePrice"];
      for (const field of moneyFields) {
        const value = variant[field];
        const number = Number(value);
        const decimals = countDecimalPlaces(value);
        if (!Number.isFinite(number) || number <= 0 || number > 999999999.99 || decimals > 2) {
          throw new AppError(`Variant ${field} must be positive, within the allowed maximum, and use at most two decimal places`, 400);
        }
      }
      if (Number(variant.price) > Number(variant.mrp)) {
        throw new AppError("Variant price cannot be greater than MRP", 400);
      }
      if (Number(variant.salePrice) > Number(variant.price)) {
        throw new AppError("Variant sale price cannot be greater than price", 400);
      }
      if (variant.gstRate !== undefined && variant.gstRate !== null && variant.gstRate !== "") {
        const gstRate = Number(variant.gstRate);
        const decimals = countDecimalPlaces(variant.gstRate);
        if (!Number.isFinite(gstRate) || gstRate < 0 || gstRate > 100 || decimals > 2) {
          throw new AppError("Variant GST rate must be between 0 and 100 with at most two decimal places", 400);
        }
      }
      const variantTitle = String(variant.title || "").trim();
      const shortDescription = String(variant.shortDescription || "").trim();
      const description = String(variant.description || "").trim();
      if (variantTitle.length > 100) {
        throw new AppError("Variant title must be 100 characters or fewer", 400);
      }
      if (/[\u0000-\u001F\u007F-\u009F]/u.test(variantTitle)) {
        throw new AppError("Variant title contains invalid characters", 400);
      }
      if (shortDescription.length > 500) {
        throw new AppError("Variant short description must be 500 characters or fewer", 400);
      }
      if (description && (description.length < 10 || description.length > 5000)) {
        throw new AppError("Variant description must be between 10 and 5000 characters", 400);
      }
      const barcode = String(variant.barcode || "").trim();
      if (barcode && !/^\d{8,14}$/.test(barcode)) {
        throw new AppError("Variant barcode must contain 8–14 digits", 400);
      }
      const stock = Number(variant.stock ?? 0);
      const reservedStock = Number(variant.reservedStock ?? 0);
      if (!Number.isInteger(stock) || stock < 0 || stock > 1000000000) {
        throw new AppError("Variant stock must be a whole number from 0 to 1000000000", 400);
      }
      if (!Number.isInteger(reservedStock) || reservedStock < 0 || reservedStock > stock) {
        throw new AppError("Reserved stock must be a whole number from 0 to stock", 400);
      }
      if (!["active", "inactive", "out_of_stock"].includes(variant.status || "active")) {
        throw new AppError("Variant status is invalid", 400);
      }
      if (variant.weight !== undefined && variant.weight !== null && variant.weight !== "") {
        const weight = Number(variant.weight);
        if (!Number.isFinite(weight) || weight <= 0 || weight > 1000000 || !variant.weightUnit) {
          throw new AppError("Variant weight must be positive and include a unit", 400);
        }
      }
      const dimensions = variant.dimensions || {};
      const dimensionValues = [dimensions.length, dimensions.width, dimensions.height];
      if (dimensionValues.some((value) => value !== undefined && value !== null && value !== "")) {
        if (
          dimensionValues.some((value) => value !== undefined && value !== null && value !== "" &&
            (!Number.isFinite(Number(value)) || Number(value) <= 0 || Number(value) > 1000000)) ||
          !dimensions.unit
        ) {
          throw new AppError("Variant dimensions must be positive and include a unit", 400);
        }
      }
      if (!Array.isArray(variant.images) || variant.images.length === 0) {
        throw new AppError("Every variant must have at least one image", 400);
      }

      const attributes = this.normalizeVariantAttributes(
        variant.attributes || {},
      );
      for (const [key, value] of Object.entries(attributes)) {
        if (key.length < 2 || key.length > 50) {
          throw new AppError("Variant attribute names must be 2–50 characters", 400);
        }
        if (typeof value !== "string" || value.trim().length < 1 || value.trim().length > 80) {
          throw new AppError("Variant attribute values must be 1–80 characters", 400);
        }
      }
      if (!optionMap.size) continue;
      for (const [axis, value] of Object.entries(attributes)) {
        if (!optionMap.has(axis)) {
          throw new AppError(
            `Variant attribute '${axis}' is not configured as a product option`,
            400,
          );
        }
        if (!optionMap.get(axis).has(String(value))) {
          throw new AppError(
            `Variant attribute '${axis}' has invalid value '${value}'`,
            400,
          );
        }
      }
    }

    const defaultVariants = variants.filter((variant) => variant.isDefault === true);
    if (defaultVariants.length !== 1) {
      throw new AppError("Exactly one variant must be marked as the default", 400);
    }
    if (activating && !variants.some((variant) => variant.status === "active")) {
      throw new AppError("At least one variant must be active before activating the product", 400);
    }
  }

  async validateProductSkusAndImages(payload = {}, sellerId, existingProduct = null, skuAttempt = 0) {
    const variants = Array.isArray(payload.variants) && payload.variants.length
      ? payload.variants
      : Array.isArray(existingProduct?.variants)
        ? existingProduct.variants
        : [];
    const commonImages = Array.isArray(payload.commonImages)
      ? payload.commonImages
      : Array.isArray(existingProduct?.commonImages)
        ? existingProduct.commonImages
        : [];
    const normalizedCommonImages = commonImages
      .map((image) => this.normalizeImageUrl(image))
      .filter(Boolean);
    const imageSet = new Set();
    for (const image of normalizedCommonImages) {
      const normalized = normalizeHttpUrl(image);
      if (!normalized) {
        throw new AppError("Product images must use a valid HTTP or HTTPS URL", 400);
      }
      if (imageSet.has(normalized)) {
        throw new AppError("Product images must not contain duplicates", 400);
      }
      imageSet.add(normalized);
    }

    for (const variant of variants) {
      const sku = String(variant?.sku || "").trim();
      const normalizedSku = sku.toLowerCase();
      variant.sku = sku;
      variant.skuNormalized = normalizedSku;
      const variantImages = (variant.images || [])
        .map((image) => this.normalizeImageUrl(image))
        .filter(Boolean);
      if (!variantImages.length) {
        throw new AppError("Every variant must have at least one image", 400);
      }
      const seenImages = new Set();
      for (const image of variantImages) {
        const normalizedImage = normalizeHttpUrl(image);
        if (!normalizedImage) {
          throw new AppError("Variant images must use a valid HTTP or HTTPS URL", 400);
        }
        if (seenImages.has(normalizedImage)) {
          throw new AppError("Variant images must not contain duplicates", 400);
        }
        seenImages.add(normalizedImage);
      }

      const duplicate = await this.productRepository.findOne({
        sellerId: String(sellerId),
        _id: existingProduct?._id ? { $ne: existingProduct._id } : { $exists: true },
        $or: [
          { "variants.skuNormalized": normalizedSku },
          { "variants.sku": new RegExp(`^${escapeRegExp(sku)}$`, "i") },
          { sku: new RegExp(`^${escapeRegExp(sku)}$`, "i") },
        ],
      });
      if (duplicate) {
        if (variant[AUTO_SKU] && skuAttempt < 4) {
          regenerateSku(payload, variant);
          return this.validateProductSkusAndImages(payload, sellerId, existingProduct, skuAttempt + 1);
        }
        throw new AppError(`SKU '${sku}' is already used by another product for this seller`, 409);
      }
    }
  }

  normalizeAndValidateManualAttributes(payload = {}, enabled = payload.metadata?.attributesManual) {
    if (enabled !== true) return payload;
    if (!Object.prototype.hasOwnProperty.call(payload, "attributes")) return payload;
    const source =
      payload.attributes instanceof Map
        ? Object.fromEntries(payload.attributes)
        : payload.attributes || {};
    const normalized = {};
    const seen = new Set();
    for (const [rawKey, rawValue] of Object.entries(source)) {
      const key = String(rawKey || "").trim();
      const value = typeof rawValue === "string" ? rawValue.trim() : rawValue;
      if (!key || value === undefined || value === null || value === "") continue;
      const keyNormalized = key.toLowerCase();
      if (seen.has(keyNormalized)) {
        throw new AppError("Manual attribute keys must be unique", 400);
      }
      if (key.length < 2 || key.length > 50) {
        throw new AppError("Manual attribute keys must be 2–50 characters", 400);
      }
      if (typeof value === "string" && value.length > 500) {
        throw new AppError("Manual attribute values must be 500 characters or fewer", 400);
      }
      seen.add(keyNormalized);
      normalized[key] = value;
    }
    return { ...payload, attributes: normalized };
  }

  validatePricing(payload = {}, existingProduct = null, context = {}) {
    const source = existingProduct ? this.toPlainObject(existingProduct) : {};
    const price =
      payload.price !== undefined
        ? Number(payload.price)
        : Number(source.price || 0);
    const mrp =
      payload.mrp !== undefined ? Number(payload.mrp) : Number(source.mrp || 0);
    const salePriceValue =
      payload.salePrice !== undefined ? payload.salePrice : source.salePrice;
    const salePrice =
      salePriceValue === undefined ||
      salePriceValue === null ||
      salePriceValue === ""
        ? null
        : Number(salePriceValue);

    if (Number.isFinite(price) && Number.isFinite(mrp) && price > mrp) {
      const contextStr = context.productTitle
        ? ` for "${context.productTitle}"`
        : "";
      throw new AppError(
        `Selling price (₹${price}) must be less than or equal to MRP (₹${mrp})${contextStr}. ` +
          "Pricing hierarchy: MRP ≥ Selling Price ≥ Special Price",
        400,
      );
    }
    if (
      salePrice !== null &&
      Number.isFinite(salePrice) &&
      Number.isFinite(price) &&
      salePrice > price
    ) {
      const contextStr = context.productTitle
        ? ` for "${context.productTitle}"`
        : "";
      const variantStr = context.variantTitle
        ? ` [${context.variantTitle}]`
        : "";
      throw new AppError(
        `Special price (₹${salePrice}) must be less than or equal to selling price (₹${price})${variantStr}${contextStr}. ` +
          "Pricing hierarchy: MRP ≥ Selling Price ≥ Special Price",
        400,
      );
    }
  }

  generateVariantCombinations(options = []) {
    if (!options.length) return [];
    const [first, ...rest] = options;
    const restCombinations = rest.length
      ? this.generateVariantCombinations(rest)
      : [{}];
    const axis = this.normalizeVariantAxis(first);
    return first.values.flatMap((value) =>
      restCombinations.map((combo) => ({
        ...combo,
        [axis]: value,
      })),
    );
  }

  buildVariantsFromOptions(options = [], basePrice = 0, baseMrp = 0) {
    const combinations = this.generateVariantCombinations(options);
    return combinations.map((attributes, index) => ({
      sku: "",
      title: Object.values(attributes).join(" / "),
      attributes,
      price: basePrice,
      mrp: baseMrp,
      stock: 0,
      status: "active",
      isDefault: index === 0,
      sortOrder: index,
    }));
  }

  hasPayloadValue(payload = {}, field) {
    return (
      Object.prototype.hasOwnProperty.call(payload, field) &&
      payload[field] !== undefined &&
      payload[field] !== null &&
      payload[field] !== ""
    );
  }

  toVariantNumber(value, fallback = 0) {
    if (value === undefined || value === null || value === "") return fallback;
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  toPlainVariant(variant = {}) {
    const plain =
      typeof variant?.toObject === "function"
        ? variant.toObject({ depopulate: true })
        : { ...variant };
    if (plain.attributes instanceof Map) {
      plain.attributes = Object.fromEntries(plain.attributes);
    }
    if (plain.specifications instanceof Map) {
      plain.specifications = Object.fromEntries(plain.specifications);
    }
    return plain;
  }

  generateVariantSku() {
    return generateSku();
  }

  syncRootAndDefaultVariant(payload = {}, existingProduct = null) {
    const existingVariants = Array.isArray(existingProduct?.variants)
      ? existingProduct.variants.map((variant) => this.toPlainVariant(variant))
      : [];
    const submittedVariants = Array.isArray(payload.variants)
      ? payload.variants.map((variant) => this.toPlainVariant(variant))
      : [];
    const existingVariantsById = new Map(
      existingVariants
        .filter((variant) => variant?._id)
        .map((variant) => [String(variant._id), variant]),
    );
    const hasVariantPayload = Object.prototype.hasOwnProperty.call(
      payload,
      "variants",
    );
    const rootHasInventoryOrPricing = [
      "sku",
      "price",
      "mrp",
      "salePrice",
      "stock",
      "color",
    ].some((field) => this.hasPayloadValue(payload, field));

    let variants = hasVariantPayload ? submittedVariants : existingVariants;

    if (!variants.length && rootHasInventoryOrPricing) {
      variants = [
        {
          sku: payload.sku || "",
          title:
            payload.color && payload.color !== "default"
              ? String(payload.color)
              : "Default",
          price: this.toVariantNumber(payload.price, 0),
          mrp: this.toVariantNumber(
            payload.mrp,
            this.toVariantNumber(payload.price, 0),
          ),
          salePrice: this.hasPayloadValue(payload, "salePrice")
            ? this.toVariantNumber(payload.salePrice, 0)
            : undefined,
          stock: this.toVariantNumber(payload.stock, 0),
          reservedStock: 0,
          attributes:
            payload.color && payload.color !== "default"
              ? { color: payload.color }
              : {},
          images: [],
          status: "active",
          isDefault: true,
          sortOrder: 0,
        },
      ];
    }

    if (!variants.length) return payload;

    const defaultIndex = Math.max(
      0,
      variants.findIndex((variant) => variant.isDefault === true),
    );
    variants = variants.map((variant, index) => {
      const existingVariant = variant?._id
        ? existingVariantsById.get(String(variant._id))
        : null;
      const next = {
        ...variant,
        ...(existingVariant?.sku ? { sku: existingVariant.sku } : {}),
        attributes: this.normalizeVariantAttributes(variant.attributes || {}),
        isDefault: index === defaultIndex,
        sortOrder: variant.sortOrder ?? index,
      };

      if (!hasVariantPayload && index === defaultIndex) {
        if (this.hasPayloadValue(payload, "sku")) next.sku = payload.sku;
        if (this.hasPayloadValue(payload, "price"))
          next.price = this.toVariantNumber(payload.price, next.price);
        if (this.hasPayloadValue(payload, "mrp"))
          next.mrp = this.toVariantNumber(payload.mrp, next.mrp);
        if (this.hasPayloadValue(payload, "salePrice"))
          next.salePrice = this.toVariantNumber(
            payload.salePrice,
            next.salePrice,
          );
        if (this.hasPayloadValue(payload, "stock"))
          next.stock = this.toVariantNumber(payload.stock, next.stock);
        if (
          this.hasPayloadValue(payload, "color") &&
          payload.color !== "default"
        ) {
          next.attributes = {
            ...(next.attributes || {}),
            color: payload.color,
          };
          if (!next.title || next.title === "Default")
            next.title = String(payload.color);
        }
      }

      if (!String(next.sku || "").trim()) assignGeneratedSku(next);
      next.price = this.toVariantNumber(
        next.price,
        hasVariantPayload ? 0 : this.toVariantNumber(payload.price, 0),
      );
      next.mrp = this.toVariantNumber(
        next.mrp,
        hasVariantPayload
          ? next.price
          : this.toVariantNumber(payload.mrp, next.price),
      );
      next.stock = this.toVariantNumber(next.stock, 0);
      next.reservedStock = this.toVariantNumber(next.reservedStock, 0);
      next.status = next.status || "active";
      return next;
    });

    const defaultVariant = variants[defaultIndex] || variants[0];
    const defaultVariantPrice = this.toVariantNumber(defaultVariant.price, 0);
    const defaultVariantMrp = this.toVariantNumber(
      defaultVariant.mrp,
      this.toVariantNumber(defaultVariant.price, defaultVariantPrice),
    );
    const defaultVariantSalePrice = this.hasPayloadValue(
      defaultVariant,
      "salePrice",
    )
      ? this.toVariantNumber(defaultVariant.salePrice, 0)
      : null;
    const stock = variants.reduce(
      (total, variant) => total + this.toVariantNumber(variant.stock, 0),
      0,
    );
    const reservedStock = variants.reduce(
      (total, variant) =>
        total + this.toVariantNumber(variant.reservedStock, 0),
      0,
    );

    return {
      ...payload,
      sku: String(payload.sku || defaultVariant.sku).trim().toUpperCase(),
      price: hasVariantPayload
        ? defaultVariantPrice
        : this.toVariantNumber(payload.price, defaultVariantPrice),
      mrp: hasVariantPayload
        ? defaultVariantMrp
        : this.toVariantNumber(payload.mrp, defaultVariantMrp),
      salePrice: hasVariantPayload
        ? defaultVariantSalePrice
        : payload.salePrice,
      stock,
      reservedStock,
      variants,
      hasVariants: true,
      inventorySettings: {
        ...(payload.inventorySettings || {}),
        manageVariantInventory: true,
      },
    };
  }

  normalizeProductVariants(payload = {}) {
    const hasOptionPayload = Object.prototype.hasOwnProperty.call(
      payload,
      "options",
    );
    const hasVariantPayload = Object.prototype.hasOwnProperty.call(
      payload,
      "variants",
    );
    const hasVariantAxisPayload = Object.prototype.hasOwnProperty.call(
      payload,
      "variantAxes",
    );

    if (!hasOptionPayload && !hasVariantPayload && !hasVariantAxisPayload) {
      return payload;
    }

    const options = this.normalizeProductOptions(payload.options || []);
    const explicitVariants = Array.isArray(payload.variants)
      ? payload.variants
      : [];
    const variants = explicitVariants.length
      ? explicitVariants.map((variant, index) => {
          const plainVariant = this.toPlainVariant(variant);
          const rawAttributes =
            plainVariant.attributes instanceof Map
              ? Object.fromEntries(plainVariant.attributes)
              : plainVariant.attributes || {};
          const normalizedAttributeKeys = Object.keys(rawAttributes).map((key) =>
            this.normalizeVariantAxis({ name: key }),
          );
          if (
            normalizedAttributeKeys.some((key) => !key) ||
            new Set(normalizedAttributeKeys).size !== normalizedAttributeKeys.length
          ) {
            throw new AppError("Variant attribute names must be unique and valid", 400);
          }
          const attributes = this.normalizeVariantAttributes(
            rawAttributes,
          );
          return {
            ...plainVariant,
            attributes,
            title: variant.title || Object.values(attributes).join(" / "),
            isDefault:
              variant.isDefault === true ||
              (!explicitVariants.some((v) => v.isDefault) && index === 0),
            sortOrder: variant.sortOrder ?? index,
          };
        })
      : options.length
        ? this.buildVariantsFromOptions(
            options,
            payload.price || 0,
            payload.mrp || 0,
          )
        : [];

    const variantAxes = options.length
      ? options.map((option) => this.normalizeVariantAxis(option))
      : Array.isArray(payload.variantAxes)
        ? payload.variantAxes
            .map((axis) => this.normalizeVariantAxis({ name: axis }))
            .filter(Boolean)
        : [];

    return this.syncRootAndDefaultVariant({
      ...payload,
      ...(hasOptionPayload ? { options } : {}),
      ...(hasVariantPayload || (hasOptionPayload && variants.length)
        ? { variants }
        : {}),
      variantAxes,
      hasVariants: payload.hasVariants === true || variants.length > 0,
      defaultVariantId: payload.defaultVariantId,
    });
  }

  // ─── Media helpers ────────────────────────────────────────────────────────

  normalizeImageUrl(image) {
    if (!image) return "";
    if (typeof image === "string") return image.trim();
    if (typeof image !== "object") return "";
    return String(
      image.url ||
        image.imageURL ||
        image.imageUrl ||
        image.secure_url ||
        image.src ||
        image.thumbnail ||
        image.thumbnailUrl ||
        "",
    ).trim();
  }

  normalizeImages(images = []) {
    if (!Array.isArray(images)) return [];
    return Array.from(
      new Set(images.map((img) => this.normalizeImageUrl(img)).filter(Boolean)),
    );
  }

  normalizeVideos(videos = []) {
    const list = Array.isArray(videos) ? videos : [videos];
    return Array.from(
      new Set(
        list.map((video) => this.normalizeImageUrl(video)).filter(Boolean),
      ),
    ).slice(0, 1);
  }

  withPrimaryImageAlias(product = {}) {
    const { variants, ...productWithoutVariants } = product || {};
    const variantImage = (Array.isArray(variants) ? variants : [])
      .map(
        (variant) =>
          this.normalizeImageUrl(variant?.image) ||
          this.normalizeImageUrl(variant?.images?.[0]),
      )
      .find(Boolean);
    const commonImages = this.normalizeImages(product.commonImages || []);
    const primaryImage =
      this.normalizeImageUrl(product.image) ||
      this.normalizeImageUrl(product.images?.[0]) ||
      variantImage;
    return {
      ...productWithoutVariants,
      commonImages,
      images: primaryImage ? [primaryImage] : [],
      image: product.image || primaryImage || null,
      imageUrl: product.imageUrl || primaryImage || null,
      thumbnail: product.thumbnail || primaryImage || null,
    };
  }

  normalizeProductMedia(payload = {}) {
    const normalized = { ...payload };
    if (Object.prototype.hasOwnProperty.call(payload, "commonImages")) {
      normalized.commonImages = this.normalizeImages(
        payload.commonImages || [],
      );
    }
    if (
      Object.prototype.hasOwnProperty.call(payload, "videos") ||
      Object.prototype.hasOwnProperty.call(payload, "video")
    ) {
      normalized.videos = this.normalizeVideos(
        payload.videos || payload.video || [],
      );
      delete normalized.video;
    }
    delete normalized.images;
    delete normalized.imageUrls;
    delete normalized.product_image_id;
    delete normalized.media;
    delete normalized.image;
    delete normalized.thumbnail;
    delete normalized.thumbnailUrl;
    delete normalized.documents;
    delete normalized.catalogsUrls;
    if (Object.prototype.hasOwnProperty.call(payload, "variants")) {
      normalized.variants = (payload.variants || []).map((v) => ({
        ...v,
        images: this.normalizeImages(v.images),
      }));
    }
    return normalized;
  }

  // ─── Compliance helpers ──────────────────────────────────────────────────

  stripSellerComplianceFields(payload = {}) {
    const normalized = { ...payload };
    for (const field of SELLER_BLOCKED_COMPLIANCE_FIELDS) {
      delete normalized[field];
    }

    if (Array.isArray(normalized.variants)) {
      normalized.variants = normalized.variants.map((variant) => {
        if (!variant || typeof variant !== "object") return variant;
        const nextVariant = { ...variant };
        for (const field of SELLER_BLOCKED_COMPLIANCE_FIELDS) {
          delete nextVariant[field];
        }
        return nextVariant;
      });
    }

    return normalized;
  }

  async normalizeProductCompliance(
    payload = {},
    actor = {},
    existingProduct = null,
  ) {
    const isSeller = isSellerRole(actor);
    let normalized = isSeller
      ? this.stripSellerComplianceFields(payload)
      : { ...payload };

    if (!Object.prototype.hasOwnProperty.call(normalized, "hsnCode")) {
      return normalized;
    }

    const hsnCode = String(normalized.hsnCode || "").trim();
    if (!hsnCode) {
      if (isSeller && existingProduct) {
        delete normalized.hsnCode;
        delete normalized.gstRate;
        delete normalized.complianceSnapshot;
        return normalized;
      }
      normalized.hsnCode = "";
      normalized.complianceSnapshot = null;
      if (isSeller) {
        delete normalized.gstRate;
      }
      return normalized;
    }

    const hsnRule = await this.platformRepository.getHsnCode(hsnCode);
    const sellerId = String(
      actor.ownerSellerId || actor.userId || actor.sub || "",
    );
    const isOwnPendingHsn =
      isSellerRole(actor) &&
      hsnRule?.approvalStatus === "pending" &&
      String(hsnRule.submittedBySellerId || "") === sellerId;
    if (
      !hsnRule ||
      hsnRule.approvalStatus === "rejected" ||
      (!isOwnPendingHsn && hsnRule.active === false) ||
      (!isOwnPendingHsn && hsnRule.approvalStatus === "pending")
    ) {
      throw new AppError(
        "HSN code must be approved or your own pending submission",
        400,
      );
    }

    normalized.hsnCode = hsnRule.code;
    normalized.gstRate = Number(hsnRule.gstRate || 0);
    normalized.complianceSnapshot = {
      hsnCode: hsnRule.code,
      gstRate: Number(hsnRule.gstRate || 0),
      cessRate: Number(hsnRule.cessRate || 0),
      taxType: hsnRule.taxType || "gst",
      exempt: Boolean(hsnRule.exempt),
      source: "hsn_master",
      validatedAt: new Date(),
      validatedBy:
        actor.userId ||
        existingProduct?.lastUpdatedBy ||
        existingProduct?.createdBy ||
        "system",
    };

    return normalized;
  }

  // ─── Elasticsearch ────────────────────────────────────────────────────────

  _buildSearchDocument(product) {
    return buildProductSearchDocument(product);
  }

  async _indexProduct(product) {
    if (!isElasticsearchEnabled()) return;

    const productId = product?._id || product?.id;
    if (!productId) return;

    if (!isPublicProduct(product)) {
      this._deleteFromIndex(productId);
      return;
    }

    try {
      await elasticsearchClient.index({
        index: "samglobal_products",
        id: String(productId),
        document: this._buildSearchDocument(product),
      });
    } catch (err) {
      logger.error({ err, productId }, "Elasticsearch index failed");
    }
  }

  async _deleteFromIndex(productId) {
    if (!isElasticsearchEnabled()) return;

    try {
      await elasticsearchClient.delete({
        index: "samglobal_products",
        id: String(productId),
      });
    } catch (err) {
      if (err?.meta?.statusCode !== 404) {
        logger.error({ err, productId }, "Elasticsearch delete failed");
      }
    }
  }

  _invalidateProductCache() {
    if (typeof forget === "function") {
      forget(/^products:/);
    }
  }

  async listRawMasterCollection(
    collectionName,
    filter = {},
    { sort = {}, limit = 500 } = {},
  ) {
    const collection = mongoose.connection.collection(collectionName);
    return collection.find(filter).sort(sort).limit(limit).toArray();
  }

  async decorateProductMasterReferences(products = []) {
    if (!Array.isArray(products) || !products.length) return [];

    const [brands, categories] = await Promise.all([
      this.platformRepository.resolveBrandReferences(
        products.map((product) => product.brand),
      ),
      this.platformRepository.resolveCategoryReferences(
        products.flatMap((product) => [product.categoryId, product.category]),
      ),
    ]);

    return products.map((product) => {
      const rawBrand = String(product.brand || "").trim();
      const rawCategoryId = String(product.categoryId || "").trim();
      const rawCategory = String(product.category || "").trim();
      const brandRef = brands.get(rawBrand.toLowerCase()) || null;
      const categoryRef =
        categories.get(rawCategoryId.toLowerCase()) ||
        categories.get(rawCategory.toLowerCase()) ||
        null;

      return {
        ...product,
        brandId: brandRef?.id || null,
        brandName:
          brandRef?.name || (/^[a-f\d]{24}$/i.test(rawBrand) ? "" : rawBrand),
        brandRef,
        brandReferenceResolved: Boolean(brandRef),
        categoryId: categoryRef?.id || product.categoryId || null,
        categoryKey: categoryRef?.key || rawCategory,
        categoryName:
          categoryRef?.name ||
          (/^[a-f\d]{24}$/i.test(rawCategory) ? "" : rawCategory),
        categoryRef,
        categoryReferenceResolved: Boolean(categoryRef),
      };
    });
  }

  async decorateBrandFacets(facets = {}) {
    const brandFacets = Array.isArray(facets.brands) ? facets.brands : [];
    if (!brandFacets.length) return facets;
    const references = await this.platformRepository.resolveBrandReferences(
      brandFacets.map((brand) => brand.value),
    );
    return {
      ...facets,
      brands: brandFacets
        .map((brand) => {
          const record = references.get(
            String(brand.value || "")
              .trim()
              .toLowerCase(),
          );
          const rawLabel = String(brand.label || brand.value || "").trim();
          const label =
            record?.name || (/^[a-f\d]{24}$/i.test(rawLabel) ? "" : rawLabel);
          return { ...brand, label };
        })
        .filter((brand) => brand.label),
    };
  }

  async getProductPrefillData(query = {}, actor = {}) {
    const includeInactive =
      query.includeInactive === true || query.includeInactive === "true";
    const includeProducts =
      query.includeProducts !== false && query.includeProducts !== "false";
    const productLimit = Math.min(
      200,
      Math.max(1, Number(query.productLimit || query.limit || 100)),
    );
    const sellerId = isSellerRole(actor)
      ? actor.ownerSellerId || actor.userId
      : query.sellerId || null;

    const cacheKey = `products:prefill:v2:${JSON.stringify({
      includeInactive,
      includeProducts,
      sellerId,
      actorRole: actor.role || "public",
      organizationId: query.organizationId || null,
      productLimit,
    })}`;

    return remember(cacheKey, 300, async () => {
      const activeFilter = includeInactive ? {} : { active: true };
      const rawActiveFilter = includeInactive
        ? {}
        : {
            $or: [
              { active: true },
              { isActive: true },
              { active: { $exists: false }, isActive: { $exists: false } },
            ],
          };

      const [
        catalog,
        collections,
        tags,
        warehouses,
        organizationsResult,
        sellers,
        countries,
        states,
        cities,
      ] = await Promise.all([
        this.platformService.getCatalogPrefillData({ includeInactive }, actor),
        this.listRawMasterCollection("collections", rawActiveFilter, {
          sort: { sortOrder: 1, name: 1 },
        }),
        this.listRawMasterCollection("tags", activeFilter, {
          sort: { group: 1, name: 1 },
          limit: 1000,
        }),
        WarehouseModel.find(includeInactive ? {} : { active: true })
          .sort({ name: 1 })
          .limit(500)
          .lean(),
        sellerId
          ? sellerOrganizationService.organizationRepository.listBySeller(
              sellerId,
            )
          : sellerOrganizationService.organizationRepository.list({
              limit: 500,
            }),
        UserModel.find({
          role: { $in: ["seller"] },
          ...(includeInactive ? {} : { accountStatus: "active" }),
        })
          .select("email phone profile sellerProfile accountStatus role")
          .sort({ "sellerProfile.displayName": 1, email: 1 })
          .limit(500)
          .lean(),
        AdminCountryModel.find(includeInactive ? {} : { active: true })
          .sort({ name: 1 })
          .limit(500)
          .lean(),
        AdminStateModel.find(includeInactive ? {} : { active: true })
          .sort({ name: 1 })
          .limit(2000)
          .lean(),
        AdminCityModel.find(includeInactive ? {} : { active: true })
          .sort({ name: 1 })
          .limit(5000)
          .lean(),
      ]);

      const relatedProductFilter = {
        ...(sellerId ? { sellerId } : {}),
        ...(query.organizationId
          ? { organizationId: query.organizationId }
          : {}),
        ...(includeInactive
          ? {}
          : {
              status: {
                $in: [
                  PRODUCT_STATUS.ACTIVE,
                  PRODUCT_STATUS.INACTIVE,
                  PRODUCT_STATUS.DRAFT,
                  PRODUCT_STATUS.PENDING_APPROVAL,
                ],
              },
            }),
      };
      const relatedProducts = includeProducts
        ? await this.decorateProductMasterReferences(
            (
              await this.productRepository.paginate(
                relatedProductFilter,
                {
                  page: 1,
                  limit: productLimit,
                  skip: 0,
                  sortBy: "newest",
                },
                {
                  projection: {
                    title: 1,
                    sku: 1,
                    sellerId: 1,
                    organizationId: 1,
                    status: 1,
                    brand: 1,
                    category: 1,
                    categoryId: 1,
                    images: 1,
                  },
                  lean: true,
                },
              )
            ).items.map((product) => ({
              _id: String(product._id || product.id),
              id: String(product._id || product.id),
              title: product.title,
              sku: product.sku || "",
              sellerId: product.sellerId || "",
              organizationId: product.organizationId || "",
              status: product.status,
              brand: product.brand || "",
              category: product.category || "",
              categoryId: product.categoryId || "",
              image: product.images?.[0] || null,
            })),
          )
        : [];

      const optionValuesByOptionId = (catalog.optionValues || []).reduce(
        (acc, item) => {
          const optionId = String(item.optionId || item.option_id || "");
          if (!optionId) return acc;
          if (!acc[optionId]) acc[optionId] = [];
          acc[optionId].push(item);
          return acc;
        },
        {},
      );

      const categoryTree = this.platformService.buildCategoryTree(
        (catalog.categories || []).map((category) =>
          category?.toObject
            ? category.toObject({ depopulate: true, flattenMaps: true })
            : category,
        ),
      );

      const shippingClasses = [
        { value: "light", label: "Light" },
        { value: "standard", label: "Standard" },
        { value: "heavy", label: "Heavy" },
        { value: "fragile", label: "Fragile" },
        { value: "cold_chain", label: "Cold chain" },
        { value: "hazmat", label: "Dangerous goods" },
      ];
      const returnPolicies = [
        { value: "standard", label: "Standard return", days: 7 },
        { value: "replacement_only", label: "Replacement only", days: 7 },
        { value: "non_returnable", label: "Non-returnable", days: 0 },
      ];

      return {
        categories: catalog.categories || [],
        subCategories: (catalog.categories || []).filter(
          (category) => Number(category.level || 0) === 1,
        ),
        childCategories: (catalog.categories || []).filter(
          (category) => Number(category.level || 0) >= 2,
        ),
        categoryTree,
        categoryAttributes: catalog.categoryAttributes || [],
        attributes: catalog.categoryAttributes || [],
        brands: catalog.brands || [],
        warrantyTemplates: catalog.warrantyTemplates || [],
        productFamilies: catalog.families || [],
        families: catalog.families || [],
        productVariants: catalog.variants || [],
        productOptions: catalog.options || [],
        options: catalog.options || [],
        optionValues: catalog.optionValues || [],
        optionValuesByOptionId,
        hsn: catalog.hsnCodes || [],
        hsnCodes: catalog.hsnCodes || [],
        gst: {
          taxes: catalog.taxes || [],
          subTaxes: catalog.subTaxes || [],
          taxRules: catalog.taxRules || [],
        },
        taxClasses: catalog.taxes || [],
        collections,
        tags,
        warehouses,
        organizations: Array.isArray(organizationsResult)
          ? organizationsResult
          : organizationsResult.items || [],
        sellers: sellers.map((seller) => ({
          ...seller,
          _id: String(seller._id || seller.id),
          id: String(seller._id || seller.id),
          name:
            seller.sellerProfile?.displayName ||
            seller.sellerProfile?.legalBusinessName ||
            [seller.profile?.firstName, seller.profile?.lastName]
              .filter(Boolean)
              .join(" ") ||
            seller.email,
        })),
        shippingClasses,
        returnPolicies,
        countries,
        states,
        cities,
        relatedProducts,
        crossSellProducts: relatedProducts,
        upSellProducts: relatedProducts,
        frequentlyBoughtTogether: relatedProducts,
        featuredProducts: relatedProducts,
        trendingProducts: relatedProducts,
        bestSellerProducts: relatedProducts,
        meta: {
          cached: true,
          generatedAt: new Date().toISOString(),
          includeInactive,
          includeProducts,
        },
      };
    });
  }

  async getProductPrefillBasic(query = {}, actor = {}) {
    const includeInactive =
      query.includeInactive === true || query.includeInactive === "true";
    const includeOptionValues =
      query.includeOptionValues !== false &&
      query.includeOptionValues !== "false";
    const includeCategoryAttributes =
      query.includeCategoryAttributes !== false &&
      query.includeCategoryAttributes !== "false";
    const cacheKey = `products:prefill:basic:v2:${JSON.stringify({ includeInactive, includeOptionValues, includeCategoryAttributes, actorRole: actor.role || "public", sellerId: actor.ownerSellerId || actor.userId || null })}`;
    return remember(cacheKey, 300, async () => {
      const catalog = await this.platformService.getCatalogPrefillData(
        {
          includeInactive,
          includeOptionValues,
          includeCategoryAttributes,
        },
        actor,
      );
      const optionValuesByOptionId = (catalog.optionValues || []).reduce(
        (acc, item) => {
          const optionId = String(item.optionId || item.option_id || "");
          if (!optionId) return acc;
          if (!acc[optionId]) acc[optionId] = [];
          acc[optionId].push(item);
          return acc;
        },
        {},
      );

      const categoryTree = this.platformService.buildCategoryTree(
        (catalog.categories || []).map((category) =>
          category?.toObject
            ? category.toObject({ depopulate: true, flattenMaps: true })
            : category,
        ),
      );

      return {
        categories: catalog.categories || [],
        subCategories: (catalog.categories || []).filter(
          (category) => Number(category.level || 0) === 1,
        ),
        childCategories: (catalog.categories || []).filter(
          (category) => Number(category.level || 0) >= 2,
        ),
        categoryTree,
        categoryAttributes: catalog.categoryAttributes || [],
        attributes: catalog.categoryAttributes || [],
        brands: catalog.brands || [],
        warrantyTemplates: catalog.warrantyTemplates || [],
        productFamilies: catalog.families || [],
        families: catalog.families || [],
        productVariants: catalog.variants || [],
        productOptions: catalog.options || [],
        options: catalog.options || [],
        optionValues: catalog.optionValues || [],
        optionValuesByOptionId,
        hsn: catalog.hsnCodes || [],
        hsnCodes: catalog.hsnCodes || [],
        gst: {
          taxes: catalog.taxes || [],
          subTaxes: catalog.subTaxes || [],
          taxRules: catalog.taxRules || [],
        },
        taxClasses: catalog.taxes || [],
        meta: {
          cached: true,
          generatedAt: new Date().toISOString(),
          includeInactive,
        },
      };
    });
  }

  async getProductPrefillLookups(query = {}, actor = {}) {
    const includeInactive =
      query.includeInactive === true || query.includeInactive === "true";
    const sellerId = isSellerRole(actor)
      ? actor.ownerSellerId || actor.userId
      : query.sellerId || null;
    const cacheKey = `products:prefill:lookups:${JSON.stringify({ includeInactive, sellerId })}`;
    return remember(cacheKey, 300, async () => {
      const activeFilter = includeInactive ? {} : { active: true };
      const rawActiveFilter = includeInactive
        ? {}
        : {
            $or: [
              { active: true },
              { isActive: true },
              { active: { $exists: false }, isActive: { $exists: false } },
            ],
          };

      const [collections, tags, organizationsResult, sellers] =
        await Promise.all([
          this.listRawMasterCollection("collections", rawActiveFilter, {
            sort: { sortOrder: 1, name: 1 },
          }),
          this.listRawMasterCollection("tags", activeFilter, {
            sort: { group: 1, name: 1 },
            limit: 1000,
          }),
          sellerId
            ? sellerOrganizationService.organizationRepository.listBySeller(
                sellerId,
              )
            : sellerOrganizationService.organizationRepository.list({
                limit: 500,
              }),
          UserModel.find({
            role: { $in: ["seller"] },
            ...(sellerId ? { _id: sellerId } : {}),
            ...(includeInactive ? {} : { accountStatus: "active" }),
          })
            .select("email phone profile sellerProfile accountStatus role")
            .sort({ "sellerProfile.displayName": 1, email: 1 })
            .limit(500)
            .lean(),
        ]);

      return {
        collections,
        tags,
        organizations: Array.isArray(organizationsResult)
          ? organizationsResult
          : organizationsResult.items || [],
        sellers: sellers.map((seller) => ({
          ...seller,
          _id: String(seller._id || seller.id),
          id: String(seller._id || seller.id),
          name:
            seller.sellerProfile?.displayName ||
            seller.sellerProfile?.legalBusinessName ||
            [seller.profile?.firstName, seller.profile?.lastName]
              .filter(Boolean)
              .join(" ") ||
            seller.email,
        })),
        shippingClasses: [
          { value: "light", label: "Light" },
          { value: "standard", label: "Standard" },
          { value: "heavy", label: "Heavy" },
          { value: "fragile", label: "Fragile" },
          { value: "cold_chain", label: "Cold chain" },
          { value: "hazmat", label: "Dangerous goods" },
        ],
        returnPolicies: [
          { value: "standard", label: "Standard return", days: 7 },
          { value: "replacement_only", label: "Replacement only", days: 7 },
          { value: "non_returnable", label: "Non-returnable", days: 0 },
        ],
        meta: {
          cached: true,
          generatedAt: new Date().toISOString(),
          includeInactive,
        },
      };
    });
  }

  async getProductPrefillLocations(query = {}, actor = {}) {
    const includeInactive =
      query.includeInactive === true || query.includeInactive === "true";
    const includeStates =
      query.includeStates !== false && query.includeStates !== "false";
    const includeCities =
      query.includeCities !== false && query.includeCities !== "false";
    const cacheKey = `products:prefill:locations:${JSON.stringify({ includeInactive, includeStates, includeCities })}`;
    return remember(cacheKey, 300, async () => {
      const [warehouses, countries, states, cities] = await Promise.all([
        WarehouseModel.find(includeInactive ? {} : { active: true })
          .sort({ name: 1 })
          .limit(500)
          .lean(),
        AdminCountryModel.find(includeInactive ? {} : { active: true })
          .sort({ name: 1 })
          .limit(500)
          .lean(),
        includeStates
          ? AdminStateModel.find(includeInactive ? {} : { active: true })
              .sort({ name: 1 })
              .limit(2000)
              .lean()
          : Promise.resolve([]),
        includeCities
          ? AdminCityModel.find(includeInactive ? {} : { active: true })
              .sort({ name: 1 })
              .limit(5000)
              .lean()
          : Promise.resolve([]),
      ]);

      return {
        warehouses,
        countries,
        states,
        cities,
        meta: {
          cached: true,
          generatedAt: new Date().toISOString(),
          includeInactive,
        },
      };
    });
  }

  async getProductPrefillProducts(query = {}, actor = {}) {
    const includeInactive =
      query.includeInactive === true || query.includeInactive === "true";
    const productLimit = Math.min(
      200,
      Math.max(1, Number(query.productLimit || query.limit || 100)),
    );
    const sellerId = isSellerRole(actor)
      ? actor.ownerSellerId || actor.userId
      : query.sellerId || null;

    const cacheKey = `products:prefill:products:v2:${JSON.stringify({ includeInactive, sellerId, productLimit })}`;
    return remember(cacheKey, 300, async () => {
      const relatedProductFilter = {
        ...(sellerId ? { sellerId } : {}),
        ...(query.organizationId
          ? { organizationId: query.organizationId }
          : {}),
        ...(includeInactive
          ? {}
          : {
              status: {
                $in: [
                  PRODUCT_STATUS.ACTIVE,
                  PRODUCT_STATUS.INACTIVE,
                  PRODUCT_STATUS.DRAFT,
                  PRODUCT_STATUS.PENDING_APPROVAL,
                ],
              },
            }),
      };

      const relatedProducts = await this.decorateProductMasterReferences(
        (
          await this.productRepository.paginate(
            relatedProductFilter,
            {
              page: 1,
              limit: productLimit,
              skip: 0,
              sortBy: "newest",
            },
            {
              projection: {
                title: 1,
                sku: 1,
                sellerId: 1,
                organizationId: 1,
                status: 1,
                brand: 1,
                category: 1,
                categoryId: 1,
                images: 1,
              },
              lean: true,
            },
          )
        ).items.map((product) => ({
          _id: String(product._id || product.id),
          id: String(product._id || product.id),
          title: product.title,
          sku: product.sku || "",
          sellerId: product.sellerId || "",
          organizationId: product.organizationId || "",
          status: product.status,
          brand: product.brand || "",
          category: product.category || "",
          categoryId: product.categoryId || "",
          image: product.images?.[0] || null,
        })),
      );

      return {
        relatedProducts,
        meta: {
          cached: true,
          generatedAt: new Date().toISOString(),
          includeInactive,
          includeProducts: true,
        },
      };
    });
  }

  async validateProductReferences(
    payload = {},
    actor = {},
    existingProduct = null,
  ) {
    const brand = payload.brand;
    if (brand) {
      const brandRecord = await this.platformRepository.getBrandByValue(brand);
      const sellerId = String(
        actor.ownerSellerId || actor.userId || actor.sub || "",
      );
      const isOwnPendingBrand =
        isSellerRole(actor) &&
        brandRecord?.approvalStatus === "pending" &&
        String(brandRecord.submittedBySellerId || "") === sellerId;

      if (
        !brandRecord ||
        brandRecord.approvalStatus === "rejected" ||
        (!isOwnPendingBrand && brandRecord.active === false) ||
        (!isOwnPendingBrand && brandRecord.approvalStatus === "pending")
      ) {
        throw new AppError(
          "Brand must be an active approved master record",
          400,
        );
      }
    }

    if (payload.productFamilyCode) {
      const family = await this.platformRepository.getProductFamily(
        payload.productFamilyCode,
      );
      if (
        !family ||
        family.status === "inactive" ||
        family.active === false ||
        ["pending", "rejected"].includes(family.approvalStatus)
      ) {
        throw new AppError(
          "Product family must be an active master record",
          400,
        );
      }
    }

    await this.validateProductOptionReferences(payload.options || [], actor);
    await this.validateShippingProfileReference(payload, existingProduct);
    await this.validateRelatedProductReferences(payload, existingProduct);
    await this.validateCollectionReferences(payload.collectionIds || []);
  }

  async assertProductBrandAndHsnApproved(product = {}) {
    if (product.brand) {
      const brand = await this.platformRepository.getBrandByValue(product.brand);
      if (
        !brand ||
        brand.active === false ||
        brand.approvalStatus !== "approved"
      ) {
        throw new AppError(
          "Approve the product brand before approving this product",
          409,
        );
      }
    }

    if (product.hsnCode) {
      const hsn = await this.platformRepository.getHsnCode(product.hsnCode);
      if (
        !hsn ||
        hsn.active === false ||
        hsn.approvalStatus !== "approved"
      ) {
        throw new AppError(
          "Approve the product HSN code before approving this product",
          409,
        );
      }
    }
  }

  async validateShippingProfileReference(payload = {}, existingProduct = null) {
    const hasShippingPayload = Object.prototype.hasOwnProperty.call(
      payload,
      "shipping",
    );
    const hasProfileField =
      hasShippingPayload &&
      Object.prototype.hasOwnProperty.call(
        payload.shipping || {},
        "shippingProfileId",
      );
    const profileId = hasProfileField
      ? payload.shipping?.shippingProfileId
      : existingProduct?.shipping?.shippingProfileId;
    if (!profileId) {
      if (hasShippingPayload) {
        const shipping = {
          ...(existingProduct?.shipping || {}),
          ...(payload.shipping || {}),
        };
        const pincodes = Array.from(
          new Set(
            (shipping.allowPincodes || shipping.serviceablePincodes || [])
              .map((value) => String(value || "").trim())
              .filter(Boolean),
          ),
        );
        if (pincodes.some((pincode) => !/^\d{6}$/.test(pincode))) {
          throw new AppError(
            "Every allowed delivery pincode must be a valid 6-digit pincode",
            400,
          );
        }
        payload.shipping.serviceabilityMode = pincodes.length
          ? "allowlist"
          : "all_pincodes";
        payload.shipping.allowPincodes = pincodes;
        payload.shipping.serviceablePincodes = pincodes;
        payload.shipping.regions = [];
        payload.shipping.states = [];
        payload.shipping.cities = [];
      }
      return;
    }

    const sellerId = payload.sellerId || existingProduct?.sellerId;
    const organizationId =
      payload.organizationId || existingProduct?.organizationId || null;
    const profile = await this.shippingProfilesService.getById(profileId);
    if (!profile)
      throw new AppError("Selected shipping profile was not found", 400);
    this.shippingProfilesService.assertProfileBelongsToSeller(profile, {
      sellerId,
      organizationId,
    });
    if (profile.active === false) {
      throw new AppError(
        "Inactive shipping profiles cannot be assigned to products",
        400,
      );
    }

    // Preserve product-specific additions alongside the profile's coverage.
    if (hasShippingPayload) {
      const shipping = { ...(existingProduct?.shipping || {}), ...payload.shipping };
      const pincodes = Array.from(new Set(
        (shipping.allowPincodes || shipping.serviceablePincodes || [])
          .map((value) => String(value || "").trim()).filter(Boolean),
      ));
      if (pincodes.some((pincode) => !/^\d{6}$/.test(pincode))) {
        throw new AppError("Every allowed delivery pincode must be a valid 6-digit pincode", 400);
      }
      payload.shipping.serviceabilityMode = "all_pincodes";
      payload.shipping.allowPincodes = pincodes;
      payload.shipping.serviceablePincodes = pincodes;
      payload.shipping.regions = [];
      payload.shipping.states = [];
      payload.shipping.cities = [];
    }
  }

  async validateProductOptionReferences(options = [], actor = {}) {
    const sellerId = String(
      actor.ownerSellerId || actor.userId || actor.sub || "",
    );
    for (const option of options || []) {
      if (!option?.platformOptionId) continue;
      const masterOption = await this.platformRepository.getProductOption(
        option.platformOptionId,
      );
      const isOwnPendingOption =
        isSellerRole(actor) &&
        masterOption?.approvalStatus === "pending" &&
        String(masterOption.submittedBySellerId || "") === sellerId;
      if (
        !masterOption ||
        masterOption.approvalStatus === "rejected" ||
        (!isOwnPendingOption && masterOption.active === false) ||
        (!isOwnPendingOption && masterOption.approvalStatus === "pending")
      ) {
        throw new AppError(
          `Product option '${option.name || option.platformOptionId}' is not active`,
          400,
        );
      }

      const allowedValues =
        await this.platformRepository.listAllProductOptionValues({
          optionId: String(masterOption._id),
          ...(isOwnPendingOption
            ? { approvalStatus: "pending", submittedBySellerId: sellerId }
            : {
                active: true,
                approvalStatus: { $in: ["approved", null, ""] },
              }),
        });
      const allowedNames = new Set(
        allowedValues
          .flatMap((item) => [
            String(item.name || ""),
            String(item.valueCode || ""),
          ])
          .filter(Boolean),
      );
      const badValue = (option.values || []).find(
        (value) => allowedNames.size && !allowedNames.has(String(value)),
      );
      if (badValue !== undefined) {
        throw new AppError(
          `Product option '${masterOption.name}' has invalid value '${badValue}'`,
          400,
        );
      }
    }
  }

  async validateRelatedProductReferences(payload = {}, existingProduct = null) {
    const productId = String(existingProduct?._id || existingProduct?.id || "");
    const relationFields = [
      "relatedProducts",
      "crossSellProducts",
      "upSellProducts",
      "frequentlyBoughtTogether",
      "featuredProducts",
      "trendingProducts",
      "bestSellerProducts",
    ];
    const ids = Array.from(
      new Set(
        [
          ...relationFields.flatMap((field) =>
            Array.isArray(payload[field]) ? payload[field] : [],
          ),
          ...(Array.isArray(payload.bundleItems)
            ? payload.bundleItems.map((item) => item.productId)
            : []),
        ]
          .map((id) => String(id || "").trim())
          .filter(Boolean),
      ),
    );

    if (!ids.length) return;
    if (productId && ids.includes(productId)) {
      throw new AppError("Product cannot reference itself", 400);
    }

    const found = await this.productRepository.findByIds(ids);
    const foundIds = new Set(
      found.map((product) => String(product._id || product.id)),
    );
    const missing = ids.find((id) => !foundIds.has(id));
    if (missing) {
      throw new AppError(`Referenced product not found: ${missing}`, 400);
    }
  }

  async validateCollectionReferences(collectionIds = []) {
    const ids = Array.from(
      new Set(
        (Array.isArray(collectionIds) ? collectionIds : [])
          .map((id) => String(id || "").trim())
          .filter(Boolean),
      ),
    );
    if (!ids.length) return;

    const collection = mongoose.connection.collection("collections");
    const found = await collection
      .find({
        $or: [
          {
            _id: {
              $in: ids
                .filter((id) => mongoose.Types.ObjectId.isValid(id))
                .map((id) => new mongoose.Types.ObjectId(id)),
            },
          },
          { slug: { $in: ids } },
          { name: { $in: ids } },
        ],
      })
      .project({ _id: 1, slug: 1, name: 1 })
      .toArray();
    const foundIds = new Set(
      found
        .flatMap((item) => [
          String(item._id || ""),
          String(item.slug || ""),
          String(item.name || ""),
        ])
        .filter(Boolean),
    );
    const missing = ids.find((id) => !foundIds.has(id));
    if (missing) {
      throw new AppError(`Referenced collection not found: ${missing}`, 400);
    }
  }

  // ─── Type-specific validation ─────────────────────────────────────────────

  _validateProductType(productType, payload) {
    if (productType === PRODUCT_TYPE.BUNDLE) {
      if (
        !Array.isArray(payload.bundleItems) ||
        payload.bundleItems.length === 0
      ) {
        throw new AppError(
          "Bundle products require at least one bundle item",
          400,
        );
      }
    }
    if (productType === PRODUCT_TYPE.DIGITAL) {
      if (!payload.digital?.fileUrl && !payload.digital?.previewUrl) {
        logger.warn("Digital product created without file URL");
      }
    }
    if (productType === PRODUCT_TYPE.SUBSCRIPTION) {
      if (
        !payload.subscription?.recurringPrice &&
        payload.subscription?.recurringPrice !== 0
      ) {
        throw new AppError(
          "Subscription products require a recurring price",
          400,
        );
      }
    }
  }

  async resolveProductOrganization(
    payload = {},
    actor = {},
    sellerId,
    existingProduct = null,
  ) {
    const requestedOrganizationId =
      payload.organizationId ||
      payload.organization_id ||
      actor.organizationId ||
      existingProduct?.organizationId ||
      existingProduct?.organization_id ||
      null;

    if (!requestedOrganizationId) {
      throw new AppError("organizationId is required for seller products", 400);
    }

    const requireApproved = isSellerRole(actor);
    const organization =
      await sellerOrganizationService.assertOrganizationForSeller(
        sellerId,
        requestedOrganizationId,
        { requireApproved },
      );

    return {
      organizationId: organization.id,
      organizationSnapshot:
        sellerOrganizationService.buildSnapshot(organization),
    };
  }

  assertOrganizationChangeAllowed(existingProduct, payload = {}, actor = {}) {
    if (!Object.prototype.hasOwnProperty.call(payload, "organizationId"))
      return;
    const current = String(existingProduct.organizationId || "");
    const next = String(payload.organizationId || "");
    if (current && next && current !== next) {
      throw new AppError(
        "Product organization cannot be changed after creation",
        409,
      );
    }
  }

  resolveSellerForOrganizationAssignment(
    existingProduct,
    payload = {},
    actor = {},
  ) {
    const currentSellerId = String(existingProduct.sellerId || "");
    const requestedSellerId = String(payload.sellerId || "");

    if (isSellerRole(actor)) {
      const actorSellerId = String(actor.ownerSellerId || actor.userId || "");
      if (requestedSellerId && requestedSellerId !== actorSellerId) {
        throw new AppError("Product seller cannot be changed", 403);
      }
      return currentSellerId || actorSellerId;
    }

    return requestedSellerId || currentSellerId || String(actor.userId || "");
  }

  assertSellerChangeAllowed(existingProduct, payload = {}, actor = {}) {
    if (!Object.prototype.hasOwnProperty.call(payload, "sellerId")) return;

    const currentSellerId = String(existingProduct.sellerId || "");
    const requestedSellerId = String(payload.sellerId || "");
    if (
      !requestedSellerId ||
      !currentSellerId ||
      requestedSellerId === currentSellerId
    )
      return;

    if (isSellerRole(actor)) {
      throw new AppError("Product seller cannot be changed", 403);
    }
    if (existingProduct.organizationId) {
      throw new AppError(
        "Product seller cannot be changed after organization assignment",
        409,
      );
    }
    if (!payload.organizationId) {
      throw new AppError(
        "organizationId is required when assigning a product to another seller",
        400,
      );
    }
  }

  // ─── Create ───────────────────────────────────────────────────────────────

  async validateProductName(title, sellerId, existingProduct = null) {
    const words = String(title || "").trim().split(/\s+/u).filter(Boolean);
    if (!words.length) return;
    // Match legacy names too, including leading/trailing and repeated whitespace.
    const filter = {
      sellerId: String(sellerId),
      title: new RegExp(`^\\s*${words.map(escapeRegExp).join("\\s+")}\\s*$`, "i"),
    };
    if (existingProduct?._id) filter._id = { $ne: existingProduct._id };
    if (await this.productRepository.findOne(filter)) {
      throw new AppError("A product with this name already exists for this seller. Please use a different product name.", 409);
    }
  }

  async createProduct(payload, actor) {
    const isSeller = isSellerRole(actor);
    const sellerId = isSeller
      ? actor.ownerSellerId || actor.userId
      : payload.sellerId || actor.userId;
    const organizationContext = await this.resolveProductOrganization(
      payload,
      actor,
      sellerId,
    );

    payload = this.normalizeProductMedia(payload);
    payload = this.normalizeProductVariants(payload);
    payload = this.syncRootAndDefaultVariant(payload);
    // Product prices are always GST-inclusive so checkout extracts GST from
    // the displayed price instead of adding tax on top of it.
    payload = {
      ...payload,
      gstInclusive: true,
    };
    payload.warranty = this.normalizeWarranty(payload.warranty, {}, {
      forceSellerShipping: isSeller,
    });
    payload = await this.normalizeProductCompliance(payload, actor);
    payload = this.normalizeAndValidateManualAttributes(payload);
    const productType =
      payload.hasVariants === true || (payload.variants || []).length > 0
        ? PRODUCT_TYPE.VARIABLE
        : payload.productType || PRODUCT_TYPE.SIMPLE;

    const categoryKey = payload.categoryId || payload.category;
    const category = await this.platformRepository.getCategory(categoryKey);
    if (
      !category ||
      category.active === false ||
      category.approvalStatus === "pending" ||
      category.approvalStatus === "rejected"
    ) {
      throw new AppError("Category must be an active approved master record", 400);
    }

    this.validateDynamicAttributes(
      this.normalizeCategoryAttributes(category),
      payload.attributes || {},
    );
    this.validateVariants(payload.variants || [], payload.options || [], {
      activating: payload.status === PRODUCT_STATUS.ACTIVE,
    });
    await this.validateProductName(payload.title, sellerId);
    await this.validateProductSkusAndImages(payload, sellerId);
    this.validatePricing(payload);
    await this.validateProductReferences(payload, actor);
    this._validateProductType(productType, payload);

    const status =
      payload.status === PRODUCT_STATUS.ACTIVE
        ? PRODUCT_STATUS.ACTIVE
        : PRODUCT_STATUS.DRAFT;

    const hasVariants =
      payload.hasVariants === true || (payload.variants || []).length > 0;

    const product = await this.productRepository.create({
      ...payload,
      categoryId: payload.categoryId || payload.category,
      productType,
      status,
      approvalStatus: PRODUCT_APPROVAL_STATUS.PENDING,
      sellerId,
      organizationId: organizationContext.organizationId,
      organizationSnapshot: organizationContext.organizationSnapshot,
      storeId: payload.storeId || null,
      warehouseId: payload.warehouseId || null,
      hasVariants,
      slug: slugify(`${payload.title}-${Date.now()}`, {
        lower: true,
        strict: true,
      }),
      moderation: {
        submittedAt: status === PRODUCT_STATUS.ACTIVE ? new Date() : null,
        notes:
          status === PRODUCT_STATUS.DRAFT
            ? "Product details are saved as draft."
            : "Product submitted for approval.",
        checklist: {
          titleVerified: false,
          categoryVerified: false,
          complianceVerified: false,
          mediaVerified: false,
          pricingVerified: false,
          inventoryVerified: false,
        },
      },
      createdBy: actor.userId,
      revisionStatus: PRODUCT_REVISION_WORKFLOW_STATUS.NONE,
      statusHistory: [
        this.buildStatusHistoryEntry({
          fromStatus: null,
          toStatus: status,
          actor,
          reason: "product_created",
        }),
      ],
    });

    if (
      product.status === PRODUCT_STATUS.ACTIVE &&
      product.approvalStatus === PRODUCT_APPROVAL_STATUS.APPROVED
    ) {
      this._indexProduct(product);
    }
    this._invalidateProductCache();

    await this.notifyAdminOfSellerProduct(product, actor, "created");
    return product;
  }

  async notifyAdminOfSellerProduct(product, actor, action) {
    if (!isSellerRole(actor)) return;
    await eventPublisher.publish(makeEvent(DOMAIN_EVENTS.PRODUCT_SUBMITTED_V1, {
      productId: String(product._id || product.id),
      sellerId: String(product.sellerId || actor.ownerSellerId || actor.userId),
      productName: product.title,
      action,
      status: product.status,
      approvalStatus: product.approvalStatus,
      viewUrl: "/app/products",
    }, { source: "product-module", aggregateId: String(product._id || product.id) }));
  }

  // ─── Update ───────────────────────────────────────────────────────────────

  async updateProduct(productId, payload, actor) {
    const existingProduct = await this.productRepository.findById(productId);
    if (!existingProduct) throw new AppError("Product not found", 404);

    if (
      isSellerRole(actor) &&
      Object.prototype.hasOwnProperty.call(payload, "approvalStatus")
    ) {
      throw new AppError("Only an admin can approve or reject a product", 403);
    }

    if (
      isSellerRole(actor) &&
      existingProduct.sellerId !== (actor.ownerSellerId || actor.userId)
    ) {
      throw new AppError("Permission denied", 403);
    }
    if (
      isScopedSellerRole(actor) &&
      String(existingProduct.createdBy || "") !== String(actor.userId || "")
    ) {
      throw new AppError("Permission denied", 403);
    }
    if (
      isSellerRole(actor) &&
      actor.organizationId &&
      String(existingProduct.organizationId || "") !==
        String(actor.organizationId)
    ) {
      throw new AppError(
        "Product does not belong to the selected organization",
        403,
      );
    }
    this.assertOrganizationChangeAllowed(existingProduct, payload, actor);
    this.assertSellerChangeAllowed(existingProduct, payload, actor);
    if (!existingProduct.organizationId && payload.organizationId) {
      const sellerId = this.resolveSellerForOrganizationAssignment(
        existingProduct,
        payload,
        actor,
      );
      const organizationContext = await this.resolveProductOrganization(
        payload,
        actor,
        sellerId,
        existingProduct,
      );
      payload.sellerId = sellerId;
      payload.organizationId = organizationContext.organizationId;
      payload.organizationSnapshot = organizationContext.organizationSnapshot;
    } else {
      delete payload.sellerId;
      delete payload.organizationId;
      delete payload.organizationSnapshot;
    }

    payload = this.normalizeProductMedia(payload);
    payload = this.normalizeProductVariants(payload);
    payload = this.syncRootAndDefaultVariant(payload, existingProduct);
    // Preserve the catalog's GST-inclusive pricing rule on every update,
    // including partial API updates that omit gstInclusive or send false.
    payload.gstInclusive = true;
    payload.warranty = this.normalizeWarranty(
      payload.warranty,
      existingProduct.warranty,
      { forceSellerShipping: isSellerRole(actor) },
    );
    payload = this.normalizeAndValidateManualAttributes(
      payload,
      payload.metadata?.attributesManual ??
        existingProduct.metadata?.attributesManual,
    );
    payload = await this.normalizeProductCompliance(
      payload,
      actor,
      existingProduct,
    );
    await this.validateProductReferences(payload, actor, existingProduct);

    const categoryKey =
      payload.categoryId ||
      payload.category ||
      existingProduct.categoryId ||
      existingProduct.category;
    const category = await this.platformRepository.getCategory(categoryKey);
    if (
      !category ||
      category.active === false ||
      category.approvalStatus === "pending" ||
      category.approvalStatus === "rejected"
    ) {
      throw new AppError("Category must be an active approved master record", 400);
    }

    const nextAttributes =
      payload.attributes || existingProduct.attributes || {};
    this.validateDynamicAttributes(
      this.normalizeCategoryAttributes(category),
      nextAttributes,
    );
    const nextOptions = payload.options || existingProduct.options || [];
    this.validateVariants(
      payload.variants || existingProduct.variants || [],
      nextOptions,
      {
        activating:
          (payload.status || existingProduct.status) === PRODUCT_STATUS.ACTIVE,
      },
    );
    await this.validateProductName(
      payload.title ?? existingProduct.title,
      existingProduct.sellerId,
      existingProduct,
    );
    await this.validateProductSkusAndImages(
      payload,
      existingProduct.sellerId,
      existingProduct,
    );
    this.validatePricing(payload, existingProduct);
    await this.validateProductReferences(
      {
        ...this.toPlainObject(existingProduct),
        ...payload,
        options: nextOptions,
      },
      actor,
      existingProduct,
    );

    const productType =
      payload.hasVariants === true ||
      (payload.variants || existingProduct.variants || []).length > 0
        ? PRODUCT_TYPE.VARIABLE
        : payload.productType ||
          existingProduct.productType ||
          PRODUCT_TYPE.SIMPLE;
    this._validateProductType(productType, {
      ...existingProduct.toObject(),
      ...payload,
    });

    const hasVariants =
      payload.hasVariants !== undefined
        ? payload.hasVariants
        : (Array.isArray(payload.variants) && payload.variants.length > 0) ||
          existingProduct.hasVariants;

    const updatePayload = {
      ...payload,
      ...(payload.categoryId || payload.category
        ? { categoryId: payload.categoryId || payload.category }
        : {}),
      hasVariants,
      lastUpdatedBy: actor.userId,
      version: (existingProduct.version || 1) + 1,
    };

    if (!PRODUCT_REVISIONS_ENABLED) {
      updatePayload.revisionStatus = PRODUCT_REVISION_WORKFLOW_STATUS.NONE;
      updatePayload.pendingRevisionId = null;
    }

    // An approved product remains unchanged and customer-visible while the
    // seller's edits wait in a separate revision for admin review.
    if (
      PRODUCT_REVISIONS_ENABLED &&
      isSellerRole(actor) &&
      existingProduct.status === PRODUCT_STATUS.ACTIVE &&
      existingProduct.approvalStatus === PRODUCT_APPROVAL_STATUS.APPROVED
    ) {
      return this.createPendingRevision(existingProduct, updatePayload, actor);
    }

    if (
      updatePayload.approvalStatus &&
      updatePayload.approvalStatus !== existingProduct.approvalStatus
    ) {
      const isApproval =
        updatePayload.approvalStatus === PRODUCT_APPROVAL_STATUS.APPROVED;
      const isRejection =
        updatePayload.approvalStatus === PRODUCT_APPROVAL_STATUS.REJECTED;
      this.assertCanReviewProductStatus(
        actor,
        isApproval
          ? PRODUCT_STATUS.ACTIVE
          : isRejection
            ? PRODUCT_STATUS.REJECTED
            : PRODUCT_STATUS.INACTIVE,
      );

      if (isApproval) {
        await this.assertProductBrandAndHsnApproved({
          ...existingProduct.toObject(),
          ...updatePayload,
        });
        updatePayload.status = PRODUCT_STATUS.ACTIVE;
        updatePayload.approvedBy = actor.userId;
        updatePayload.approvedAt = new Date();
        updatePayload.publishedAt = existingProduct.publishedAt || new Date();
        updatePayload.rejectionReason = null;
      } else if (isRejection) {
        updatePayload.status = PRODUCT_STATUS.INACTIVE;
        updatePayload.approvedBy = null;
        updatePayload.approvedAt = null;
      }

      updatePayload.moderation = {
        ...(existingProduct.moderation?.toObject?.() ||
          existingProduct.moderation ||
          {}),
        reviewedAt: new Date(),
        reviewedBy: actor.userId,
        rejectionReason: isRejection ? payload.rejectionReason || null : null,
        notes: payload.notes || null,
        checklist: existingProduct.moderation?.checklist || {},
      };
    }

    // Editing and resubmitting a rejected product starts a fresh review. It
    // remains excluded from every customer query until an admin approves it.
    if (
      isSellerRole(actor) &&
      existingProduct.approvalStatus === PRODUCT_APPROVAL_STATUS.REJECTED &&
      payload.status &&
      payload.status !== PRODUCT_STATUS.DRAFT
    ) {
      updatePayload.status = PRODUCT_STATUS.ACTIVE;
      updatePayload.approvalStatus = PRODUCT_APPROVAL_STATUS.PENDING;
      updatePayload.rejectionReason = null;
      updatePayload["moderation.submittedAt"] = new Date();
      updatePayload["moderation.rejectionReason"] = null;
      updatePayload["moderation.notes"] =
        "Product resubmitted for admin approval.";
    }

    // if (
    //   isSellerRole(actor) &&
    //   existingProduct.status === PRODUCT_STATUS.ACTIVE
    // ) {
    //   return this.createPendingRevision(existingProduct, updatePayload, actor);
    // }

    // if (isSellerRole(actor)) {
    //   const requestedStatus = payload.status;
    //   const shouldSubmitForReview =
    //     existingProduct.status === PRODUCT_STATUS.REJECTED ||
    //     (
    //       requestedStatus !== undefined &&
    //       requestedStatus !== PRODUCT_STATUS.DRAFT
    //     );

    //   if (shouldSubmitForReview) {
    //     updatePayload.status = PRODUCT_STATUS.PENDING_APPROVAL;
    //     updatePayload.rejectionReason = null;
    //     updatePayload["moderation.submittedAt"] = new Date();
    //     updatePayload["moderation.rejectionReason"] = null;
    //     updatePayload["moderation.notes"] = null;
    //     if (existingProduct.status === PRODUCT_STATUS.REJECTED) {
    //       updatePayload["moderation.revisionCount"] =
    //         (existingProduct.moderation?.revisionCount || 0) + 1;
    //     }
    //   } else if (requestedStatus === PRODUCT_STATUS.DRAFT) {
    //     updatePayload.status = PRODUCT_STATUS.DRAFT;
    //   }
    // }

    if (
      updatePayload.status &&
      updatePayload.status !== existingProduct.status
    ) {
      updatePayload.statusHistory = this.appendStatusHistory(existingProduct, {
        fromStatus: existingProduct.status,
        toStatus: updatePayload.status,
        actor,
        reason:
          payload.rejectionReason || payload.reason || "product_status_updated",
      });
    }

    const updatedProduct = await this.productRepository.update(
      productId,
      updatePayload,
    );

    if (
      updatedProduct.status === PRODUCT_STATUS.ACTIVE &&
      updatedProduct.approvalStatus === PRODUCT_APPROVAL_STATUS.APPROVED
    ) {
      this._indexProduct(updatedProduct);
    } else {
      this._deleteFromIndex(productId);
    }
    this._invalidateProductCache();

    await this.notifyAdminOfSellerProduct(updatedProduct, actor, "updated");
    return updatedProduct;
  }

  // ─── Product revisions ───────────────────────────────────────────────────

  sanitizeRevisionChanges(payload = {}) {
    const blocked = new Set([
      "approvedAt",
      "approvedBy",
      "createdBy",
      "lastUpdatedBy",
      "moderation",
      "pendingRevisionId",
      "publishedAt",
      "rejectionReason",
      "revisionStatus",
      "status",
      "statusHistory",
      "version",
    ]);
    return Object.entries(payload).reduce((acc, [key, value]) => {
      if (!blocked.has(key)) acc[key] = value;
      return acc;
    }, {});
  }

  getChangedFields(existingProduct, changes = {}) {
    const existing = this.toPlainObject(existingProduct);
    return Object.keys(changes).filter((key) => {
      if (changes[key] === undefined) return false;
      return (
        JSON.stringify(existing[key] ?? null) !==
        JSON.stringify(changes[key] ?? null)
      );
    });
  }

  async createPendingRevision(existingProduct, updatePayload, actor) {
    const productId = String(existingProduct._id || existingProduct.id);
    const draftChanges = this.sanitizeRevisionChanges(updatePayload);
    const changedFields = this.getChangedFields(existingProduct, draftChanges);

    if (!changedFields.length) {
      const product = this.toPlainObject(existingProduct);
      return { ...product, pendingRevision: null };
    }

    const pendingRevision =
      await this.productRepository.findPendingRevision(productId);
    const revisionPayload = {
      productId,
      sellerId: existingProduct.sellerId,
      organizationId:
        existingProduct.organizationId || draftChanges.organizationId || null,
      organizationSnapshot:
        existingProduct.organizationSnapshot ||
        draftChanges.organizationSnapshot ||
        {},
      baseVersion: existingProduct.version || 1,
      draftChanges,
      changedFields,
      status: PRODUCT_REVISION_STATUS.PENDING,
      submittedBy: actor.userId,
      submittedByRole: actor.role,
      submittedAt: new Date(),
    };

    const revision = pendingRevision
      ? await this.productRepository.updateRevision(
          pendingRevision._id,
          revisionPayload,
        )
      : await this.productRepository.createRevision(revisionPayload);

    const product = await this.productRepository.update(productId, {
      pendingRevisionId: String(revision._id),
      revisionStatus: PRODUCT_REVISION_WORKFLOW_STATUS.CHANGE_PENDING,
      lastUpdatedBy: actor.userId,
      statusHistory: this.appendStatusHistory(existingProduct, {
        fromStatus: existingProduct.status,
        toStatus: existingProduct.status,
        fromRevisionStatus:
          existingProduct.revisionStatus ||
          PRODUCT_REVISION_WORKFLOW_STATUS.NONE,
        toRevisionStatus: PRODUCT_REVISION_WORKFLOW_STATUS.CHANGE_PENDING,
        actor,
        reason: "seller_active_product_revision_submitted",
        changedFields,
        revisionId: revision._id,
      }),
      "moderation.revisionCount":
        (existingProduct.moderation?.revisionCount || 0) + 1,
      "moderation.submittedAt": new Date(),
    });

    this._invalidateProductCache();

    return {
      ...this.toPlainObject(product),
      pendingRevision: this.toPlainObject(revision),
    };
  }

  async listProductRevisions(productId, query = {}, actor = {}) {
    const product = await this.productRepository.findById(productId);
    if (!product) throw new AppError("Product not found", 404);
    this.assertCanAccessManagementProduct(product, actor);
    return this.productRepository.listRevisions(productId, query);
  }

  async reviewProductRevision(productId, revisionId, payload, actor) {
    const product = await this.productRepository.findById(productId);
    if (!product) throw new AppError("Product not found", 404);
    this.assertCanReviewProductStatus(actor, payload.status);

    const revision = await this.productRepository.findRevisionById(revisionId);
    if (
      !revision ||
      String(revision.productId) !== String(productId) ||
      revision.status !== PRODUCT_REVISION_STATUS.PENDING
    ) {
      throw new AppError("Pending product revision not found", 404);
    }

    const isApproval = payload.status === PRODUCT_STATUS.ACTIVE;
    const isRejection = payload.status === PRODUCT_STATUS.REJECTED;
    if (!isApproval && !isRejection) {
      throw new AppError("Revision review must approve or reject", 400);
    }
    if (isRejection && !payload.rejectionReason) {
      throw new AppError("Rejection reason is required", 400);
    }

    if (isRejection) {
      const updatedRevision = await this.productRepository.updateRevision(
        revisionId,
        {
          status: PRODUCT_REVISION_STATUS.REJECTED,
          reviewedBy: actor.userId,
          reviewedByRole: actor.role,
          reviewedAt: new Date(),
          rejectionReason: payload.rejectionReason,
          notes: payload.notes || null,
          checklist: payload.checklist || {},
        },
      );
      const updatedProduct = await this.productRepository.update(productId, {
        pendingRevisionId: null,
        revisionStatus: PRODUCT_REVISION_WORKFLOW_STATUS.NONE,
        lastUpdatedBy: actor.userId,
        rejectionReason: payload.rejectionReason,
        statusHistory: this.appendStatusHistory(product, {
          fromStatus: product.status,
          toStatus: product.status,
          fromRevisionStatus:
            product.revisionStatus ||
            PRODUCT_REVISION_WORKFLOW_STATUS.CHANGE_PENDING,
          toRevisionStatus: PRODUCT_REVISION_WORKFLOW_STATUS.NONE,
          actor,
          reason: payload.rejectionReason,
          changedFields: revision.changedFields || [],
          revisionId,
        }),
        "moderation.reviewedAt": new Date(),
        "moderation.reviewedBy": actor.userId,
        "moderation.rejectionReason": payload.rejectionReason,
        "moderation.notes": payload.notes || null,
      });
      this._invalidateProductCache();
      return {
        ...this.toPlainObject(updatedProduct),
        reviewedRevision: this.toPlainObject(updatedRevision),
      };
    }

    const nextVersion = (product.version || 1) + 1;
    const updatePayload = {
      ...revision.draftChanges,
      pendingRevisionId: null,
      revisionStatus: PRODUCT_REVISION_WORKFLOW_STATUS.NONE,
      lastUpdatedBy: actor.userId,
      version: nextVersion,
      status: PRODUCT_STATUS.ACTIVE,
      publishedAt: product.publishedAt || new Date(),
      approvedBy: actor.userId,
      approvedAt: new Date(),
      rejectionReason: null,
      statusHistory: this.appendStatusHistory(product, {
        fromStatus: product.status,
        toStatus: PRODUCT_STATUS.ACTIVE,
        fromRevisionStatus:
          product.revisionStatus ||
          PRODUCT_REVISION_WORKFLOW_STATUS.CHANGE_PENDING,
        toRevisionStatus: PRODUCT_REVISION_WORKFLOW_STATUS.NONE,
        actor,
        reason: "product_revision_approved",
        changedFields: revision.changedFields || [],
        revisionId,
      }),
      moderation: {
        ...(product.moderation?.toObject?.() || product.moderation || {}),
        reviewedAt: new Date(),
        reviewedBy: actor.userId,
        rejectionReason: null,
        notes: payload.notes || null,
        checklist: payload.checklist || product.moderation?.checklist || {},
      },
    };

    const updatedProduct = await this.productRepository.update(
      productId,
      updatePayload,
    );
    const updatedRevision = await this.productRepository.updateRevision(
      revisionId,
      {
        status: PRODUCT_REVISION_STATUS.APPROVED,
        reviewedBy: actor.userId,
        reviewedByRole: actor.role,
        reviewedAt: new Date(),
        notes: payload.notes || null,
        checklist: payload.checklist || {},
        targetVersion: nextVersion,
        publishedVersion: nextVersion,
      },
    );

    this._indexProduct(updatedProduct);
    this._invalidateProductCache();

    return {
      ...this.toPlainObject(updatedProduct),
      reviewedRevision: this.toPlainObject(updatedRevision),
    };
  }

  // ─── List ─────────────────────────────────────────────────────────────────

  buildProductWithActiveDeal(product = {}, deal = null) {
    const plain = this.toPlainObject(product);
    if (!deal) return plain;
    const projected = projectDealVariant(plain, deal);
    if (!projected) return plain;
    const badge = deal.metadata?.dealBadge || deal.metadata?.badge || "Deal";
    return {
      ...projected,
      // Product detail retains the product title; cards identify the selected variant.
      title: plain.title,
      metadata: {
        ...(plain.metadata || {}),
        isDealProduct: true,
        dealBadge: badge,
      },
      deal: {
        dealId: deal.id || deal.dealId,
        title: deal.title,
        badge,
        dealNumber: deal.dealNumber,
        source: deal.metadata?.dealSource || null,
        dealType: deal.dealType,
        allocatedQuantity: Number(deal.allocatedQuantity || 0),
        soldQuantity: Number(deal.soldQuantity || 0),
        reservedQuantity: Number(deal.reservedQuantity || 0),
        remainingQuantity: Math.max(
          0,
          Number(deal.allocatedQuantity || 0) -
            Number(deal.soldQuantity || 0) -
            Number(deal.reservedQuantity || 0),
        ),
        maxQuantityPerOrder: deal.maxQuantityPerOrder,
        variantId: projected.variantId,
        variantSku: projected.variantSku,
        sellingPrice: projected.salePrice,
        catalogPrice: projected.mrp,
        startAt: deal.startAt,
        endAt: deal.endAt,
      },
    };
  }

  async enrichProductsWithActiveDeals(items = []) {
    const plainItems = items.map((item) => this.toPlainObject(item));
    const productIds = plainItems
      .map((item) => String(item._id || item.id || ""))
      .filter(Boolean);
    if (!productIds.length) return plainItems;

    const deals = await this.dealRepository
      .findActiveDealsForProducts(productIds)
      .catch(() => []);
    if (!deals.length) return plainItems;

    const dealByProductId = new Map(
      deals.map((deal) => [
        String(deal.productId || deal.product_id || ""),
        deal,
      ]),
    );
    return plainItems.map((item) =>
      this.buildProductWithActiveDeal(
        item,
        dealByProductId.get(String(item._id || item.id || "")),
      ),
    );
  }

  parseProductFilterValues(value) {
    return splitFilterValues(value);
  }

  async resolveBrandFilterValues(value) {
    const rawValues = this.parseProductFilterValues(value);
    const matches = new Set();

    const addCandidate = (candidate) => {
      const normalized = String(candidate || "").trim();
      if (!normalized) return;
      matches.add(normalized);
      matches.add(normalized.toLowerCase());
      const slug = normalized
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      if (slug) matches.add(slug);
    };

    for (const candidate of rawValues) {
      addCandidate(candidate);
    }

    const primaryValue = rawValues[0] || value;
    const brandRecord = await this.platformRepository
      .getBrandByValue(primaryValue)
      .catch(() => null);
    if (brandRecord) {
      for (const candidate of [
        brandRecord?._id,
        brandRecord?._id ? String(brandRecord._id) : "",
        brandRecord?.name,
        brandRecord?.nameKey,
        brandRecord?.slug,
      ]) {
        addCandidate(candidate);
      }
    }

    return [...matches].filter(Boolean);
  }

  normalizeProductFilterText(value) {
    return String(value || "")
      .trim()
      .toLowerCase();
  }

  parseProductRatingFilter(value) {
    return this.parseProductFilterValues(value)
      .map((item) => {
        const match = String(item).match(/\d+(\.\d+)?/);
        return match ? Number(match[0]) : NaN;
      })
      .filter((rating) => Number.isFinite(rating) && rating > 0);
  }

  getProductAvailableStockValue(product = {}) {
    const variants = Array.isArray(product.variants) ? product.variants : [];
    const variantStock = variants
      .filter(
        (variant) =>
          variant?.status !== "inactive" && variant?.status !== "out_of_stock",
      )
      .map((variant) => {
        const available = variant.availableStock ?? variant.available_stock;
        if (available !== undefined && available !== null && available !== "")
          return Number(available);
        return Number(variant.stock || 0) - Number(variant.reservedStock || 0);
      })
      .filter((value) => Number.isFinite(value));

    if (variantStock.length)
      return variantStock.reduce(
        (total, value) => total + Math.max(0, value),
        0,
      );

    const available = product.availableStock ?? product.available_stock;
    if (available !== undefined && available !== null && available !== "")
      return Number(available);
    return Number(product.stock || 0) - Number(product.reservedStock || 0);
  }

  matchesProductDeliveryFilter(product = {}, type = "") {
    const shipping = product.shipping || {};
    if (type === "free") {
      const charge = shipping.shippingCharge ?? shipping.additionalCost;
      return (
        shipping.freeShipping === true ||
        (charge !== undefined && charge !== null && Number(charge) === 0)
      );
    }
    if (type === "express") {
      return (
        shipping.expressDelivery === true ||
        shipping.express_delivery === true ||
        shipping.isExpress === true ||
        String(shipping.shippingMethod || shipping.shippingClass || "")
          .toLowerCase()
          .includes("express") ||
        Number(
          shipping.estimatedDaysMax ??
            shipping.estimatedDaysMin ??
            shipping.processingDays ??
            Infinity,
        ) <= 2
      );
    }
    return true;
  }

  productMatchesPostFilters(product = {}, query = {}) {
    const outOfStock =
      query.out_of_stock === "true" || query.outOfStock === "true";
    if (outOfStock && this.getProductAvailableStockValue(product) > 0)
      return false;

    if (
      (query.free_delivery === "true" || query.freeDelivery === "true") &&
      !this.matchesProductDeliveryFilter(product, "free")
    )
      return false;
    if (
      (query.express_delivery === "true" || query.expressDelivery === "true") &&
      !this.matchesProductDeliveryFilter(product, "express")
    )
      return false;

    return true;
  }

  hasProductPostFilters(query = {}) {
    return (
      query.out_of_stock === "true" ||
      query.outOfStock === "true" ||
      query.free_delivery === "true" ||
      query.freeDelivery === "true" ||
      query.express_delivery === "true" ||
      query.expressDelivery === "true"
    );
  }

  async buildProductFacets(
    filter = {},
    projection = PRODUCT_LIST_PROJECTION,
    query = {},
  ) {
    const facetResult = await this.productRepository.paginate(
      filter,
      {
        page: 1,
        limit: 500,
        skip: 0,
        sortBy: "newest",
        sortDir: "desc",
      },
      {
        projection: {
          ...projection,
          variants: 1,
          hasVariants: 1,
        },
        lean: true,
      },
    );

    const items = (facetResult.items || []).filter((product) =>
      this.productMatchesPostFilters(product, query),
    );
    const categoryCounts = new Map();
    const brandCounts = new Map();
    const ratingCounts = new Map([
      ["5", 0],
      ["4", 0],
      ["3", 0],
      ["2", 0],
      ["1", 0],
    ]);
    const availability = { inStock: 0, outOfStock: 0 };
    let minPrice = null;
    let maxPrice = null;

    items.forEach((product) => {
      const categoryKey = String(
        product.categoryId || product.category_id || product.category || "",
      ).trim();
      if (categoryKey)
        categoryCounts.set(
          categoryKey,
          (categoryCounts.get(categoryKey) || 0) + 1,
        );

      const brand = String(
        product.brandName || product.brand || product.brand_id || "",
      ).trim();
      if (brand) brandCounts.set(brand, (brandCounts.get(brand) || 0) + 1);

      const rating = Number(
        product.rating ?? product.averageRating ?? product.avgRating ?? 0,
      );
      [5, 4, 3, 2, 1].forEach((stars) => {
        if (rating >= stars)
          ratingCounts.set(
            String(stars),
            (ratingCounts.get(String(stars)) || 0) + 1,
          );
      });

      if (this.getProductAvailableStockValue(product) > 0)
        availability.inStock += 1;
      else availability.outOfStock += 1;

      const price = Number(
        product.salePrice ?? product.price ?? product.sellingPrice ?? 0,
      );
      if (Number.isFinite(price) && price > 0) {
        minPrice = minPrice === null ? price : Math.min(minPrice, price);
        maxPrice = maxPrice === null ? price : Math.max(maxPrice, price);
      }
    });

    const categoryLabelByKey = new Map();
    await Promise.all(
      [...categoryCounts.keys()].map(async (categoryKey) => {
        const category = await this.platformRepository
          .getCategory(categoryKey)
          .catch(() => null);
        categoryLabelByKey.set(categoryKey, category?.title || categoryKey);
      }),
    );

    const brandReferences =
      await this.platformRepository.resolveBrandReferences([
        ...brandCounts.keys(),
      ]);

    return {
      total: items.length,
      categories: [...categoryCounts.entries()].map(([value, count]) => ({
        value,
        label: categoryLabelByKey.get(value) || value,
        count,
      })),
      brands: [...brandCounts.entries()]
        .map(([value, count]) => {
          const record = brandReferences.get(value.toLowerCase());
          return {
            value,
            label: record?.name || (/^[a-f\d]{24}$/i.test(value) ? "" : value),
            count,
          };
        })
        .filter((brand) => brand.label),
      ratings: [...ratingCounts.entries()].map(([value, count]) => ({
        value,
        label: `${value}★ & up`,
        count,
      })),
      availability,
      price: {
        min: minPrice,
        max: maxPrice,
      },
    };
  }

  async listProducts(query, { publicOnly = true, actor = null } = {}) {
    const pagination = {
      ...getPage(query),
      sortBy: query.sortBy || query.sort,
      sortDir: query.sortDir,
    };
    const filter = {};
    let revisionFilterPendingIds = [];

    const category =
      query.category_id ||
      query.categoryId ||
      query.categorySlug ||
      query.category;
    if (category) {
      const selectedCategories = this.parseProductFilterValues(category);
      const categoryMatches = [];

      for (const selectedCategory of selectedCategories) {
        const categoryReference = String(selectedCategory || "").trim();
        const normalizedCategory = normalizeCategoryKey(selectedCategory);
        if (!categoryReference || !normalizedCategory) continue;

        const descendantKeys = await remember(
          `categories:descendants:${categoryReference}`,
          300,
          async () => {
            const exactMatches = await this.platformRepository
              .getCategoryDescendantKeys(categoryReference)
              .catch(() => []);
            if (
              exactMatches.length ||
              categoryReference === normalizedCategory
            ) {
              return exactMatches;
            }
            return this.platformRepository
              .getCategoryDescendantKeys(normalizedCategory)
              .catch(() => []);
          },
        );

        if (descendantKeys.length) {
          categoryMatches.push(...descendantKeys);
        } else {
          categoryMatches.push(categoryReference);
          categoryMatches.push(
            new RegExp(`^${escapeRegExp(normalizedCategory)}(?:-|$)`, "i"),
          );
        }
      }

      if (categoryMatches.length) {
        const uniqueCategoryMatches = [...new Set(categoryMatches)];
        filter.$and = [
          ...(filter.$and || []),
          {
            $or: [
              { category: { $in: uniqueCategoryMatches } },
              { categoryId: { $in: uniqueCategoryMatches } },
            ],
          },
        ];
      }
    }
    if (query.hsnCode) filter.hsnCode = query.hsnCode;
    if (query.color) filter.color = query.color;
    if (query.productFamilyCode || query.family || query.familyCode) {
      filter.productFamilyCode =
        query.productFamilyCode || query.family || query.familyCode;
    }
    if (query.sku) filter.sku = query.sku;
    if (query.brand) {
      const brands = await this.resolveBrandFilterValues(query.brand);
      const regexes = brands.map(
        (brand) => new RegExp(`^${escapeRegExp(brand)}$`, "i"),
      );
      filter.brand = regexes.length > 1 ? { $in: regexes } : regexes[0];
    }
    if (query.sellerId) filter.sellerId = query.sellerId;
    const organizationId = query.organizationId || actor?.organizationId;
    if (organizationId) filter.organizationId = organizationId;
    if (query.storeId) filter.storeId = query.storeId;
    if (query.warehouseId) filter.warehouseId = query.warehouseId;
    if (query.productType) filter.productType = query.productType;
    if (query.hasVariants !== undefined) {
      filter.hasVariants =
        query.hasVariants === true || query.hasVariants === "true";
    }
    if (!publicOnly && query.visibility) filter.visibility = query.visibility;
    if (query.tags)
      filter.tags = { $in: this.parseProductFilterValues(query.tags) };
    if (query.collectionIds || query.collection) {
      filter.collectionIds = {
        $in: this.parseProductFilterValues(
          query.collectionIds || query.collection,
        ),
      };
    }
    const merchandisingFilters = [];
    if (query.featured === true || query.featured === "true") {
      merchandisingFilters.push({ "metadata.featured": true });
    }
    if (query.bestSeller === true || query.bestSeller === "true") {
      merchandisingFilters.push({
        $or: [
          { "metadata.bestSeller": true },
          { "metadata.isBestSeller": true },
        ],
      });
    }
    if (query.newArrival === true || query.newArrival === "true") {
      merchandisingFilters.push({
        createdAt: { $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
      });
    }
    if (merchandisingFilters.length) {
      filter.$and = [
        ...(filter.$and || []),
        merchandisingFilters.length === 1
          ? merchandisingFilters[0]
          : { $or: merchandisingFilters },
      ];
    }
    const ratings = this.parseProductRatingFilter(
      query.min_rating ?? query.minRating ?? query.rating,
    );
    if (ratings.length) filter.rating = { $gte: Math.min(...ratings) };

    if (query.approvalStatus) {
      filter.approvalStatus = query.approvalStatus;
    }
    if (query.revisionStatus) {
      const normalizedRevisionStatus = normalizeRevisionWorkflowStatus(
        query.revisionStatus,
      );
      if (!normalizedRevisionStatus) {
        delete filter.$and;
      } else {
        const pendingRevisionProductIds =
          await this.productRepository.findPendingRevisionProductIds();
        const latestPendingRevisionProductIds =
          await this.productRepository.findLatestRevisionProductIdsByStatus(
            PRODUCT_REVISION_STATUS.PENDING,
          );
        revisionFilterPendingIds = [
          ...new Set(
            [
              ...pendingRevisionProductIds,
              ...latestPendingRevisionProductIds,
            ].map(String),
          ),
        ];
        const revisionFilter = buildRevisionStatusFilter({
          revisionStatus: normalizedRevisionStatus,
          pendingRevisionProductIds,
          latestPendingRevisionProductIds,
        });

        if (Object.keys(revisionFilter).length) {
          filter.$and = [...(filter.$and || []), revisionFilter];
        }
      }
    }
    if (query.revisionReviewStatus) {
      const productIds =
        await this.productRepository.findLatestRevisionProductIdsByStatus(
          query.revisionReviewStatus,
        );
      filter._id = { $in: productIds };
    }

    this.applyAttributeFilters(filter, query);

    const minPrice = query.min_price ?? query.minPrice;
    const maxPrice = query.max_price ?? query.maxPrice;
    if (minPrice !== undefined || maxPrice !== undefined) {
      if (publicOnly) {
        const conditions = [];
        if (minPrice !== undefined)
          conditions.push({
            $gte: [this.getPublicEffectivePriceExpression(), Number(minPrice)],
          });
        if (maxPrice !== undefined)
          conditions.push({
            $lte: [this.getPublicEffectivePriceExpression(), Number(maxPrice)],
          });
        this.appendExpressionFilter(
          filter,
          conditions.length === 1 ? conditions[0] : { $and: conditions },
        );
      } else {
        filter.price = {};
        if (minPrice !== undefined) filter.price.$gte = Number(minPrice);
        if (maxPrice !== undefined) filter.price.$lte = Number(maxPrice);
      }
    }

    this.applyDateFilters(filter, query);
    if (publicOnly) this.applyPublicDiscoveryFilters(filter, query);
    else this.applyStockFilters(filter, query);

    this.applySearchFilter(filter, query);

    if (query.country) filter["origin.country"] = query.country;
    if (query.state) filter["origin.state"] = query.state;
    if (query.city) filter["origin.city"] = query.city;

    if (!publicOnly) {
      if (
        query.includeAllStatuses === true ||
        query.includeAllStatuses === "true"
      ) {
        if (query.status) filter.status = query.status;
        if (
          !query.status &&
          query.includeArchived !== true &&
          query.includeArchived !== "true"
        ) {
          filter.status = { $in: Object.values(PRODUCT_STATUS) };
        }
      } else {
        filter.status = query.status || PRODUCT_STATUS.ACTIVE;

        if (
          !query.status &&
          query.includeArchived !== true &&
          query.includeArchived !== "true"
        ) {
          filter.status = { $in: Object.values(PRODUCT_STATUS) };
        }
      }

      const projection = buildProductListProjection(query);
      // JSON.stringify normally drops RegExp contents, making different
      // search terms share the same cached management listing.
      const cacheKey = `products:management:v4:${JSON.stringify(
        { filter, pagination, projection },
        (_key, value) => value instanceof RegExp
          ? { $regex: value.source, $options: value.flags }
          : value,
      )}`;
      const result = await remember(cacheKey, 30, () =>
        this.productRepository.paginate(filter, pagination, {
          projection,
          lean: true,
        }),
      );
      const normalizedRevisionStatus = normalizeRevisionWorkflowStatus(
        query.revisionStatus,
      );
      if (
        normalizedRevisionStatus ===
        PRODUCT_REVISION_WORKFLOW_STATUS.CHANGE_PENDING
      ) {
        const pendingIds = new Set(revisionFilterPendingIds);
        result.items = (result.items || []).map((product) =>
          pendingIds.has(String(product?._id || product?.id))
            ? {
                ...product,
                revisionStatus: PRODUCT_REVISION_WORKFLOW_STATUS.CHANGE_PENDING,
              }
            : product,
        );
      }
      const latestRevisions =
        await this.productRepository.findLatestRevisionsByProductIds(
          (result.items || []).map((product) => product?._id || product?.id),
        );
      const latestByProduct = new Map(
        latestRevisions.map((revision) => [
          String(revision.productId),
          revision,
        ]),
      );
      result.items = (result.items || []).map((product) => {
        const latestRevision = latestByProduct.get(
          String(product?._id || product?.id),
        );
        return latestRevision
          ? {
              ...product,
              latestRevisionStatus: latestRevision.status,
              latestRevisionId: latestRevision.revisionId,
              latestRevisionAt: latestRevision.createdAt,
            }
          : product;
      });
      return result;
    }

    const publicFilter = applyPublicProductFilter(filter);
    const discoveryView = ["cards", "facets"].includes(query.view)
      ? query.view
      : "full";
    if (discoveryView === "cards") {
      const cacheKey = `products:cards:${JSON.stringify({ query, pagination })}`;
      const result = await remember(cacheKey, 120, () =>
        this.productRepository.paginate(publicFilter, pagination, {
          projection: PRODUCT_CARD_PROJECTION,
          lean: true,
        }),
      );
      return {
        ...result,
        items: await this.enrichProductsWithActiveDeals(
          await this.decorateProductMasterReferences(result.items || []),
        ),
        facets: {},
      };
    }
    const projection = PRODUCT_CARD_PROJECTION;
    // Do not serialize publicFilter here: it contains the current time in the
    // publish/schedule predicates and would make every Redis key unique.
    const cacheKey = `products:${discoveryView}:${JSON.stringify({ query, pagination })}`;
    const result = await remember(
      cacheKey,
      discoveryView === "facets" ? 300 : 120,
      () =>
        this.productRepository.aggregatePublicCatalog(
          publicFilter,
          pagination,
          projection,
        ),
    );
    return {
      ...result,
      items:
        discoveryView === "facets"
          ? []
          : await this.enrichProductsWithActiveDeals(
              await this.decorateProductMasterReferences(result.items || []),
            ),
      facets: await this.decorateBrandFacets(result.facets || {}),
    };
  }

  async listSellerProducts(query, actor) {
    const pagination = {
      ...getPage(query),
      sortBy: query.sortBy || query.sort,
      sortDir: query.sortDir,
    };
    const sellerId = actor?.ownerSellerId || actor?.userId || null;
    const filter = {};
    let revisionFilterPendingIds = [];
    if (isScopedSellerRole(actor)) filter.createdBy = actor.userId;
    if (
      query.includeAllStatuses === true ||
      query.includeAllStatuses === "true"
    ) {
      if (query.status) filter.status = query.status;
      if (
        !query.status &&
        query.includeArchived !== true &&
        query.includeArchived !== "true"
      ) {
        filter.status = { $in: Object.values(PRODUCT_STATUS) };
      }
    } else if (query.status) {
      filter.status = query.status;
    } else {
      filter.status = { $in: Object.values(PRODUCT_STATUS) };
    }
    if (query.approvalStatus) filter.approvalStatus = query.approvalStatus;
    if (query.revisionStatus) {
      const normalizedRevisionStatus = normalizeRevisionWorkflowStatus(
        query.revisionStatus,
      );
      if (!normalizedRevisionStatus) {
        delete filter.$and;
      } else {
        const pendingRevisionProductIds =
          await this.productRepository.findPendingRevisionProductIds();
        const latestPendingRevisionProductIds =
          await this.productRepository.findLatestRevisionProductIdsByStatus(
            PRODUCT_REVISION_STATUS.PENDING,
          );
        revisionFilterPendingIds = [
          ...new Set(
            [
              ...pendingRevisionProductIds,
              ...latestPendingRevisionProductIds,
            ].map(String),
          ),
        ];
        const revisionFilter = buildRevisionStatusFilter({
          revisionStatus: normalizedRevisionStatus,
          pendingRevisionProductIds,
          latestPendingRevisionProductIds,
        });

        if (Object.keys(revisionFilter).length) {
          filter.$and = [...(filter.$and || []), revisionFilter];
        }
      }
    }
    if (query.revisionReviewStatus) {
      const productIds =
        await this.productRepository.findLatestRevisionProductIdsByStatus(
          query.revisionReviewStatus,
        );
      filter._id = { $in: productIds };
    }
    if (query.category) {
      const categoryKeys =
        await this.platformRepository.getCategoryDescendantKeys(query.category);
      filter.category = categoryKeys.length
        ? { $in: categoryKeys }
        : query.category;
    }
    if (query.sku) filter.sku = query.sku;
    if (query.brand) {
      const brands = await this.resolveBrandFilterValues(query.brand);
      const regexes = brands.map(
        (brand) => new RegExp(`^${escapeRegExp(brand)}$`, "i"),
      );
      filter.brand = regexes.length > 1 ? { $in: regexes } : regexes[0];
    }
    if (query.organizationId) filter.organizationId = query.organizationId;
    if (query.storeId) filter.storeId = query.storeId;
    if (query.warehouseId) filter.warehouseId = query.warehouseId;
    if (query.productFamilyCode || query.family || query.familyCode) {
      filter.productFamilyCode =
        query.productFamilyCode || query.family || query.familyCode;
    }
    if (query.productType) filter.productType = query.productType;
    if (query.hasVariants !== undefined) {
      filter.hasVariants =
        query.hasVariants === true || query.hasVariants === "true";
    }
    this.applyDateFilters(filter, query);
    this.applyStockFilters(filter, query);
    this.applyAttributeFilters(filter, query);
    this.applySearchFilter(filter, query);
    const result = await this.productRepository.paginateBySeller(
      sellerId,
      filter,
      pagination,
      {
        projection: buildProductListProjection(query),
        lean: true,
      },
    );
    const normalizedRevisionStatus = normalizeRevisionWorkflowStatus(
      query.revisionStatus,
    );
    if (
      normalizedRevisionStatus ===
      PRODUCT_REVISION_WORKFLOW_STATUS.CHANGE_PENDING
    ) {
      const pendingIds = new Set(revisionFilterPendingIds);
      result.items = (result.items || []).map((product) =>
        pendingIds.has(String(product?._id || product?.id))
          ? {
              ...product,
              revisionStatus: PRODUCT_REVISION_WORKFLOW_STATUS.CHANGE_PENDING,
            }
          : product,
      );
    }
    const latestRevisions =
      await this.productRepository.findLatestRevisionsByProductIds(
        (result.items || []).map((product) => product?._id || product?.id),
      );
    const latestByProduct = new Map(
      latestRevisions.map((revision) => [String(revision.productId), revision]),
    );
    result.items = (result.items || []).map((product) => {
      const latestRevision = latestByProduct.get(
        String(product?._id || product?.id),
      );
      return latestRevision
        ? {
            ...product,
            latestRevisionStatus: latestRevision.status,
            latestRevisionId: latestRevision.revisionId,
            latestRevisionAt: latestRevision.createdAt,
          }
        : product;
    });
    return result;
  }

  applySearchFilter(filter, query = {}) {
    const searchTerm = String(
      query.q || query.keyWord || query.search || "",
    ).trim();
    if (!searchTerm) return;

    const regex = new RegExp(escapeRegExp(searchTerm), "i");
    filter.$or = [
      { title: regex },
      { name: regex },
      { description: regex },
      { shortDescription: regex },
      { sku: regex },
      { brand: regex },
      { hsnCode: regex },
      { category: regex },
      { categoryId: regex },
      { productFamilyCode: regex },
      { tags: regex },
      { "variants.sku": regex },
      { "variants.title": regex },
      { "variants.attributes.color": regex },
      { "variants.attributes.storage": regex },
      { "variants.attributes.ram": regex },
    ];
  }

  applyStockFilters(filter, query = {}) {
    const availableStock = {
      $subtract: [
        { $ifNull: ["$stock", 0] },
        { $ifNull: ["$reservedStock", 0] },
      ],
    };
    const requestedThreshold = Number(
      query.lowStockThreshold || query.threshold || 0,
    );
    const lowStockThreshold =
      Number.isFinite(requestedThreshold) && requestedThreshold > 0
        ? Math.floor(requestedThreshold)
        : { $ifNull: ["$inventorySettings.lowStockThreshold", 10] };
    const stockStatus = query.stockStatus || query.inventoryStatus;

    if (stockStatus && stockStatus !== "all") {
      if (stockStatus === "out_of_stock") {
        this.appendExpressionFilter(filter, { $lte: [availableStock, 0] });
      } else if (stockStatus === "low_stock") {
        this.appendExpressionFilter(filter, {
          $and: [
            { $gt: [availableStock, 0] },
            { $lte: [availableStock, lowStockThreshold] },
          ],
        });
      } else if (stockStatus === "in_stock") {
        this.appendExpressionFilter(filter, {
          $gt: [availableStock, lowStockThreshold],
        });
      }
      return;
    }

    if (query.inStock === true || query.inStock === "true") {
      this.appendExpressionFilter(filter, { $gt: [availableStock, 0] });
    }
  }

  getPublicAvailableStockExpression() {
    return {
      $cond: [
        { $gt: [{ $size: { $ifNull: ["$variants", []] } }, 0] },
        {
          $reduce: {
            input: {
              $filter: {
                input: { $ifNull: ["$variants", []] },
                as: "variant",
                cond: {
                  $eq: [{ $ifNull: ["$$variant.status", "active"] }, "active"],
                },
              },
            },
            initialValue: 0,
            in: {
              $add: [
                "$$value",
                {
                  $max: [
                    0,
                    {
                      $subtract: [
                        { $ifNull: ["$$this.stock", 0] },
                        { $ifNull: ["$$this.reservedStock", 0] },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
        {
          $max: [
            0,
            {
              $subtract: [
                { $ifNull: ["$stock", 0] },
                { $ifNull: ["$reservedStock", 0] },
              ],
            },
          ],
        },
      ],
    };
  }

  getPublicEffectivePriceExpression() {
    return {
      $cond: [
        { $gt: [{ $size: { $ifNull: ["$variants", []] } }, 0] },
        {
          $min: {
            $map: {
              input: {
                $filter: {
                  input: { $ifNull: ["$variants", []] },
                  as: "variant",
                  cond: {
                    $ne: [
                      { $ifNull: ["$$variant.status", "active"] },
                      "inactive",
                    ],
                  },
                },
              },
              as: "variant",
              in: { $ifNull: ["$$variant.salePrice", "$$variant.price"] },
            },
          },
        },
        { $ifNull: ["$salePrice", "$price"] },
      ],
    };
  }

  applyPublicDiscoveryFilters(filter, query = {}) {
    const availableStock = this.getPublicAvailableStockExpression();
    const wantsInStock = query.inStock === true || query.inStock === "true";
    const wantsOutOfStock =
      query.outOfStock === true ||
      query.outOfStock === "true" ||
      query.out_of_stock === "true";
    if (wantsInStock && !wantsOutOfStock) {
      this.appendExpressionFilter(filter, { $gt: [availableStock, 0] });
    }
    if (wantsOutOfStock && !wantsInStock) {
      this.appendExpressionFilter(filter, { $lte: [availableStock, 0] });
    }
    if (
      query.freeDelivery === true ||
      query.freeDelivery === "true" ||
      query.free_delivery === "true"
    ) {
      filter.$and = [
        ...(filter.$and || []),
        {
          $or: [
            { "shipping.freeShipping": true },
            { "shipping.shippingCharge": 0 },
            { "shipping.additionalCost": 0 },
          ],
        },
      ];
    }
    if (
      query.expressDelivery === true ||
      query.expressDelivery === "true" ||
      query.express_delivery === "true"
    ) {
      filter.$and = [
        ...(filter.$and || []),
        {
          $or: [
            { "shipping.expressDelivery": true },
            { "shipping.shippingMethod": /express/i },
            { "shipping.shippingClass": /express/i },
            { "shipping.estimatedDaysMax": { $lte: 2 } },
          ],
        },
      ];
    }
  }

  applyDateFilters(filter, query = {}) {
    const from = query.dateFrom || query.createdFrom;
    const to = query.dateTo || query.createdTo;
    if (!from && !to) return;

    const createdAt = {};
    if (from) {
      const start = new Date(from);
      if (!Number.isNaN(start.getTime())) {
        start.setHours(0, 0, 0, 0);
        createdAt.$gte = start;
      }
    }
    if (to) {
      const end = new Date(to);
      if (!Number.isNaN(end.getTime())) {
        end.setHours(23, 59, 59, 999);
        createdAt.$lte = end;
      }
    }

    if (Object.keys(createdAt).length) {
      filter.createdAt = createdAt;
    }
  }

  appendExpressionFilter(filter, expression) {
    if (!filter.$expr) {
      filter.$expr = expression;
      return;
    }

    filter.$and = [
      ...(filter.$and || []),
      { $expr: filter.$expr },
      { $expr: expression },
    ];
    delete filter.$expr;
  }

  applyAttributeFilters(filter, query = {}) {
    const reserved = new Set([
      "page",
      "limit",
      "q",
      "keyWord",
      "search",
      "category",
      "category_id",
      "categoryId",
      "categorySlug",
      "status",
      "productType",
      "hasVariants",
      "includeVariants",
      "view",
      "visibility",
      "hsnCode",
      "color",
      "country",
      "state",
      "city",
      "productFamilyCode",
      "family",
      "familyCode",
      "sku",
      "brand",
      "tags",
      "collection",
      "collectionIds",
      "featured",
      "bestSeller",
      "newArrival",
      "sellerId",
      "organizationId",
      "storeId",
      "warehouseId",
      "minPrice",
      "maxPrice",
      "min_price",
      "max_price",
      "dateFrom",
      "dateTo",
      "createdFrom",
      "createdTo",
      "inStock",
      "in_stock",
      "outOfStock",
      "out_of_stock",
      "freeDelivery",
      "free_delivery",
      "expressDelivery",
      "express_delivery",
      "stockStatus",
      "inventoryStatus",
      "lowStockThreshold",
      "threshold",
      "includeAllStatuses",
      "sort",
      "sortBy",
      "sortDir",
      "rating",
      "minRating",
      "min_rating",
      "approvalStatus",
      "revisionStatus",
      "revisionReviewStatus",
    ]);

    Object.entries(query).forEach(([key, value]) => {
      if (value === undefined || value === null || value === "") return;
      const attributeKey = key.startsWith("attr_")
        ? key.replace(/^attr_/, "")
        : key.startsWith("attribute.")
          ? key.replace(/^attribute\./, "")
          : null;

      if (attributeKey) {
        filter.$and = [
          ...(filter.$and || []),
          {
            $or: [
              { [`attributes.${attributeKey}`]: parseFilterValue(value) },
              {
                [`variants.attributes.${attributeKey}`]:
                  parseFilterValue(value),
              },
            ],
          },
        ];
        return;
      }

      if (!reserved.has(key)) {
        filter.$and = [
          ...(filter.$and || []),
          {
            $or: [
              { [`attributes.${key}`]: parseFilterValue(value) },
              { [`variants.attributes.${key}`]: parseFilterValue(value) },
            ],
          },
        ];
      }
    });
  }

  buildSearchFallbackFilter(query = {}) {
    const filter = applyPublicProductFilter();
    const term = String(query.q || "").trim();
    const addFilter = (condition) => {
      filter.$and = [...(filter.$and || []), condition];
    };

    if (term) {
      const fields = [
        "title", "shortDescription", "description", "category", "categoryId",
        "brand", "sku", "color", "hsnCode", "productFamilyCode", "tags",
        "attributes.color", "variants.attributes.color",
      ];
      // Treat punctuation/spacing as interchangeable: t-shirt, t shirt and
      // tshirt should resolve the same catalog records.
      const tokens = term.split(/\s+/).flatMap((token) => {
        const compact = token.replace(/[^a-z0-9]/gi, "");
        if (!compact || compact === token) return [token];
        return [token, compact];
      });
      // Common catalog spelling: "tshirt" is usually stored as "t-shirt"
      // or "t shirt". Add the explicit flexible variant as well as the
      // generic punctuation-tolerant token regex below.
      if (/^tshirts?$/i.test(term.replace(/[^a-z0-9]/gi, ""))) {
        tokens.push("t[-_\\s]*shirts?");
      }
      for (const token of new Set(tokens)) {
        const pattern = token.includes("[-_")
          ? token
          : token.replace(/[a-z0-9]/gi, (char) => `${escapeRegExp(char)}[-_\\s]*`);
        const regex = new RegExp(pattern, "i");
        addFilter({ $or: fields.map((field) => ({ [field]: regex })) });
      }
    }

    const category = query.category || query.categoryId || query.categorySlug;
    if (category) {
      filter.$and = [
        ...(filter.$and || []),
        {
          $or: [
            { category },
            { categoryId: category },
            { "category.categoryKey": category },
            { "category._id": category },
          ],
        },
      ];
    }

    if (query.brand) {
      const brands = this.parseProductFilterValues(query.brand).flatMap(
        (brand) => {
          const value = String(brand || "").trim();
          if (!value) return [];
          return [
            ...new Set([
              value,
              value.toLowerCase(),
              value
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, "-")
                .replace(/^-+|-+$/g, ""),
            ]),
          ];
        },
      );
      const regexes = brands.map(
        (brand) => new RegExp(`^${escapeRegExp(brand)}$`, "i"),
      );
      if (regexes.length) {
        filter.brand = regexes.length > 1 ? { $in: regexes } : regexes[0];
      }
    }

    if (query.productType) {
      filter.productType = query.productType;
    }

    if (query.productFamilyCode || query.family || query.familyCode) {
      filter.productFamilyCode = new RegExp(
        `^${escapeRegExp(query.productFamilyCode || query.family || query.familyCode)}$`,
        "i",
      );
    }

    if (query.hsnCode) {
      filter.hsnCode = new RegExp(`^${escapeRegExp(query.hsnCode)}$`, "i");
    }

    if (query.tags) {
      filter.tags = {
        $in: splitFilterValues(query.tags).map(
          (tag) => new RegExp(`^${escapeRegExp(tag)}$`, "i"),
        ),
      };
    }

    [
      "color",
      "size",
      "material",
      "fit",
      "storage",
      "skinType",
      "shade",
      "finish",
      "room",
      "sport",
      "concern",
    ].forEach((key) => {
      if (!query[key]) return;
      const regexes = splitFilterValues(query[key]).map(
        (value) => new RegExp(`^${escapeRegExp(value)}$`, "i"),
      );
      addFilter({
        $or: [
          { [key]: { $in: regexes } },
          { [`attributes.${key}`]: { $in: regexes } },
        ],
      });
    });

    if (query.minPrice !== undefined || query.maxPrice !== undefined) {
      filter.price = {};
      if (query.minPrice !== undefined)
        filter.price.$gte = Number(query.minPrice);
      if (query.maxPrice !== undefined)
        filter.price.$lte = Number(query.maxPrice);
    }

    const rating = query.minRating ?? query.rating;
    if (rating !== undefined && rating !== null && rating !== "") {
      filter.rating = { $gte: Number(rating) };
    }

    this.applyStockFilters(filter, query);
    this.applyAttributeFilters(filter, query);
    return filter;
  }

  // ─── Get single ───────────────────────────────────────────────────────────

  resolveProductRouteIdentifier(productId, { allowRawObjectId = false } = {}) {
    const rawIdentifier = String(productId || "").trim();
    const tokenPayload = decodeProductRouteToken(rawIdentifier);
    const productIdentifier = String(tokenPayload?.p || rawIdentifier).trim();

    if (
      productIdentifier &&
      productIdentifier === rawIdentifier &&
      mongoose.Types.ObjectId.isValid(productIdentifier) &&
      !allowRawObjectId
    ) {
      throw new AppError("Product not found", 404);
    }

    return productIdentifier;
  }

  async getProduct(productId) {
    const productIdentifier = this.resolveProductRouteIdentifier(productId, {
      allowRawObjectId: true,
    });

    const productLookup = mongoose.Types.ObjectId.isValid(productIdentifier)
      ? { _id: productIdentifier }
      : {
          slug: productIdentifier,
        };

    const product = await this.productRepository.findOne(
      applyPublicProductFilter(productLookup),
    );

    if (!product) {
      throw new AppError("Product not found", 404);
    }

    const sellerId = String(product.sellerId || "");

    const [enrichedProducts, seller] = await Promise.all([
      this.enrichProductsWithActiveDeals([product]),

      mongoose.Types.ObjectId.isValid(sellerId)
        ? UserModel.findById(sellerId)
            .select({
              email: 1,
              "profile.firstName": 1,
              "profile.lastName": 1,
              "profile.avatarUrl": 1,

              "sellerProfile.businessName": 1,
              "sellerProfile.displayName": 1,
              "sellerProfile.legalBusinessName": 1,
              "sellerProfile.description": 1,
              "sellerProfile.supportEmail": 1,
              "sellerProfile.supportPhone": 1,
              // "sellerProfile.businessWebsite": 1,
              // "sellerProfile.businessAddress": 1,

              // Seller account creation time
              createdAt: 1,
            })
            .lean()
        : null,
    ]);

    const enrichedProduct = enrichedProducts[0] || product;
    const plainProduct = this.toPlainObject(enrichedProduct);
    const [decoratedProduct] = await this.decorateProductMasterReferences([
      plainProduct,
    ]);

    const sellerName = sellerAccountDisplayName(seller);

    return {
      ...decoratedProduct,

      sellerName,

      seller: seller
        ? {
            id: String(seller._id),
            name: sellerName,

            // Seller account creation time
            joinAt: seller.createdAt || null,

            description: seller.sellerProfile?.description || null,
            avatarUrl: seller.profile?.avatarUrl || null,
            supportEmail: seller.sellerProfile?.supportEmail || null,
            supportPhone: seller.sellerProfile?.supportPhone || null,
            website: seller.sellerProfile?.businessWebsite || null,

            address: seller.sellerProfile?.businessAddress
              ? {
                  line1: seller.sellerProfile.businessAddress.line1 || null,
                  line2: seller.sellerProfile.businessAddress.line2 || null,
                  city: seller.sellerProfile.businessAddress.city || null,
                  state: seller.sellerProfile.businessAddress.state || null,
                  country: seller.sellerProfile.businessAddress.country || null,
                  postalCode:
                    seller.sellerProfile.businessAddress.postalCode || null,
                }
              : null,
          }
        : null,
    };
  }

  async getProductForManagement(productId, actor = {}) {
    const product = await this.productRepository.findById(productId);
    if (!product) throw new AppError("Product not found", 404);
    this.assertCanAccessManagementProduct(product, actor);
    const plainProduct = this.toPlainObject(product);
    const sellerId = String(plainProduct.sellerId || "");
    const [pendingRevision, seller, decoratedProducts] = await Promise.all([
      this.productRepository.findPendingRevision(productId),
      mongoose.Types.ObjectId.isValid(sellerId)
        ? UserModel.findById(sellerId)
            .select("email profile sellerProfile")
            .lean()
        : null,
      this.decorateProductMasterReferences([plainProduct]),
    ]);
    const sellerName = sellerAccountDisplayName(seller);
    const decoratedProduct = decoratedProducts[0] || plainProduct;

    return {
      ...decoratedProduct,
      brandApprovalStatus:
        decoratedProduct.brandRef?.approvalStatus ||
        decoratedProduct.brandApprovalStatus ||
        null,
      brandActive:
        decoratedProduct.brandRef?.active ??
        decoratedProduct.brandActive ??
        null,
      sellerName,
      sellerEmail: seller?.email || null,
      pendingRevision: pendingRevision
        ? this.toPlainObject(pendingRevision)
        : null,
    };
  }

  async trackView(productId) {
    try {
      await this.productRepository.recordView(productId);
    } catch (err) {
      logger.warn({ err, productId }, "Failed to track product view");
    }
  }

  // ─── Search ───────────────────────────────────────────────────────────────

  async searchProducts(query) {
    const page = Math.max(1, Number(query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit || 20)));
    const categoriesPromise = remember("products:search-category-tree:v1", 60, () =>
      CategoryTreeModel.find({ active: true, approvalStatus: "approved" })
        .select("categoryKey parentKey title").lean(),
    );
    // A suggestion contains a complete product title. Resolve exact catalog
    // titles before interpreting individual words as category intent.
    const rawTerm = String(query.q || "").trim();
    const exactTitle = rawTerm
      ? new RegExp(`^${rawTerm.split(/\s+/).map(escapeRegExp).join("\\s+")}$`, "i")
      : null;
    const exactProductPromise = exactTitle ? ProductModel.findOne(
      applyPublicProductFilter({ title: exactTitle }),
    ).select("_id").lean() : null;
    const [categories, exactProduct] = await Promise.all([categoriesPromise, exactProductPromise]);
    const { term: resolvedTerm, scopes } = resolveCategorySearchScope(
      exactProduct ? { ...query, q: "" } : query, categories,
    );
    // Canonicalize the common compact spelling before building either the
    // Elasticsearch or Mongo query. This also covers deployments whose
    // existing index analyzer tokenizes `t-shirt` as two terms.
    const term = /^(?:tshirts?)$/i.test(String(resolvedTerm || "").replace(/[^a-z0-9]/gi, ""))
      ? "t-shirt"
      : resolvedTerm;
    const selectedColor = query.color || query.attr_color || query["attribute.color"];
    const scopedQuery = { ...query, q: term, category: undefined, categoryId: undefined, categorySlug: undefined,
      color: undefined, attr_color: undefined, "attribute.color": undefined };

    const facetOptions = (buckets = []) => buckets.map(bucket => {
      const value = String(bucket.key ?? bucket._id ?? "");
      const category = categories.find(item => item.categoryKey === value || String(item._id) === value);
      return { value: category?.categoryKey || value, label: category?.title || value, parentKey: category?.parentKey, count: bucket.doc_count ?? bucket.count ?? 0 };
    }).filter(item => item.value && item.count > 0);
    const searchMongo = async () => {
      const filter = this.buildSearchFallbackFilter(scopedQuery);
      if (exactProduct) filter.title = exactTitle;
      for (const references of scopes) {
        filter.$and = [...(filter.$and || []), { $or: [
          { category: { $in: references } }, { categoryId: { $in: references } },
        ] }];
      }
      // Keep options/counts independent of the color selection, like the
      // product listing. Cards still apply OR within the selected color values.
      const facetFilter = { ...filter, $and: [...(filter.$and || [])] };
      if (selectedColor) {
        const colors = splitFilterValues(selectedColor).map(value => new RegExp(`^${escapeRegExp(String(value).trim())}$`, "i"));
        filter.$and = [...(filter.$and || []), { $or: [
          { "attributes.color": { $in: colors } },
          { "variants.attributes.color": { $in: colors } },
        ] }];
      }
      const [result, [facets = {}]] = await Promise.all([
        this.productRepository.paginate(filter, { page, limit, skip: (page - 1) * limit, sortBy: query.sort || "popular" }),
        ProductModel.aggregate(mongoSearchFacetPipeline(facetFilter)),
      ]);
      return { items: result.items, total: result.total, source: "mongo", facets: {
        categories: facetOptions(facets.categories || []), attributes: colorFacets(facets.colors || []),
      } };
    };

    if (exactProduct || !term) return searchMongo();

    if (!isElasticsearchEnabled()) {
      logger.info("[Elasticsearch] Disabled - using existing fallback search");
      return searchMongo();
    }

    try {
      const esQuery = {
        bool: {
          must: [buildProductTextQuery(term)],
          filter: buildPublicSearchFilters(),
        },
      };

      if (!term) esQuery.bool.must = [{ match_all: {} }];
      for (const references of scopes) {
        esQuery.bool.filter.push({ bool: { should: [
          { terms: { "category.keyword": references } },
          { terms: { "categoryId.keyword": references } },
        ], minimum_should_match: 1 } });
      }
      if (query.brand)
        esQuery.bool.filter.push({ term: { brand: query.brand } });
      if (query.productType)
        esQuery.bool.filter.push({ term: { productType: query.productType } });
      if (query.productFamilyCode || query.family || query.familyCode) {
        const familyFilter = buildProductSearchExactFilter(
          ["productFamilyCode.keyword", "productFamilyCode"],
          query.productFamilyCode || query.family || query.familyCode,
        );
        if (familyFilter) esQuery.bool.filter.push(familyFilter);
      }
      if (query.hsnCode) {
        const hsnFilter = buildProductSearchExactFilter(
          ["hsnCode.keyword", "hsnCode"],
          query.hsnCode,
        );
        if (hsnFilter) esQuery.bool.filter.push(hsnFilter);
      }
      if (query.tags) {
        const tagsFilter = buildProductSearchExactFilter(
          ["tags.keyword", "tags"],
          query.tags,
        );
        if (tagsFilter) esQuery.bool.filter.push(tagsFilter);
      }
      [
        "color",
        "size",
        "material",
        "fit",
        "storage",
        "skinType",
        "shade",
        "finish",
        "room",
        "sport",
        "concern",
      ].forEach((key) => {
        if (key === "color" || !query[key]) return;
        const attributeFilter = buildProductSearchExactFilter(
          [
            `${key}.keyword`,
            key,
            `attributes.${key}.keyword`,
            `attributes.${key}`,
          ],
          query[key],
        );
        if (attributeFilter) esQuery.bool.filter.push(attributeFilter);
      });
      if (query.minPrice !== undefined || query.maxPrice !== undefined) {
        const range = {};
        if (query.minPrice !== undefined) range.gte = Number(query.minPrice);
        if (query.maxPrice !== undefined) range.lte = Number(query.maxPrice);
        esQuery.bool.filter.push({ range: { price: range } });
      }
      const rating = query.minRating ?? query.rating;
      if (rating !== undefined && rating !== null && rating !== "") {
        esQuery.bool.filter.push({
          range: { rating: { gte: Number(rating) } },
        });
      }
      if (query.inStock === true || query.inStock === "true") {
        esQuery.bool.filter.push({ range: { availableStock: { gt: 0 } } });
      }

      const sortOptions = {
        price_asc: [{ price: "asc" }],
        price_desc: [{ price: "desc" }],
        rating: [{ rating: "desc" }],
        newest: [{ createdAt: "desc" }],
        popular: [{ "analytics.purchases": "desc" }],
        _score: [{ _score: "desc" }, { "analytics.purchases": "desc" }],
      };
      const response = await elasticsearchClient.search({
        index: "samglobal_products",
        from: (page - 1) * limit,
        size: limit,
        query: esQuery,
        track_total_hits: true,
        runtime_mappings: { searchColor: colorRuntime },
        ...(selectedColor ? { post_filter: { terms: {
          searchColor: splitFilterValues(selectedColor).map(value => String(value).trim().toLowerCase()),
        } } } : {}),
        aggs: { searchCategories: { terms: {
          script: { source: "if (doc.containsKey('categoryId.keyword') && doc['categoryId.keyword'].size() > 0 && doc['categoryId.keyword'].value != '') return doc['categoryId.keyword'].value; if (doc.containsKey('category.keyword') && doc['category.keyword'].size() > 0) return doc['category.keyword'].value; return '';" },
          size: 1000,
        } }, searchColors: { terms: { field: "searchColor", size: 100 } } },
        sort: sortOptions[query.sort] || sortOptions._score,
        _source: [
          "title",
          "slug",
          "shortDescription",
          "category",
          "categoryId",
          "brand",
          "sku",
          "price",
          "salePrice",
          "gstRate",
          "stock",
          "reservedStock",
          "availableStock",
          "rating",
          "reviewCount",
          "images",
          "commonImages",
          "image",
          "imageUrl",
          "thumbnail",
          "variants",
          "sellerId",
          "organizationId",
          "shipping",
          "metadata",
          "status",
          "approvalStatus",
          "visibility",
          "createdAt",
        ],
      });
      if (!response.hits.hits.length) return searchMongo();
      logger.info("[Elasticsearch] Product search served by Elasticsearch");
      const items = response.hits.hits.map((hit) => ({
        id: hit._id,
        ...hit._source,
        _score: hit._score,
      }));
      const hydratedItems = await hydrateLatestSearchProducts(
        items,
        ProductModel,
        applyPublicProductFilter(),
      );
      return {
        items: hydratedItems,
        facets: {
          categories: facetOptions(response.aggregations?.searchCategories?.buckets || []),
          attributes: colorFacets(response.aggregations?.searchColors?.buckets || []),
        },
        total:
          hydratedItems.length < items.length
            ? hydratedItems.length
            : (response.hits.total?.value ?? response.hits.hits.length),
        source: "elasticsearch",
      };
    } catch (error) {
      logger.warn(
        { err: error, q: query.q },
        "Elasticsearch search failed, falling back to Mongo",
      );
      logger.info("[Elasticsearch] Search failed - using fallback search");
      return searchMongo();
    }
  }

  // ─── Review / moderation ──────────────────────────────────────────────────

  async reviewProduct(productId, payload, actor) {
    const existingProduct = await this.productRepository.findById(productId);
    if (!existingProduct) throw new AppError("Product not found", 404);
    this.assertCanReviewProductStatus(actor, payload.status);

    const pendingRevision =
      await this.productRepository.findPendingRevision(productId);
    if (
      pendingRevision &&
      existingProduct.status === PRODUCT_STATUS.ACTIVE &&
      [PRODUCT_STATUS.ACTIVE, PRODUCT_STATUS.REJECTED].includes(payload.status)
    ) {
      return this.reviewProductRevision(
        productId,
        pendingRevision._id,
        payload,
        actor,
      );
    }

    const isApproval = payload.status === PRODUCT_STATUS.ACTIVE;
    const isRejection = payload.status === PRODUCT_STATUS.REJECTED;
    const nextStatus = isApproval
      ? PRODUCT_STATUS.ACTIVE
      : PRODUCT_STATUS.INACTIVE;
    const nextApprovalStatus = isApproval
      ? PRODUCT_APPROVAL_STATUS.APPROVED
      : isRejection
        ? PRODUCT_APPROVAL_STATUS.REJECTED
        : existingProduct.approvalStatus || PRODUCT_APPROVAL_STATUS.APPROVED;

    if (isRejection && !payload.rejectionReason) {
      throw new AppError("Rejection reason is required", 400);
    }

    if (isApproval) {
      await this.assertProductBrandAndHsnApproved(existingProduct);
    }

    const updatedProduct = await this.productRepository.reviewProduct(
      productId,
      {
        status: nextStatus,
        approvalStatus: nextApprovalStatus,
        ...(isApproval ? { visibility: PRODUCT_VISIBILITY.PUBLIC } : {}),
        approvedBy: isApproval ? actor.userId : null,
        approvedAt: isApproval ? new Date() : null,
        publishedAt: isApproval ? new Date() : existingProduct.publishedAt,
        rejectionReason: isRejection ? payload.rejectionReason || null : null,
        moderation: {
          ...(existingProduct.moderation?.toObject?.() ||
            existingProduct.moderation ||
            {}),
          reviewedAt: new Date(),
          reviewedBy: actor.userId,
          rejectionReason: payload.rejectionReason || null,
          notes: payload.notes || null,
          checklist:
            payload.checklist || existingProduct.moderation?.checklist || {},
        },
        statusHistory: this.appendStatusHistory(existingProduct, {
          fromStatus: existingProduct.status,
          toStatus: nextStatus,
          fromRevisionStatus:
            existingProduct.revisionStatus ||
            PRODUCT_REVISION_WORKFLOW_STATUS.NONE,
          toRevisionStatus:
            existingProduct.revisionStatus ||
            PRODUCT_REVISION_WORKFLOW_STATUS.NONE,
          actor,
          reason: payload.rejectionReason || payload.notes || "product_review",
        }),
      },
    );

    if (
      nextStatus === PRODUCT_STATUS.ACTIVE &&
      nextApprovalStatus === PRODUCT_APPROVAL_STATUS.APPROVED
    ) {
      this._indexProduct(updatedProduct);
    } else {
      this._deleteFromIndex(productId);
    }
    this._invalidateProductCache();

    if (isApproval || isRejection) {
      await eventPublisher
        .publish(
          makeEvent(
            isApproval
              ? DOMAIN_EVENTS.PRODUCT_APPROVED_V1
              : DOMAIN_EVENTS.PRODUCT_REJECTED_V1,
            {
              productId: String(
                updatedProduct._id || updatedProduct.id || productId,
              ),
              productName: updatedProduct.title || existingProduct.title,
              productTitle: updatedProduct.title || existingProduct.title,
              sku: updatedProduct.sku || existingProduct.sku || null,
              sellerId:
                updatedProduct.sellerId || existingProduct.sellerId || null,
              status: nextStatus,
              approvalStatus: nextApprovalStatus,
              reason: payload.rejectionReason || payload.notes || null,
              updatedBy: actor.userId || null,
              viewUrl: `/app/products/${encodeURIComponent(String(updatedProduct._id || updatedProduct.id || productId))}`,
            },
            {
              source: "product-module",
              aggregateId: String(
                updatedProduct._id || updatedProduct.id || productId,
              ),
            },
          ),
        )
        .catch((error) => {
          logger.error(
            { err: error, productId },
            "Product review notification event failed",
          );
        });
    }

    return updatedProduct;
  }

  // ─── Bulk operations ─────────────────────────────────────────────────────

  async bulkUpdateStatus(productIds, status, actor, reason = "") {
    const products = await this.productRepository.findByIds(productIds);
    const requestedCount = new Set(productIds.map((id) => String(id))).size;
    const deactivationReason = String(reason || "").trim();
    if (!isSellerRole(actor) && status === PRODUCT_STATUS.INACTIVE &&
      products.some(product => product.status !== PRODUCT_STATUS.INACTIVE) && !deactivationReason) {
      throw new AppError("Deactivation reason is required", 400);
    }
    if (!products.length || products.length !== requestedCount) {
      throw new AppError(
        "One or more products were not found for bulk update",
        404,
      );
    }

    products.forEach((product) => {
      this.assertCanAccessManagementProduct(product, actor);
      if (isSellerRole(actor)) {
        this.assertSellerCanSetStatus(product, status);
      }
    });

    if (
      status === PRODUCT_STATUS.ACTIVE &&
      products.some(
        (product) =>
          product.approvalStatus !== PRODUCT_APPROVAL_STATUS.APPROVED,
      )
    ) {
      throw new AppError(
        "Only approved products can be activated. Approve pending products from the moderation queue first.",
        409,
      );
    }

    const isBulkReactivation =
      status === PRODUCT_STATUS.ACTIVE &&
      products.every((product) => product.status === PRODUCT_STATUS.INACTIVE);

    if (!isSellerRole(actor) && isBulkReactivation) {
      this.assertCanReviewProductStatus(actor, PRODUCT_STATUS.INACTIVE);
    } else if (
      !isSellerRole(actor) &&
      [PRODUCT_STATUS.ACTIVE, PRODUCT_STATUS.REJECTED].includes(status)
    ) {
      this.assertCanReviewProductStatus(actor, status);
    } else if (!isSellerRole(actor) && status === PRODUCT_STATUS.INACTIVE) {
      this.assertCanReviewProductStatus(actor, PRODUCT_STATUS.INACTIVE);
    }

    await Promise.all(
      products.map(async (product) => {
        const updated = await this.productRepository.update(product._id, {
          status,
          lastUpdatedBy: actor.userId,
          ...(status === PRODUCT_STATUS.ACTIVE
            ? { publishedAt: product.publishedAt || new Date() }
            : {}),
          statusHistory: this.appendStatusHistory(product, {
            fromStatus: product.status,
            toStatus: status,
            fromRevisionStatus:
              product.revisionStatus || PRODUCT_REVISION_WORKFLOW_STATUS.NONE,
            toRevisionStatus:
              product.revisionStatus || PRODUCT_REVISION_WORKFLOW_STATUS.NONE,
            actor,
            reason: deactivationReason || "bulk_status_update",
          }),
        });
        await this.notifySellerProductDeactivated(product, updated, actor, deactivationReason);
        return updated;
      }),
    );

    if (status === PRODUCT_STATUS.ACTIVE) {
      const updatedProducts =
        await this.productRepository.findByIds(productIds);
      Promise.allSettled(updatedProducts.map((p) => this._indexProduct(p)));
    } else {
      Promise.allSettled(productIds.map((id) => this._deleteFromIndex(id)));
    }
    this._invalidateProductCache();

    return { updated: products.length, status };
  }

  async bulkUpdateVisibility(productIds, visibility, actor = {}) {
    const products = await this.productRepository.findByIds(productIds);
    const requestedCount = new Set(productIds.map((id) => String(id))).size;
    if (!products.length || products.length !== requestedCount) {
      throw new AppError(
        "One or more products were not found for bulk visibility update",
        404,
      );
    }

    products.forEach((product) =>
      this.assertCanAccessManagementProduct(product, actor),
    );
    await this.productRepository.bulkUpdateVisibility(productIds, visibility);
    const updatedProducts = await this.productRepository.findByIds(productIds);
    Promise.allSettled(
      updatedProducts.map((product) => this._indexProduct(product)),
    );
    this._invalidateProductCache();
    return { updated: productIds.length, visibility };
  }

  async bulkUpdateSpecialPrices(updates = [], actor = {}) {
    const rawUpdates = Array.isArray(updates) ? updates : [];
    const groupedUpdates = new Map();

    rawUpdates.forEach((entry) => {
      const productId = String(entry?.productId || "");
      if (!productId) return;

      const existing = groupedUpdates.get(productId) || {
        productId,
        variants: [],
      };
      const hasTopLevelVariantIdentity = Boolean(
        entry?.variantId || entry?.variantSku,
      );
      const hasGroupedVariantUpdates =
        Array.isArray(entry?.variants) && entry.variants.length > 0;

      if (hasTopLevelVariantIdentity) {
        if (Object.prototype.hasOwnProperty.call(existing, "salePrice")) {
          throw new AppError(
            `Cannot mix product-level and variant-level special price updates for product ${productId}`,
            400,
          );
        }
        existing.variants.push({
          variantId: entry.variantId,
          variantSku: entry.variantSku,
          salePrice: entry.salePrice,
        });
      }

      if (hasGroupedVariantUpdates) {
        if (Object.prototype.hasOwnProperty.call(existing, "salePrice")) {
          throw new AppError(
            `Cannot mix product-level and variant-level special price updates for product ${productId}`,
            400,
          );
        }
        existing.variants.push(...entry.variants);
      }

      if (
        !hasTopLevelVariantIdentity &&
        !hasGroupedVariantUpdates &&
        Object.prototype.hasOwnProperty.call(entry, "salePrice")
      ) {
        if (existing.variants.length) {
          throw new AppError(
            `Cannot mix product-level and variant-level special price updates for product ${productId}`,
            400,
          );
        }
        if (Object.prototype.hasOwnProperty.call(existing, "salePrice")) {
          throw new AppError(
            `Duplicate product-level special price update for product ${productId}`,
            400,
          );
        }
        existing.salePrice = entry.salePrice;
      }

      groupedUpdates.set(productId, existing);
    });

    const normalizedUpdates = Array.from(groupedUpdates.values()).map(
      (entry) => {
        if (entry.variants.length) return entry;
        const { variants, ...productLevelEntry } = entry;
        return productLevelEntry;
      },
    );

    if (!normalizedUpdates.length) {
      throw new AppError("No special price updates were provided", 400);
    }

    const productIds = normalizedUpdates
      .map((entry) => entry?.productId)
      .filter(Boolean)
      .map((id) => String(id));
    const requestedCount = new Set(productIds).size;
    if (!requestedCount) {
      throw new AppError(
        "No valid product ids were provided for special price updates",
        400,
      );
    }

    const products = await this.productRepository.findByIds(productIds);
    if (!products.length || products.length !== requestedCount) {
      throw new AppError(
        "One or more products were not found for special price update",
        404,
      );
    }

    const productMap = new Map(
      products.map((product) => [String(product._id || product.id), product]),
    );
    const updatePlans = [];
    const updatedProductIds = [];

    // Validate the complete request before performing the first write. This
    // prevents an invalid/edited Excel identity later in the file from causing
    // a partially applied import.
    for (const entry of normalizedUpdates) {
      const productId = String(entry?.productId || "");
      const product = productMap.get(productId);
      if (!product) {
        throw new AppError(`Product ${productId} was not found`, 404);
      }
      this.assertCanAccessManagementProduct(product, actor);

      const hasVariantUpdates =
        Array.isArray(entry?.variants) && entry.variants.length > 0;
      const payload = {};

      if (hasVariantUpdates) {
        const variants = Array.isArray(product.variants)
          ? product.variants
          : [];
        if (!variants.length) {
          throw new AppError(
            "Product does not have variants for special price update",
            400,
          );
        }
        const seenVariants = new Set();
        const updatesByVariantId = new Map();

        entry.variants.forEach((item) => {
          const variantId = String(item?.variantId || "");
          const variantSku = String(item?.variantSku || "");
          const matchingVariants = variants.filter((variant) => {
            const plainVariant = this.toPlainVariant(variant);
            const currentVariantId = String(
              plainVariant._id || plainVariant.id || "",
            );
            const currentVariantSku = String(plainVariant.sku || "");
            return (
              (!variantId || currentVariantId === variantId) &&
              (!variantSku || currentVariantSku === variantSku)
            );
          });

          if (matchingVariants.length !== 1) {
            throw new AppError(
              `Variant identity does not match product "${product.title}". Re-export the template and do not edit ID or SKU columns.`,
              400,
            );
          }

          const plainVariant = this.toPlainVariant(matchingVariants[0]);
          const currentVariantId = String(
            plainVariant._id || plainVariant.id || "",
          );
          if (seenVariants.has(currentVariantId)) {
            throw new AppError(
              `Duplicate variant update for "${plainVariant.title || plainVariant.sku}"`,
              400,
            );
          }
          seenVariants.add(currentVariantId);

          const nextValue =
            item.salePrice === undefined ||
            item.salePrice === null ||
            item.salePrice === ""
              ? null
              : Number(item.salePrice);
          if (
            nextValue !== null &&
            (!Number.isFinite(nextValue) || nextValue < 0)
          ) {
            throw new AppError(
              "Special price must be a non-negative number or null",
              400,
            );
          }
          const sellingPrice = Number(plainVariant.price);
          const minimumSpecialPrice = Math.ceil(sellingPrice * 0.5 * 100) / 100;
          if (nextValue !== null && nextValue < minimumSpecialPrice) {
            throw new AppError(
              `Invalid special price for variant "${plainVariant.title}" in "${product.title}". ` +
                `Special price (₹${nextValue}) must be at least 50% of selling price (₹${minimumSpecialPrice}).`,
              400,
            );
          }
          if (
            nextValue !== null &&
            (!Number.isFinite(sellingPrice) ||
              sellingPrice <= 0 ||
              nextValue >= sellingPrice)
          ) {
            throw new AppError(
              `Invalid special price for variant "${plainVariant.title}" in "${product.title}". ` +
                `Special price (₹${nextValue}) must be less than selling price (₹${sellingPrice || 0}).`,
              400,
            );
          }
          updatesByVariantId.set(currentVariantId, nextValue);
        });

        payload.variants = variants.map((variant) => {
          const plainVariant = this.toPlainVariant(variant);
          const currentVariantId = String(
            plainVariant._id || plainVariant.id || "",
          );
          return updatesByVariantId.has(currentVariantId)
            ? {
                ...plainVariant,
                salePrice: updatesByVariantId.get(currentVariantId),
              }
            : plainVariant;
        });
      } else if (Object.prototype.hasOwnProperty.call(entry, "salePrice")) {
        const nextValue =
          entry.salePrice === undefined ||
          entry.salePrice === null ||
          entry.salePrice === ""
            ? null
            : Number(entry.salePrice);

        // Pre-validate pricing before updating
        const sellingPrice = Number(product.price);
        if (
          nextValue !== null &&
          (!Number.isFinite(nextValue) || nextValue < 0)
        ) {
          throw new AppError(
            "Special price must be a non-negative number or null",
            400,
          );
        }
        const minimumSpecialPrice = Math.ceil(sellingPrice * 0.5 * 100) / 100;
        if (nextValue !== null && nextValue < minimumSpecialPrice) {
          throw new AppError(
            `Invalid special price for "${product.title}". ` +
              `Special price (₹${nextValue}) must be at least 50% of selling price (₹${minimumSpecialPrice}).`,
            400,
          );
        }
        if (
          nextValue !== null &&
          (!Number.isFinite(sellingPrice) ||
            sellingPrice <= 0 ||
            nextValue >= sellingPrice)
        ) {
          throw new AppError(
            `Invalid special price for "${product.title}". ` +
              `Special price (₹${nextValue}) must be less than selling price (₹${sellingPrice || 0}).`,
            400,
          );
        }

        payload.salePrice = nextValue;
      }

      if (!Object.keys(payload).length) {
        throw new AppError(
          `No special price was provided for product ${productId}`,
          400,
        );
      }
      updatePlans.push({ productId, product, payload });
    }

    for (const { productId, product, payload } of updatePlans) {
      try {
        const updatedProduct = await this.updateProduct(
          productId,
          payload,
          actor,
        );
        updatedProductIds.push(String(updatedProduct._id || updatedProduct.id));
      } catch (err) {
        // Enhance error with product context if validation error
        if (err.message && err.statusCode === 400) {
          throw new AppError(
            `Failed to update "${product.title}" (SKU: ${product.sku}): ${err.message}`,
            400,
          );
        }
        throw err;
      }
    }

    this._invalidateProductCache();
    return {
      updated: updatedProductIds.length,
      updates: normalizedUpdates.length,
    };
  }

  // ─── Inventory management ─────────────────────────────────────────────────

  async adjustInventory(productId, payload, actor) {
    const updatedProduct = await this.inventoryService.adjustProductInventory(
      productId,
      payload,
      actor,
    );
    this._invalidateProductCache();
    return updatedProduct;
  }

  async getInventoryStats(sellerId = null, createdBy = null) {
    const [stats] = await this.productRepository.getInventoryStats(
      sellerId,
      createdBy,
    );
    return (
      stats || {
        totalProducts: 0,
        totalStock: 0,
        totalReserved: 0,
        lowStockCount: 0,
        outOfStockCount: 0,
      }
    );
  }

  async getLowStockProducts(limit = 10, actor = {}, query = {}) {
    return this.productRepository.getLowStockProducts(
      limit,
      this.buildReportProductFilter(actor, query),
    );
  }

  // ─── Delete ───────────────────────────────────────────────────────────────

  async permanentlyDeleteProduct(productId, actor = {}) {
    const existingProduct = await this.productRepository.findById(productId);
    if (!existingProduct) throw new AppError("Product not found", 404);
    if (isSellerRole(actor)) {
      throw new AppError("Only Admin can permanently delete products", 403);
    }
    this.assertCanAccessManagementProduct(existingProduct, actor);
    if (await this.productRepository.hasOrderReferences(productId)) {
      throw new AppError(
        "This product has order history and cannot be permanently deleted because it is required for audit and customer records.",
        409,
      );
    }

    await this.productRepository.deleteRevisions(productId);
    const deletedProduct = await this.productRepository.delete(productId);
    this._deleteFromIndex(productId);
    this._invalidateProductCache();
    await deleteUnreferencedMedia([
      ...productMedia(deletedProduct || existingProduct),
    ]);
    return {
      deleted: true,
      productId: String(productId),
      title: deletedProduct?.title || existingProduct.title || null,
    };
  }

  async permanentlyDeleteProducts(productIds = [], actor = {}) {
    const normalizedIds = [...new Set(productIds.map(String))];
    const products = await this.productRepository.findByIds(normalizedIds);
    if (products.length !== normalizedIds.length) {
      throw new AppError("One or more products were not found", 404);
    }
    if (isSellerRole(actor)) {
      throw new AppError("Only Admin can permanently delete products", 403);
    }
    products.forEach((product) =>
      this.assertCanAccessManagementProduct(product, actor),
    );

    const referencedIds =
      await this.productRepository.findProductIdsWithOrderReferences(
        normalizedIds,
      );
    if (referencedIds.length) {
      throw new AppError(
        `${referencedIds.length} selected product(s) have order history and cannot be permanently deleted`,
        409,
      );
    }

    await this.productRepository.deleteManyRevisions(normalizedIds);
    const result = await this.productRepository.deleteMany(normalizedIds);
    Promise.allSettled(normalizedIds.map((id) => this._deleteFromIndex(id)));
    this._invalidateProductCache();
    await deleteUnreferencedMedia([...products.flatMap(productMedia)]);
    return {
      deleted: Number(result?.deletedCount || 0),
      productIds: normalizedIds,
    };
  }

  async duplicateProduct(productId, payload = {}, actor = {}) {
    const existingProduct = await this.productRepository.findById(productId);
    if (!existingProduct) throw new AppError("Product not found", 404);
    this.assertCanAccessManagementProduct(existingProduct, actor);

    const source = this.toPlainObject(existingProduct);
    delete source._id;
    delete source.id;
    delete source.createdAt;
    delete source.updatedAt;
    delete source.approvedAt;
    delete source.approvedBy;
    delete source.pendingRevisionId;

    const title = payload.title || `Copy of ${existingProduct.title}`;
    await this.validateProductName(title, existingProduct.sellerId);
    source.variants = (source.variants || []).map((variant) => {
      const copy = { ...variant };
      delete copy._id;
      return assignGeneratedSku(copy);
    });
    const defaultVariant = source.variants.find((variant) => variant.isDefault) || source.variants[0];
    if (String(payload.sku || "").trim() && defaultVariant) {
      defaultVariant.sku = String(payload.sku).trim();
      defaultVariant.skuNormalized = defaultVariant.sku.toLowerCase();
      delete defaultVariant[AUTO_SKU];
      if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{1,62}[A-Za-z0-9]$/.test(defaultVariant.sku)) {
        throw new AppError("Variant SKU must be 3–64 valid SKU characters", 400);
      }
    }
    source.sku = defaultVariant?.sku || this.generateVariantSku();
    await this.validateProductSkusAndImages(source, existingProduct.sellerId);
    const duplicate = await this.productRepository.create({
      ...source,
      title,
      slug: slugify(`${title}-${Date.now()}`, { lower: true, strict: true }),
      sku: source.sku,
      status: PRODUCT_STATUS.DRAFT,
      approvalStatus: PRODUCT_APPROVAL_STATUS.PENDING,
      visibility: PRODUCT_VISIBILITY.PRIVATE,
      publishedAt: null,
      scheduledAt: null,
      revisionStatus: PRODUCT_REVISION_WORKFLOW_STATUS.NONE,
      rejectionReason: null,
      moderation: {
        submittedAt: null,
        reviewedAt: null,
        reviewedBy: null,
        rejectionReason: null,
        notes: "Duplicated product must be submitted for admin approval.",
        checklist: {
          titleVerified: false,
          categoryVerified: false,
          complianceVerified: false,
          mediaVerified: false,
          pricingVerified: false,
          inventoryVerified: false,
        },
      },
      version: 1,
      createdBy: actor.userId,
      lastUpdatedBy: actor.userId,
      statusHistory: [
        this.buildStatusHistoryEntry({
          fromStatus: existingProduct.status,
          toStatus: PRODUCT_STATUS.DRAFT,
          actor,
          reason: "product_duplicated",
        }),
      ],
      metadata: {
        ...(source.metadata || {}),
        duplicatedFromProductId: String(productId),
      },
    });

    this._invalidateProductCache();
    return duplicate;
  }

  async notifySellerProductDeactivated(previous, updated, actor, reason) {
    if (isSellerRole(actor) || !updated || !previous.sellerId ||
      previous.status === PRODUCT_STATUS.INACTIVE || updated.status !== PRODUCT_STATUS.INACTIVE) return;
    await require("../../notification/services/publish-use-case").publishUseCase("N022", String(previous.sellerId), {
      recipientType: "seller", sellerId: String(previous.sellerId),
      productId: String(updated._id || updated.id), productName: updated.title || previous.title,
      sku: updated.sku || previous.sku, status: updated.status, reason,
      targetType: "product", viewUrl: "/app/products",
    }, `${updated._id || updated.id}:${updated.updatedAt?.toISOString?.() || updated.updatedAt || JSON.stringify(updated.statusHistory)}`);
  }

  async changeProductStatus(productId, payload = {}, actor = {}) {
    const existingProduct = await this.productRepository.findById(productId);
    if (!existingProduct) throw new AppError("Product not found", 404);
    this.assertCanAccessManagementProduct(existingProduct, actor);

    const nextStatus = payload.status;
    const deactivationReason = String(payload.reason || payload.rejectionReason || "").trim();
    if (!isSellerRole(actor) && nextStatus === PRODUCT_STATUS.INACTIVE &&
      existingProduct.status !== PRODUCT_STATUS.INACTIVE && !deactivationReason) {
      throw new AppError("Deactivation reason is required", 400);
    }
    if (!Object.values(PRODUCT_STATUS).includes(nextStatus)) {
      throw new AppError("Invalid product status", 400);
    }
    if (nextStatus === PRODUCT_STATUS.REJECTED && !payload.rejectionReason) {
      throw new AppError("Rejection reason is required", 400);
    }

    if (
      nextStatus === PRODUCT_STATUS.ACTIVE &&
      existingProduct.approvalStatus !== PRODUCT_APPROVAL_STATUS.APPROVED &&
      isSellerRole(actor)
    ) {
      throw new AppError(
        "Product must be approved before it can be activated",
        409,
      );
    }

    const isAdminReactivation =
      !isSellerRole(actor) &&
      existingProduct.status === PRODUCT_STATUS.INACTIVE &&
      nextStatus === PRODUCT_STATUS.ACTIVE;

    if (isSellerRole(actor)) {
      this.assertSellerCanSetStatus(existingProduct, nextStatus);
    } else if (isAdminReactivation || nextStatus === PRODUCT_STATUS.INACTIVE) {
      this.assertCanReviewProductStatus(actor, PRODUCT_STATUS.INACTIVE);
    } else if (
      [PRODUCT_STATUS.ACTIVE, PRODUCT_STATUS.REJECTED].includes(nextStatus)
    ) {
      return this.reviewProduct(productId, payload, actor);
    }

    const updatedProduct = await this.productRepository.update(productId, {
      status: nextStatus,
      ...(nextStatus === PRODUCT_STATUS.SCHEDULED
        ? {
            scheduledAt:
              payload.scheduledAt || existingProduct.scheduledAt || null,
            visibility: PRODUCT_VISIBILITY.SCHEDULED,
          }
        : {}),
      ...(nextStatus === PRODUCT_STATUS.PENDING_APPROVAL
        ? {
            "moderation.submittedAt": new Date(),
            rejectionReason: null,
          }
        : {}),
      ...(nextStatus === PRODUCT_STATUS.ACTIVE
        ? { publishedAt: existingProduct.publishedAt || new Date() }
        : {}),
      lastUpdatedBy: actor.userId,
      statusHistory: this.appendStatusHistory(existingProduct, {
        fromStatus: existingProduct.status,
        toStatus: nextStatus,
        fromRevisionStatus:
          existingProduct.revisionStatus ||
          PRODUCT_REVISION_WORKFLOW_STATUS.NONE,
        toRevisionStatus:
          nextStatus === PRODUCT_STATUS.CHANGE_PENDING
            ? PRODUCT_REVISION_WORKFLOW_STATUS.CHANGE_PENDING
            : existingProduct.revisionStatus ||
              PRODUCT_REVISION_WORKFLOW_STATUS.NONE,
        actor,
        reason:
          payload.reason || payload.rejectionReason || "product_status_changed",
      }),
    });

    if (
      updatedProduct.status === PRODUCT_STATUS.ACTIVE &&
      updatedProduct.approvalStatus === PRODUCT_APPROVAL_STATUS.APPROVED
    ) {
      this._indexProduct(updatedProduct);
    } else {
      this._deleteFromIndex(productId);
    }
    this._invalidateProductCache();
    await this.notifySellerProductDeactivated(existingProduct, updatedProduct, actor, deactivationReason);
    return updatedProduct;
  }

  // ─── Analytics ───────────────────────────────────────────────────────────

  async getTopProducts(
    limit = 10,
    metric = "purchases",
    actor = {},
    query = {},
  ) {
    return this.productRepository.getTopProducts(
      limit,
      metric,
      this.buildReportProductFilter(actor, query),
      { fromDate: query.fromDate || null, toDate: query.toDate || null, fullReport: query.fullReport === true || query.fullReport === "true" },
    );
  }

  buildReportProductFilter(actor = {}, query = {}) {
    const filter = {};

    if (isSellerRole(actor)) {
      filter.sellerId = actor.ownerSellerId || actor.userId;
      if (isScopedSellerRole(actor)) {
        filter.createdBy = actor.userId;
      }
      return filter;
    }

    if (query.sellerId) {
      filter.sellerId = query.sellerId;
    }

    return filter;
  }

  async publishScheduledProducts({
    now = new Date(),
    limit = 100,
    actor = null,
  } = {}) {
    const products = await this.productRepository.findScheduledForPublish(
      now,
      limit,
    );
    const results = [];

    for (const product of products) {
      const updatedProduct = await this.productRepository.update(product._id, {
        status: PRODUCT_STATUS.ACTIVE,
        visibility: PRODUCT_VISIBILITY.PUBLIC,
        publishedAt: product.publishedAt || now,
        scheduledAt: null,
        lastUpdatedBy: actor?.userId || "system",
        statusHistory: this.appendStatusHistory(product, {
          fromStatus: product.status,
          toStatus: PRODUCT_STATUS.ACTIVE,
          fromRevisionStatus:
            product.revisionStatus || PRODUCT_REVISION_WORKFLOW_STATUS.NONE,
          toRevisionStatus:
            product.revisionStatus || PRODUCT_REVISION_WORKFLOW_STATUS.NONE,
          actor: actor || { userId: "system", role: "system" },
          reason: "scheduled_publish_job",
        }),
      });
      this._indexProduct(updatedProduct);
      results.push(updatedProduct);
    }

    if (results.length) this._invalidateProductCache();
    return { published: results.length, items: results };
  }

  toPlainObject(value = {}) {
    if (!value) return {};
    const plain =
      typeof value.toObject === "function"
        ? value.toObject({ depopulate: true, flattenMaps: true })
        : { ...value };
    return this.applyVariantDisplayFields(plain);
  }

  getDisplayVariant(product = {}) {
    const variants = Array.isArray(product?.variants) ? product.variants : [];
    if (!variants.length) return null;
    const activeVariants = variants.filter(
      (variant) =>
        variant?.status !== "inactive" && variant?.status !== "out_of_stock",
    );
    const inStockVariants = activeVariants.filter((variant) => {
      const available = variant.availableStock ?? variant.available_stock;
      const availableStock =
        available !== undefined && available !== null && available !== ""
          ? this.toVariantNumber(available, 0)
          : this.toVariantNumber(variant.stock, 0) -
            this.toVariantNumber(variant.reservedStock, 0);
      return availableStock > 0;
    });
    const lowestPricedVariant = (items = []) =>
      [...items].sort((left, right) => {
        const leftPrice = this.hasPayloadValue(left, "salePrice")
          ? this.toVariantNumber(left.salePrice, Infinity)
          : this.toVariantNumber(left.price, Infinity);
        const rightPrice = this.hasPayloadValue(right, "salePrice")
          ? this.toVariantNumber(right.salePrice, Infinity)
          : this.toVariantNumber(right.price, Infinity);
        return leftPrice - rightPrice;
      })[0];

    return (
      inStockVariants.find((variant) => variant?.isDefault === true) ||
      lowestPricedVariant(inStockVariants) ||
      activeVariants.find((variant) => variant?.isDefault === true) ||
      activeVariants[0] ||
      variants[0] ||
      null
    );
  }

  applyVariantDisplayFields(product = {}) {
    const variant = this.getDisplayVariant(product);
    if (!variant) return product;

    const variantPrice = this.toVariantNumber(variant.price, null);
    const variantMrp = this.toVariantNumber(variant.mrp, variantPrice);
    const variantSalePrice = this.hasPayloadValue(variant, "salePrice")
      ? this.toVariantNumber(variant.salePrice, null)
      : null;
    const variantStock = this.toVariantNumber(variant.stock, 0);
    const variantReservedStock = this.toVariantNumber(variant.reservedStock, 0);
    const variantImages = this.normalizeImages(variant.images || []);
    const variantId = String(variant._id || variant.id || "");
    const variantSku = String(variant.sku || "");
    const selectedVariant = {
      ...variant,
      availableStock: Math.max(0, variantStock - variantReservedStock),
      inStock: Math.max(0, variantStock - variantReservedStock) > 0,
    };
    const variants = Array.isArray(product.variants)
      ? [
          selectedVariant,
          ...product.variants.filter((item) => {
            const itemId = String(item?._id || item?.id || "");
            const itemSku = String(item?.sku || "");
            return (
              (variantId && itemId !== variantId) ||
              (!variantId && variantSku && itemSku !== variantSku) ||
              (!variantId && !variantSku && item !== variant)
            );
          }),
        ]
      : product.variants;

    return {
      ...product,
      sku: variant.sku || product.sku,
      price: variantPrice ?? product.price,
      mrp: variantMrp ?? product.mrp,
      salePrice: variantSalePrice,
      stock: variantStock,
      reservedStock: variantReservedStock,
      availableStock: Math.max(0, variantStock - variantReservedStock),
      selectedVariant,
      displayVariant: selectedVariant,
      variants,
      images: variantImages,
      image: variantImages[0] || "",
      color:
        variant.attributes?.color || variant.attributes?.Color || product.color,
    };
  }

  buildStatusHistoryEntry({
    fromStatus = null,
    toStatus = null,
    fromRevisionStatus = null,
    toRevisionStatus = null,
    actor = {},
    reason = null,
    changedFields = [],
    revisionId = null,
  } = {}) {
    return {
      fromStatus,
      toStatus,
      fromRevisionStatus,
      toRevisionStatus,
      actorId: actor.userId || "system",
      actorRole: actor.role || "system",
      reason,
      changedFields: Array.isArray(changedFields) ? changedFields : [],
      revisionId: revisionId ? String(revisionId) : null,
      createdAt: new Date(),
    };
  }

  appendStatusHistory(product, entry = {}) {
    const source = this.toPlainObject(product);
    return [
      ...(Array.isArray(source.statusHistory) ? source.statusHistory : []),
      this.buildStatusHistoryEntry(entry),
    ].slice(-100);
  }

  assertCanAccessManagementProduct(product, actor = {}) {
    if (
      !actor.userId ||
      actor.isSuperAdmin ||
      ["admin", "super-admin"].includes(actor.role)
    ) {
      return;
    }
    if (
      isSellerRole(actor) &&
      String(product.sellerId || "") ===
        String(actor.ownerSellerId || actor.userId)
    ) {
      if (
        isScopedSellerRole(actor) &&
        String(product.createdBy || "") !== String(actor.userId || "")
      ) {
        throw new AppError("Permission denied", 403);
      }
      if (
        actor.organizationId &&
        String(product.organizationId || "") !== String(actor.organizationId)
      ) {
        throw new AppError(
          "Product does not belong to the selected organization",
          403,
        );
      }
      return;
    }
    throw new AppError("Permission denied", 403);
  }

  assertCanReviewProductStatus(actor = {}, status) {
    if (!actor.userId) {
      throw new AppError("Authentication required", 401);
    }
    if (isSellerRole(actor)) {
      throw new AppError("Seller product changes require admin review", 403);
    }
    const requiredAction =
      status === PRODUCT_STATUS.REJECTED
        ? "reject"
        : status === PRODUCT_STATUS.ACTIVE
          ? "approve"
          : "status_change";

    if (hasProductPermission(actor, requiredAction)) {
      return;
    }

    throw new AppError(
      `Permission denied: products:${requiredAction} is required`,
      403,
    );
  }

  assertSellerCanSetStatus(product, nextStatus) {
    const currentStatus = product.status;
    const allowedSellerStatuses = new Set([
      PRODUCT_STATUS.ACTIVE,
      PRODUCT_STATUS.DRAFT,
      PRODUCT_STATUS.PENDING_APPROVAL,
      PRODUCT_STATUS.INACTIVE,
    ]);

    if (!allowedSellerStatuses.has(nextStatus)) {
      throw new AppError(
        "Seller cannot directly approve or reject products",
        403,
      );
    }

    // if (
    //   nextStatus === PRODUCT_STATUS.ACTIVE &&
    //   (currentStatus !== PRODUCT_STATUS.INACTIVE || !product.approvedAt)
    // ) {
    //   throw new AppError(
    //     "Only a previously approved inactive product can be reactivated by seller",
    //     403,
    //   );
    // }

    if (
      currentStatus === PRODUCT_STATUS.ACTIVE &&
      nextStatus !== PRODUCT_STATUS.INACTIVE
    ) {
      throw new AppError(
        "Active product changes must be submitted as a pending revision",
        403,
      );
    }

    if (
      nextStatus === PRODUCT_STATUS.INACTIVE &&
      ![PRODUCT_STATUS.ACTIVE, PRODUCT_STATUS.INACTIVE].includes(currentStatus)
    ) {
      throw new AppError(
        "Only active products can be deactivated by seller",
        400,
      );
    }
  }

  // ─── Customer Reviews ────────────────────────────────────────────────────────

  async submitReview(productId, payload, actor) {
    const buyerId = actor.userId || actor.sub || actor.id;
    const resolvedProductId = this.resolveProductRouteIdentifier(productId, {
      allowRawObjectId: true,
    });
    const orderRepo = new OrderRepository();
    const reviewableItem = await orderRepo.findReviewableOrderItem({
      buyerId,
      productId: resolvedProductId,
      orderId: payload.orderId,
      orderItemId: payload.orderItemId,
    });
    if (!reviewableItem) {
      throw AppError.validation(
        "You can review this product only after this item is delivered.",
      );
    }
    const platformService = new PlatformService();
    return platformService.createProductReview(
      resolvedProductId,
      payload,
      actor,
    );
  }

  async listReviews(productId, query = {}) {
    const resolvedProductId = this.resolveProductRouteIdentifier(productId, {
      allowRawObjectId: true,
    });
    const platformService = new PlatformService();
    return platformService.listPublicProductReviews(resolvedProductId, query);
  }

  async markReviewHelpful(productId, reviewId, actor) {
    const userId = actor.userId || actor.sub || actor.id;
    const platformService = new PlatformService();
    return platformService.toggleHelpfulVote(reviewId, userId);
  }

  async deleteOwnReview(productId, reviewId, actor) {
    const buyerId = actor.userId || actor.sub || actor.id;
    const platformService = new PlatformService();
    return platformService.deleteOwnReview(reviewId, buyerId);
  }

  async getMyReviewForProduct(productId, actor, query = {}) {
    const buyerId = actor.userId || actor.sub || actor.id;
    const resolvedProductId = this.resolveProductRouteIdentifier(productId, {
      allowRawObjectId: true,
    });
    const platformRepo = new PlatformRepository();
    const filter = {
      productId: resolvedProductId,
      buyerId,
      ...(query.orderId ? { orderId: query.orderId } : {}),
      ...(query.orderItemId ? { orderItemId: query.orderItemId } : {}),
    };
    const reviews = await platformRepo.listProductReviews(filter, {
      skip: 0,
      limit: 1,
    });
    if (!reviews.items[0]) return null;
    const platformService = new PlatformService();
    const [review] = await platformService.enrichProductReviewItems(
      reviews.items,
    );
    return review || null;
  }

  async getRelatedProducts(productId, { limit = 20 } = {}) {
    const resolvedProductId = this.resolveProductRouteIdentifier(productId, {
      allowRawObjectId: true,
    });
    const normalizedLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    return remember(
      `products:related:${resolvedProductId}:${normalizedLimit}`,
      300,
      async () => {
        try {
          const product = await ProductModel.findById(resolvedProductId)
            .select("categoryId category brand tags")
            .lean();

          if (!product) {
            return [];
          }

          const categoryReferences = [product.categoryId, product.category]
            .filter(Boolean)
            .map(String);
          let currentCategory = null;

          for (const categoryReference of new Set(categoryReferences)) {
            const category = await this.platformRepository
              .getCategory(categoryReference)
              .catch(() => null);
            if (category && category.active !== false) {
              currentCategory = category;
              break;
            }
          }

          if (!currentCategory) {
            return [];
          }

          const currentCategoryKey = currentCategory.categoryKey;

          // ---------------------------------------------------------
          // 2. FIND SAME CATEGORY / SUBCATEGORY MATCHES
          // ---------------------------------------------------------

          const parentCategory = currentCategory.parentKey
            ? await this.platformRepository
                .getCategory(currentCategory.parentKey)
                .catch(() => null)
            : null;
          const recommendationCategory =
            parentCategory && parentCategory.active !== false
            ? parentCategory
            : currentCategory;
          const descendantKeys = await this.platformRepository
            .getCategoryDescendantKeys(recommendationCategory.categoryKey)
            .catch(() => []);
          const matchingCategoryKeys = [
            ...new Set(
              [
                recommendationCategory.categoryKey,
                String(recommendationCategory._id || ""),
                currentCategoryKey,
                ...descendantKeys,
              ].filter(Boolean),
            ),
          ];

          // ---------------------------------------------------------
          // 3. BUILD RELATED PRODUCT CONDITIONS
          // ---------------------------------------------------------

          const relatedConditions = [];

          // Same category / subcategory
          if (matchingCategoryKeys.length > 0) {
            relatedConditions.push({
              categoryId: {
                $in: matchingCategoryKeys,
              },
            });

            relatedConditions.push({
              category: {
                $in: matchingCategoryKeys,
              },
            });
          }

          if (relatedConditions.length === 0) {
            return [];
          }

          // ---------------------------------------------------------
          // 5. PUBLIC FILTER
          // ---------------------------------------------------------

          const relatedFilter = applyPublicProductFilter({
            _id: {
              $ne: product._id,
            },

            $or: relatedConditions,
          });

          // ---------------------------------------------------------
          // 6. PRODUCT PROJECTION
          // ---------------------------------------------------------

          const results = await this.productRepository.list(
            relatedFilter,
            {
              page: 1,
              limit: Math.max(normalizedLimit * 5, 30),
              skip: 0,
              sortBy: "rating",
            },
            {
              projection: {
                sellerId: 1,
                organizationId: 1,
                storeId: 1,
                warehouseId: 1,
                organizationSnapshot: 1,

                title: 1,
                slug: 1,
                productType: 1,

                visibility: 1,

                categoryId: 1,
                category: 1,
                brand: 1,

                productFamilyCode: 1,
                tags: 1,

                price: 1,
                mrp: 1,
                salePrice: 1,
                currency: 1,

                gstRate: 1,
                hsnCode: 1,
                sku: 1,

                attributes: 1,
                variantAxes: 1,
                hasVariants: 1,
                variants: 1,

                images: 1,
                commonImages: 1,

                stock: 1,
                reservedStock: 1,
                availableStock: 1,

                inventorySettings: 1,
                shipping: 1,

                collectionIds: 1,

                rating: 1,
                reviewCount: 1,

                metadata: 1,

                status: 1,
                approvalStatus: 1,
                revisionStatus: 1,

                analytics: 1,

                createdAt: 1,
                updatedAt: 1,
                approvedAt: 1,

                origin: 1,
              },

              lean: true,
            },
          );

          const items = Array.isArray(results) ? results : results?.items || [];

          // ---------------------------------------------------------
          // 7. REMOVE DUPLICATES
          // ---------------------------------------------------------

          const uniqueProducts = [];
          const seenIds = new Set();

          for (const item of items) {
            const id = String(item._id);

            if (id === String(product._id)) {
              continue;
            }

            if (seenIds.has(id)) {
              continue;
            }

            seenIds.add(id);
            uniqueProducts.push(item);
          }

          // ---------------------------------------------------------
          // 8. FINAL RESPONSE
          // ---------------------------------------------------------

          return uniqueProducts
            .slice(0, normalizedLimit)
            .map((item) => this.withPrimaryImageAlias(item));
        } catch (error) {
          return [];
        }
      },
    );
  }

  async getCrossSellProducts(productId, { limit = 6 } = {}) {
    const resolvedProductId = this.resolveProductRouteIdentifier(productId, {
      allowRawObjectId: true,
    });
    const normalizedLimit = Math.min(Math.max(Number(limit) || 6, 1), 12);
    return remember(
      `products:cross-sell:${resolvedProductId}:${normalizedLimit}`,
      300,
      async () => {
        try {
          const product = await ProductModel.findById(resolvedProductId)
            .select("categoryId category brand")
            .lean();

          if (!product) {
            return [];
          }

          const categoryReferences = [product.categoryId, product.category]
            .filter(Boolean)
            .map(String);
          let currentCategory = null;

          for (const categoryReference of new Set(categoryReferences)) {
            const category = await this.platformRepository
              .getCategory(categoryReference)
              .catch(() => null);
            if (category && category.active !== false) {
              currentCategory = category;
              break;
            }
          }

          if (!currentCategory) {
            return [];
          }

          const currentCategoryKey = currentCategory.categoryKey;

          // 2. Find root category
          let rootCategory = currentCategory;
          let parentKey = currentCategory.parentKey;

          const visited = new Set();

          while (parentKey && !visited.has(parentKey)) {
            visited.add(parentKey);

            const parentCategory = await CategoryTreeModel.findOne({
              categoryKey: parentKey,
              active: { $ne: false },
            }).lean();

            if (!parentCategory) {
              break;
            }

            rootCategory = parentCategory;
            parentKey = parentCategory.parentKey;
          }

          const rootCategoryKey = rootCategory.categoryKey;

          // 3. Find all categories under same root
          const allRootCategories = await CategoryTreeModel.find({
            active: { $ne: false },
          })
            .select("categoryKey parentKey")
            .lean();
          const categoryByKey = new Map(
            allRootCategories.map((category) => [
              String(category.categoryKey),
              category,
            ]),
          );

          const matchingCategoryKeys = [];

          for (const category of allRootCategories) {
            let categoryRoot = category;
            let categoryParentKey = category.parentKey;

            const categoryVisited = new Set();

            while (
              categoryParentKey &&
              !categoryVisited.has(categoryParentKey)
            ) {
              categoryVisited.add(categoryParentKey);

              const parentCategory = categoryByKey.get(
                String(categoryParentKey),
              );

              if (!parentCategory) {
                break;
              }

              categoryRoot = parentCategory;
              categoryParentKey = parentCategory.parentKey;
            }

            if (categoryRoot.categoryKey === rootCategoryKey) {
              matchingCategoryKeys.push(category.categoryKey);
            }
          }

          // Make sure current category is included
          if (!matchingCategoryKeys.includes(currentCategoryKey)) {
            matchingCategoryKeys.push(currentCategoryKey);
          }

          // 4. Same root category products
          const rootCategoryFilter = applyPublicProductFilter({
            _id: {
              $ne: product._id,
            },

            $or: [
              {
                categoryId: {
                  $in: matchingCategoryKeys,
                },
              },
              {
                category: {
                  $in: matchingCategoryKeys,
                },
              },
            ],
          });

          const productProjection = {
            sellerId: 1,
            organizationId: 1,
            storeId: 1,
            warehouseId: 1,
            organizationSnapshot: 1,

            title: 1,
            slug: 1,
            productType: 1,

            visibility: 1,

            categoryId: 1,
            category: 1,
            brand: 1,

            productFamilyCode: 1,
            tags: 1,

            price: 1,
            mrp: 1,
            salePrice: 1,
            currency: 1,

            gstRate: 1,
            hsnCode: 1,
            sku: 1,

            attributes: 1,
            variantAxes: 1,
            hasVariants: 1,
            variants: 1,

            images: 1,
            commonImages: 1,

            stock: 1,
            reservedStock: 1,
            availableStock: 1,

            inventorySettings: 1,
            shipping: 1,

            collectionIds: 1,

            rating: 1,
            reviewCount: 1,

            metadata: 1,

            status: 1,
            approvalStatus: 1,
            revisionStatus: 1,

            analytics: 1,

            createdAt: 1,
            updatedAt: 1,
            approvedAt: 1,

            origin: 1,
          };

          const rootCategoryResults = await this.productRepository.list(
            rootCategoryFilter,
            {
              page: 1,
              limit: Math.max(normalizedLimit * 5, 30),
              skip: 0,
              sortBy: "newest",
            },
            {
              projection: productProjection,
              lean: true,
            },
          );

          let matchedProducts = Array.isArray(rootCategoryResults)
            ? rootCategoryResults
            : rootCategoryResults?.items || [];

          // 5. Fallback: same brand
          if (matchedProducts.length === 0 && product.brand) {
            const brandFilter = applyPublicProductFilter({
              _id: {
                $ne: product._id,
              },

              brand: product.brand,
            });

            const brandResults = await this.productRepository.list(
              brandFilter,
              {
                page: 1,
                limit: Math.max(normalizedLimit * 5, 30),
                skip: 0,
                sortBy: "newest",
              },
              {
                projection: productProjection,
                lean: true,
              },
            );

            matchedProducts = Array.isArray(brandResults)
              ? brandResults
              : brandResults?.items || [];
          }

          // 6. Remove duplicates and current product
          const uniqueProducts = [];
          const seenIds = new Set();

          for (const item of matchedProducts) {
            const id = String(item._id);

            if (id === String(product._id)) {
              continue;
            }

            if (seenIds.has(id)) {
              continue;
            }

            seenIds.add(id);
            uniqueProducts.push(item);
          }

          // 7. Return final products
          return uniqueProducts
            .slice(0, normalizedLimit)
            .map((item) => this.withPrimaryImageAlias(item));
        } catch (error) {
          return [];
        }
      },
    );
  }

  async getUpSellProducts(productId, { limit = 4 } = {}) {
    const resolvedProductId = this.resolveProductRouteIdentifier(productId, {
      allowRawObjectId: true,
    });
    const product = await this.productRepository.findById(resolvedProductId);
    if (!product) return [];

    const basePrice = Number(product.salePrice || product.price || 0);
    const minPrice = basePrice * 1.1; // 10% more expensive
    const maxPrice = basePrice * 3; // Cap at 3x the current price

    const filter = applyPublicProductFilter({
      _id: { $ne: product._id },
      category: product.category,
      $or: [
        { salePrice: { $gte: minPrice, $lte: maxPrice } },
        { price: { $gte: minPrice, $lte: maxPrice } },
      ],
    });

    const results = await this.productRepository.paginate(
      filter,
      { page: 1, limit, skip: 0, sortBy: "rating" },
      {
        projection: {
          title: 1,
          slug: 1,
          images: 1,
          commonImages: 1,
          "variants.images": 1,
          "variants.image": 1,
          price: 1,
          salePrice: 1,
          rating: 1,
          reviewCount: 1,
          brand: 1,
          category: 1,
          availableStock: 1,
        },
        lean: true,
      },
    );

    return (results.items || []).map((item) =>
      this.withPrimaryImageAlias(item),
    );
  }

  computeCompletenessScore(product) {
    const checks = [
      {
        field: "title",
        weight: 10,
        pass: () => !!(product.title || "").trim(),
      },
      {
        field: "description",
        weight: 10,
        pass: () => !!(product.description || "").trim(),
      },
      { field: "category", weight: 10, pass: () => !!product.category },
      { field: "brand", weight: 5, pass: () => !!product.brand },
      {
        field: "price",
        weight: 10,
        pass: () => Number(product.price || product.salePrice || 0) > 0,
      },
      {
        field: "images",
        weight: 15,
        pass: () => (product.images || []).length >= 2,
      },
      { field: "sku", weight: 5, pass: () => !!(product.sku || "").trim() },
      {
        field: "stock",
        weight: 10,
        pass: () => Number(product.stock ?? product.availableStock ?? 0) >= 0,
      },
      { field: "hsnCode", weight: 5, pass: () => !!product.hsnCode },
      {
        field: "gstRate",
        weight: 5,
        pass: () => product.gstRate !== undefined && product.gstRate !== null,
      },
      { field: "productType", weight: 5, pass: () => !!product.productType },
      { field: "tags", weight: 5, pass: () => (product.tags || []).length > 0 },
      {
        field: "metaTitle",
        weight: 5,
        pass: () => !!(product.metaTitle || product.seoTitle || "").trim(),
      },
    ];

    const total = checks.reduce((sum, check) => sum + check.weight, 0);
    const earned = checks
      .filter((check) => check.pass())
      .reduce((sum, check) => sum + check.weight, 0);
    const score = Math.round((earned / total) * 100);

    const missing = checks
      .filter((check) => !check.pass())
      .map((check) => check.field);

    return { score, missing, total, earned };
  }
}

// helper
function isSeller(actor) {
  return isSellerRole(actor);
}

function isSellerRole(actor) {
  return ["seller", "seller-admin", "seller-sub-admin"].includes(actor.role);
}

function isScopedSellerRole(actor) {
  return ["seller-admin", "seller-sub-admin"].includes(actor.role);
}

function hasProductPermission(actor = {}, action) {
  if (actor.isSuperAdmin || ["admin", "super-admin"].includes(actor.role)) {
    return true;
  }

  if (isSellerRole(actor)) {
    return false;
  }

  const actionAliases = {
    approve: ["approve", "review", "approval"],
    reject: ["reject"],
    status_change: ["status_change", "status", "action", "manage"],
  };
  const actions = actionAliases[action] || [action];
  const permissions = new Set(
    Array.isArray(actor.permissions) ? actor.permissions : [],
  );

  return actions.some(
    (candidate) =>
      permissions.has(candidate) || permissions.has(`products:${candidate}`),
  );
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeCategoryKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function splitFilterValues(value) {
  const values = Array.isArray(value) ? value : String(value).split(",");
  return values.map((item) => String(item || "").trim()).filter(Boolean);
}

function buildProductSearchExactFilter(fields = [], value) {
  const values = splitFilterValues(value);
  if (!values.length) return null;

  return {
    bool: {
      should: fields.flatMap((field) =>
        values.length > 1
          ? [{ terms: { [field]: values } }]
          : [{ term: { [field]: values[0] } }],
      ),
      minimum_should_match: 1,
    },
  };
}

function parseFilterValue(value) {
  if (Array.isArray(value)) return { $in: value.map(String) };
  const parts = String(value)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length > 1) return { $in: parts };
  return parts[0] || value;
}

module.exports = {
  ProductService,
  buildRevisionPendingConditions,
  buildRevisionStatusFilter,
  normalizeRevisionWorkflowStatus,
};
