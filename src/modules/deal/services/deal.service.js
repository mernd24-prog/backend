const { scheduledDealStatus } = require("./deal-schedule");
const { CategoryTreeModel } = require("../../platform/models/category-tree.model");
const { mongoose } = require("../../../infrastructure/mongo/mongo-client");
const { resolveDealVariant, variantPrices, projectDealVariant } = require("./deal-variant");
"use strict";

const { AppError } = require("../../../shared/errors/app-error");
const { DealRepository } = require("../repositories/deal.repository");
const { ProductRepository } = require("../../product/repositories/product.repository");
const { PlatformRepository } = require("../../platform/repositories/platform.repository");
const { NotificationRepository } = require("../../notification/repositories/notification.repository");
const { UserModel } = require("../../user/models/user.model");
const { makeEvent } = require("../../../contracts/events/event");
const { DOMAIN_EVENTS } = require("../../../contracts/events/domain-events");
const { eventPublisher } = require("../../../infrastructure/events/event-publisher");
const { knex } = require("../../../infrastructure/postgres/postgres-client");
const {
  DEAL_STATUS,
  DEAL_TYPE,
  DEAL_FULFILLMENT_MODEL,
  DEAL_TIMELINE_EVENT,
} = require("../models/deal.model");

class DealService {
  constructor({
    dealRepository = new DealRepository(),
    productRepository = new ProductRepository(),
    platformRepository = new PlatformRepository(),
    notificationRepository = new NotificationRepository(),
  } = {}) {
    this.dealRepository = dealRepository;
    this.productRepository = productRepository;
    this.platformRepository = platformRepository;
    this.notificationRepository = notificationRepository;
  }

  isAdmin(actor = {}) {
    return ["admin", "sub-admin", "super-admin"].includes(actor.role) || actor.isSuperAdmin;
  }

  isSeller(actor = {}) {
    return ["seller", "seller-admin", "seller-sub-admin"].includes(actor.role);
  }

  sellerIdFor(actor = {}) {
    return actor.ownerSellerId || actor.sellerId || actor.userId;
  }

  scopeListQuery(query = {}, actor = {}) {
    if (!this.isAdmin(actor)) {
      return { ...query, sellerId: this.sellerIdFor(actor) };
    }
    return query;
  }

  getSellerDisplayName(user = {}) {
    const fullName = [user.profile?.firstName, user.profile?.lastName].filter(Boolean).join(" ").trim();
    return user.sellerProfile?.displayName ||
      user.sellerProfile?.businessName ||
      user.sellerProfile?.legalBusinessName ||
      fullName ||
      user.email ||
      "";
  }

  async getSellerSummaries(sellerIds = []) {
    const ids = Array.from(new Set(
      sellerIds
        .map((sellerId) => String(sellerId || ""))
        .filter((sellerId) => UserModel.base.Types.ObjectId.isValid(sellerId)),
    ));
    if (!ids.length) return new Map();

    const [users, organizations] = await Promise.all([UserModel.find({ _id: { $in: ids } })
      .select("email phone profile sellerProfile accountStatus")
      .lean()
      .catch(() => []),
    knex("seller_organizations").whereIn("seller_id", ids)
      .select("seller_id", "store_display_name", "legal_business_name", "is_default")
      .orderBy("is_default", "desc").orderBy("created_at", "asc"),
    ]);
    const organizationsBySeller = new Map();
    for (const organization of organizations) {
      const id = String(organization.seller_id);
      if (!organizationsBySeller.has(id)) organizationsBySeller.set(id, organization);
    }

    const usersById = new Map(users.map(user => [String(user._id), user]));
    return new Map(ids.map((id) => {
      const user = usersById.get(id) || {};
      const organization = organizationsBySeller.get(id);
      const displayName = organization?.store_display_name || organization?.legal_business_name ||
        this.getSellerDisplayName(user) || "Seller name unavailable";
      return [id, {
        id,
        storeDisplayName: organization?.store_display_name || null,
        displayName,
        businessName: user.sellerProfile?.businessName || user.sellerProfile?.legalBusinessName || null,
        email: user.email || null,
        phone: user.phone || null,
        status: user.accountStatus || null,
      }];
    }));
  }

  async enrichDealsWithSellers(deals = []) {
    if (!deals.length) return deals;
    const sellersById = await this.getSellerSummaries(deals.map((deal) => deal.sellerId || deal.seller_id));
    return deals.map((deal) => {
      const seller = sellersById.get(String(deal.sellerId || deal.seller_id || "")) || null;
      return {
        ...deal,
        seller,
        sellerName: seller?.displayName || null,
      };
    });
  }

  async assertDealVisible(deal, actor = {}) {
    if (!deal) throw new AppError("Deal not found", 404);
    if (this.isAdmin(actor)) return;
    if (String(deal.sellerId || deal.seller_id) !== String(this.sellerIdFor(actor))) {
      throw new AppError("You are not allowed to access this deal", 403);
    }
  }

  async assertDealManageable(deal, actor = {}) {
    await this.assertDealVisible(deal, actor);
    if (this.isAdmin(actor)) return;
    if (![DEAL_STATUS.DRAFT, DEAL_STATUS.REJECTED].includes(deal.status)) {
      throw new AppError("Seller can edit only draft or rejected deals", 409);
    }
  }

  normalizeMoney(value) {
    return Number(Number(value || 0).toFixed(2));
  }

  async normalizeDealPayload(payload = {}, actor = {}, existing = null) {
    const isAdmin = this.isAdmin(actor);
    const sellerId = payload.sellerId || this.sellerIdFor(actor);
    const product = await this.productRepository.findById(payload.productId);
    if (!product) throw new AppError("Product not found", 404);
    if (!this.isAdmin(actor) && String(sellerId) !== String(this.sellerIdFor(actor))) {
      throw new AppError("You cannot create a deal for another seller", 403);
    }
    if (String(product.sellerId) !== String(sellerId)) throw new AppError("Product does not belong to the selected seller", 400);
    const variant = resolveDealVariant(product, payload);
    if (!variant) throw new AppError("Select a valid product variant for this deal", 400);
    if (variant.status === "inactive") throw new AppError("Selected variant is inactive", 400);
    const price = variantPrices(product, variant);
    const availableStock = Math.max(0, Number(variant.stock || 0) - Number(variant.reservedStock || 0));
    const committed = existing ? Number(existing.soldQuantity || 0) + Number(existing.reservedQuantity || 0) : 0;
    const allocation = Number(payload.allocatedQuantity || 0);
    if (allocation < committed) throw new AppError("Deal quantity cannot be below units already sold or reserved", 409);
    if (allocation - committed > availableStock) throw new AppError("Remaining deal quantity exceeds selected variant stock", 400);
    if (!sellerId) throw new AppError("Seller ID is required", 400);
    return {
      ...payload,
      sellerId,
      variantId: String(variant._id || variant.id),
      variantSku: variant.sku,
      ...price,
      status: scheduledDealStatus(payload.status && isAdmin ? payload.status : DEAL_STATUS.DRAFT, payload.startAt, payload.endAt),
      fulfillmentModel: payload.fulfillmentModel || DEAL_FULFILLMENT_MODEL.SELLER_FULFILLED,
      createdBy: actor.userId,
      updatedBy: actor.userId,
      metadata: {
        ...(payload.metadata || {}),
        createdByRole: actor.role || null,
      },
    };
  }

  async listDeals(query = {}, actor = {}) {
    await this.dealRepository.expireDueDeals({ userId: "system", role: "system" });
    const result = await this.dealRepository.listDeals(this.scopeListQuery(query, actor));
    return {
      ...result,
      items: await this.enrichDealsWithSellers(result.items || []),
    };
  }

  async getDeal(dealId, actor = {}) {
    await this.dealRepository.expireDueDeals({ userId: "system", role: "system" });
    const deal = await this.dealRepository.getDealDetail(dealId);
    await this.assertDealVisible(deal, actor);
    const [enriched] = await this.enrichDealsWithSellers(deal ? [deal] : []);
    return enriched || deal;
  }

  async createDeal(payload = {}, actor = {}) {
    const normalized = await this.normalizeDealPayload(payload, actor);
    const deal = await this.dealRepository.createDeal(normalized, {
      eventType: DEAL_TIMELINE_EVENT.CREATED,
      toStatus: normalized.status,
      payload: normalized,
      actorId: actor.userId,
      actorRole: actor.role,
    });
    if (payload.commissionRule) {
      await this.dealRepository.upsertCommissionRule(deal.id, {
        ...payload.commissionRule,
        sellerId: deal.sellerId,
      }, actor);
    }
    if (payload.sponsorship) {
      await this.dealRepository.upsertSponsorship(deal.id, payload.sponsorship, actor);
    }
    await this.publishDealEvent(DOMAIN_EVENTS.DEAL_CREATED_V1, deal, actor);
    return this.dealRepository.getDealDetail(deal.id);
  }

  async updateDeal(dealId, payload = {}, actor = {}) {
    const existing = await this.dealRepository.findDealById(dealId);
    await this.assertDealManageable(existing, actor);
    const normalized = {
      ...existing,
      ...payload,
      sellerId: payload.sellerId || existing.sellerId,
      productId: payload.productId || existing.productId,
      startAt: payload.startAt || existing.startAt,
      endAt: payload.endAt || existing.endAt,
      dealType: payload.dealType || existing.dealType,
      fulfillmentModel: payload.fulfillmentModel || existing.fulfillmentModel,
      updatedBy: actor.userId,
    };
    const committed = Number(existing.soldQuantity || 0) + Number(existing.reservedQuantity || 0);
    if (committed > 0 && ["sellerId", "productId", "variantId", "variantSku"].some(key => String(normalized[key] || "") !== String(existing[key] || ""))) {
      throw new AppError("A deal with sold or reserved units cannot change seller, product or variant", 409);
    }
    const priced = await this.normalizeDealPayload(normalized, { ...actor, userId: existing.created_by || actor.userId }, existing);
    const deal = await this.dealRepository.updateDeal(dealId, {
      ...priced,
      status: scheduledDealStatus(existing.status, normalized.startAt, normalized.endAt),
      createdBy: undefined,
    }, {
      eventType: DEAL_TIMELINE_EVENT.UPDATED,
      fromStatus: existing.status,
      toStatus: scheduledDealStatus(existing.status, normalized.startAt, normalized.endAt),
      payload,
      actorId: actor.userId,
      actorRole: actor.role,
    });
    if (!deal) throw new AppError("Deal not found", 404);
    await this.publishDealEvent(DOMAIN_EVENTS.DEAL_UPDATED_V1, deal, actor);
    return this.dealRepository.getDealDetail(dealId);
  }

  async submitDeal(dealId, payload = {}, actor = {}) {
    const deal = await this.dealRepository.findDealById(dealId);
    await this.assertDealManageable(deal, actor);
    if (![DEAL_STATUS.DRAFT, DEAL_STATUS.REJECTED].includes(deal.status)) {
      throw new AppError("Only draft or rejected deals can be submitted", 409);
    }
    const updated = await this.dealRepository.updateDealStatus(dealId, {
      status: DEAL_STATUS.PENDING_APPROVAL,
      updatedBy: actor.userId,
      metadata: { submittedAt: new Date().toISOString() },
    }, {
      eventType: DEAL_TIMELINE_EVENT.SUBMITTED,
      reason: payload.reason,
      note: payload.note,
      actorId: actor.userId,
      actorRole: actor.role,
    });
    await this.publishDealEvent(DOMAIN_EVENTS.DEAL_SUBMITTED_V1, updated, actor);
    return updated;
  }

  async approveDeal(dealId, payload = {}, actor = {}) {
    if (!this.isAdmin(actor)) throw new AppError("Only admin users can approve deals", 403);
    const deal = await this.dealRepository.findDealById(dealId);
    if (!deal) throw new AppError("Deal not found", 404);
    if (![DEAL_STATUS.PENDING_APPROVAL, DEAL_STATUS.DRAFT].includes(deal.status)) {
      throw new AppError("Only submitted deals can be approved", 409);
    }
    const nextStatus = scheduledDealStatus(DEAL_STATUS.ACTIVE, deal.startAt, deal.endAt);
    if (nextStatus === DEAL_STATUS.EXPIRED) throw new AppError("This deal period has ended; renew the deal before approval", 409);
    const updated = await this.dealRepository.updateDealStatus(dealId, {
      status: nextStatus,
      approvedAt: new Date(),
      approvedBy: actor.userId,
      updatedBy: actor.userId,
      metadata: { approvalNote: payload.note || null },
    }, {
      eventType: DEAL_TIMELINE_EVENT.APPROVED,
      reason: payload.reason,
      note: payload.note,
      actorId: actor.userId,
      actorRole: actor.role,
    });
    await this.publishDealEvent(DOMAIN_EVENTS.DEAL_APPROVED_V1, updated, actor);
    return updated;
  }

  async rejectDeal(dealId, payload = {}, actor = {}) {
    if (!this.isAdmin(actor)) throw new AppError("Only admin users can reject deals", 403);
    const deal = await this.dealRepository.findDealById(dealId);
    if (!deal) throw new AppError("Deal not found", 404);
    if ([DEAL_STATUS.CANCELLED, DEAL_STATUS.COMPLETED, DEAL_STATUS.EXPIRED].includes(deal.status)) {
      throw new AppError("This deal cannot be rejected", 409);
    }
    const updated = await this.dealRepository.updateDealStatus(dealId, {
      status: DEAL_STATUS.REJECTED,
      rejectedAt: new Date(),
      rejectionReason: payload.reason,
      updatedBy: actor.userId,
    }, {
      eventType: DEAL_TIMELINE_EVENT.REJECTED,
      reason: payload.reason,
      note: payload.note,
      actorId: actor.userId,
      actorRole: actor.role,
    });
    await this.publishDealEvent(DOMAIN_EVENTS.DEAL_REJECTED_V1, updated, actor);
    return updated;
  }

  async pauseDeal(dealId, payload = {}, actor = {}) {
    if (!this.isAdmin(actor)) throw new AppError("Only admin users can pause deals", 403);
    const deal = await this.dealRepository.findDealById(dealId);
    if (!deal) throw new AppError("Deal not found", 404);
    if (deal.status !== DEAL_STATUS.ACTIVE) throw new AppError("Only active deals can be paused", 409);
    return this.dealRepository.updateDealStatus(dealId, {
      status: DEAL_STATUS.PAUSED,
      pausedAt: new Date(),
      updatedBy: actor.userId,
    }, {
      eventType: DEAL_TIMELINE_EVENT.PAUSED,
      reason: payload.reason,
      note: payload.note,
      actorId: actor.userId,
      actorRole: actor.role,
    });
  }

  async resumeDeal(dealId, payload = {}, actor = {}) {
    if (!this.isAdmin(actor)) throw new AppError("Only admin users can resume deals", 403);
    const deal = await this.dealRepository.findDealById(dealId);
    if (!deal) throw new AppError("Deal not found", 404);
    if (deal.status !== DEAL_STATUS.PAUSED) throw new AppError("Only paused deals can be resumed", 409);
    const nextStatus = new Date(deal.endAt).getTime() <= Date.now()
      ? DEAL_STATUS.EXPIRED
      : new Date(deal.startAt).getTime() > Date.now()
        ? DEAL_STATUS.SCHEDULED
        : DEAL_STATUS.ACTIVE;
    return this.dealRepository.updateDealStatus(dealId, {
      status: nextStatus,
      updatedBy: actor.userId,
    }, {
      eventType: DEAL_TIMELINE_EVENT.RESUMED,
      reason: payload.reason,
      note: payload.note,
      actorId: actor.userId,
      actorRole: actor.role,
    });
  }

  async cancelDeal(dealId, payload = {}, actor = {}) {
    const deal = await this.dealRepository.findDealById(dealId);
    await this.assertDealVisible(deal, actor);
    if (!this.isAdmin(actor) && ![DEAL_STATUS.DRAFT, DEAL_STATUS.PENDING_APPROVAL, DEAL_STATUS.REJECTED].includes(deal.status)) {
      throw new AppError("Seller can cancel only draft, submitted, or rejected deals", 409);
    }
    if ([DEAL_STATUS.COMPLETED, DEAL_STATUS.EXPIRED, DEAL_STATUS.CANCELLED].includes(deal.status)) {
      throw new AppError("This deal is already closed", 409);
    }
    const updated = await this.dealRepository.updateDealStatus(dealId, {
      status: DEAL_STATUS.CANCELLED,
      cancelledAt: new Date(),
      updatedBy: actor.userId,
      metadata: { cancellationReason: payload.reason || null },
    }, {
      eventType: DEAL_TIMELINE_EVENT.CANCELLED,
      reason: payload.reason,
      note: payload.note,
      actorId: actor.userId,
      actorRole: actor.role,
    });
    await this.publishDealEvent(DOMAIN_EVENTS.DEAL_CANCELLED_V1, updated, actor);
    return updated;
  }

  async renewDeal(dealId, payload = {}, actor = {}) {
    const deal = await this.getDeal(dealId, actor);
    const renewed = await this.createDeal({
      ...deal,
      title: payload.title || `${deal.title} Renewal`,
      startAt: payload.startAt || deal.startAt,
      endAt: payload.endAt || deal.endAt,
      allocatedQuantity: payload.allocatedQuantity ?? deal.allocatedQuantity,
      soldQuantity: 0,
      reservedQuantity: 0,
      status: DEAL_STATUS.DRAFT,
      metadata: {
        ...(deal.metadata || {}),
        renewedFromDealId: deal.id,
      },
    }, actor);
    await this.dealRepository.updateDealStatus(deal.id, {
      status: deal.status,
      updatedBy: actor.userId,
      metadata: { renewedToDealId: renewed.id },
    }, {
      eventType: DEAL_TIMELINE_EVENT.RENEWED,
      payload: { renewedToDealId: renewed.id },
      actorId: actor.userId,
      actorRole: actor.role,
    });
    return renewed;
  }

  async upsertCommissionRule(dealId, payload = {}, actor = {}) {
    if (!this.isAdmin(actor)) throw new AppError("Only admin users can update deal commission", 403);
    const deal = await this.dealRepository.findDealById(dealId);
    if (!deal) throw new AppError("Deal not found", 404);
    return this.dealRepository.upsertCommissionRule(dealId, { ...payload, sellerId: deal.sellerId }, actor);
  }

  async upsertSponsorship(dealId, payload = {}, actor = {}) {
    if (!this.isAdmin(actor)) throw new AppError("Only admin users can update deal sponsorship", 403);
    const deal = await this.dealRepository.findDealById(dealId);
    if (!deal) throw new AppError("Deal not found", 404);
    return this.dealRepository.upsertSponsorship(dealId, payload, actor);
  }

  async removeSponsorship(sponsorshipId, actor = {}) {
    if (!this.isAdmin(actor)) throw new AppError("Only admin users can remove deal sponsorship", 403);
    const row = await this.dealRepository.removeSponsorship(sponsorshipId, actor);
    if (!row) throw new AppError("Sponsorship not found", 404);
    return row;
  }

  async getPublicPlacements(query = {}) {
    return this.dealRepository.listActivePlacements(query);
  }

  normalizeProductForDeal(product = {}) {
    const raw = typeof product.toObject === "function" ? product.toObject() : product;
    return {
      ...raw,
      id: String(raw._id || raw.id || ""),
      _id: raw._id,
    };
  }

  parseDealFilterValues(value) {
    return String(value || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }

  normalizeDealFilterText(value) {
    return String(value ?? "").trim().toLowerCase();
  }

  async resolveDealCategoryFilterKeys(value) {
    const selected = this.parseDealFilterValues(value);
    if (!selected.length) return [];

    const keys = new Set();
    for (const categoryKey of selected) {
      keys.add(categoryKey);
      const descendants = await this.platformRepository
        .getCategoryDescendantKeys(categoryKey)
        .catch(() => []);
      descendants.forEach((descendantKey) => keys.add(descendantKey));
    }
    return [...keys];
  }

  getDealProductAvailableStock(product = {}) {
    if (product.selectedVariant) return Math.max(0, Number(product.availableStock ?? (Number(product.selectedVariant.stock || 0) - Number(product.selectedVariant.reservedStock || 0))));
    const variants = Array.isArray(product.variants) ? product.variants : [];
    const variantStock = variants
      .filter((variant) => variant?.status !== "inactive" && variant?.status !== "out_of_stock")
      .map((variant) => {
        const available = variant.availableStock ?? variant.available_stock;
        if (available !== undefined && available !== null && available !== "") return Number(available);
        return Number(variant.stock || 0) - Number(variant.reservedStock || 0);
      })
      .filter((value) => Number.isFinite(value));

    if (variantStock.length) return variantStock.reduce((total, value) => total + Math.max(0, value), 0);

    const available = product.availableStock ?? product.available_stock;
    if (available !== undefined && available !== null && available !== "") return Number(available);
    return Number(product.stock || 0) - Number(product.reservedStock || 0);
  }

  getDealProductRating(product = {}) {
    return Number(product.rating ?? product.averageRating ?? product.avgRating ?? product.reviewAverage ?? product.reviewRating ?? 0);
  }

  parseDealRatingFilter(value) {
    return this.parseDealFilterValues(value)
      .map((item) => {
        const match = String(item).match(/\d+(\.\d+)?/);
        return match ? Number(match[0]) : NaN;
      })
      .filter((rating) => Number.isFinite(rating) && rating > 0);
  }

  async buildDealProductFacets(items = []) {
    const categoryCounts = new Map();
    const brandCounts = new Map();
    const ratingCounts = new Map([["5", 0], ["4", 0], ["3", 0], ["2", 0], ["1", 0]]);
    const availability = { inStock: 0, outOfStock: 0 };
    let minPrice = null;
    let maxPrice = null;

    items.forEach((product) => {
      const categoryKey = String(product.categoryId || product.category_id || product.category || "").trim();
      if (categoryKey) categoryCounts.set(categoryKey, (categoryCounts.get(categoryKey) || 0) + 1);

      const brand = String(product.brand || product.brand_id || product.brandName || "").trim();
      if (brand) brandCounts.set(brand, (brandCounts.get(brand) || 0) + 1);

      const rating = this.getDealProductRating(product);
      [5, 4, 3, 2, 1].forEach((stars) => {
        if (rating >= stars) ratingCounts.set(String(stars), (ratingCounts.get(String(stars)) || 0) + 1);
      });

      if (this.getDealProductAvailableStock(product) > 0) availability.inStock += 1;
      else availability.outOfStock += 1;

      const price = Number(product.price ?? product.salePrice ?? product.sellingPrice ?? 0);
      if (Number.isFinite(price) && price > 0) {
        minPrice = minPrice === null ? price : Math.min(minPrice, price);
        maxPrice = maxPrice === null ? price : Math.max(maxPrice, price);
      }
    });

    // Fetch only categories referenced by these deal cards. Loading/sorting the
    // entire category tree here made the public listing wait on unrelated data.
    const categoryReferences = [...categoryCounts.keys()];
    const categoryIds = categoryReferences.filter(value => mongoose.Types.ObjectId.isValid(value))
      .map(value => new mongoose.Types.ObjectId(value));
    const [dealCategories, brands] = await Promise.all([
      categoryReferences.length ? CategoryTreeModel.find({ $or: [
        { categoryKey: { $in: categoryReferences } },
        ...(categoryIds.length ? [{ _id: { $in: categoryIds } }] : []),
      ] }).select("categoryKey title parentKey attributeSchema").lean().maxTimeMS(1500) : [],
      this.platformRepository.resolveBrandReferences([...brandCounts.keys()]),
    ]);
    const categoryByReference = new Map();
    for (const category of dealCategories) {
      categoryByReference.set(String(category.categoryKey), category);
      categoryByReference.set(String(category._id), category);
    }
    const attributes = new Map();
    for (const product of items) {
      const category = categoryByReference.get(String(product.categoryId || product.category || ""));
      for (const definition of category?.attributeSchema || []) {
        if (!definition.isFilterable || !definition.isVariantAttribute || !["select", "multi_select", "boolean"].includes(definition.type)) continue;
        const values = this.getDealAttributeValues(product, definition.key);
        if (!values.length) continue;
        if (!attributes.has(definition.key)) attributes.set(definition.key, { key: definition.key, label: definition.label || definition.key, variant: true, values: new Map() });
        const facet = attributes.get(definition.key);
        for (const value of new Set(values.map(String))) facet.values.set(value, (facet.values.get(value) || 0) + 1);
      }
    }

    return {
      categories: [...categoryCounts.entries()].map(([value, count]) => ({
        value,
        label: categoryByReference.get(value)?.title || value,
        parentKey: categoryByReference.get(value)?.parentKey,
        count,
      })),
      brands: [...brandCounts.entries()].map(([value, count]) => ({
        value,
        label: brands.get(value.toLowerCase())?.name || value,
        count,
      })),
      attributes: [...attributes.values()].map(facet => ({ ...facet,
        values: [...facet.values].map(([value, count]) => ({ value, label: value, count })),
      })),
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

  matchesDealDeliveryFilter(product = {}, type = "") {
    const shipping = product.shipping || {};
    if (type === "free") {
      const charge = shipping.shippingCharge ?? shipping.additionalCost;
      return shipping.freeShipping === true || (charge !== undefined && charge !== null && Number(charge) === 0);
    }
    if (type === "express") {
      return (
        shipping.expressDelivery === true ||
        shipping.express_delivery === true ||
        shipping.isExpress === true ||
        String(shipping.shippingMethod || shipping.shippingClass || "").toLowerCase().includes("express") ||
        Number(shipping.estimatedDaysMax ?? shipping.estimatedDaysMin ?? shipping.processingDays ?? Infinity) <= 2
      );
    }
    return true;
  }

  getDealAttributeValues(product, key) {
    const read = attributes => attributes instanceof Map ? attributes.get(key) : attributes?.[key];
    const variants = product.selectedVariant ? [product.selectedVariant] : (product.variants || []).filter(variant => variant.status !== "inactive");
    return [read(product.attributes), ...variants.map(variant => read(variant.attributes))]
      .flatMap(value => Array.isArray(value) ? value : [value])
      .filter(value => value !== undefined && value !== null && value !== "");
  }

  productMatchesDealFilters(product = {}, query = {}) {
    for (const [parameter, value] of Object.entries(query)) {
      const key = parameter.startsWith("attr_") ? parameter.slice(5) : parameter.startsWith("attribute.") ? parameter.slice(10) : null;
      if (!key || value === undefined || value === "") continue;
      const selected = this.parseDealFilterValues(value).map(this.normalizeDealFilterText);
      const actual = this.getDealAttributeValues(product, key).map(this.normalizeDealFilterText);
      if (!selected.some(item => actual.includes(item))) return false;
    }
    const search = String(query.q || query.search || "").trim().toLowerCase();
    if (search) {
      const haystack = [
        product.title,
        product.name,
        product.description,
        product.sku,
        product.brand,
        product.category,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(search)) return false;
    }
    const categoryKeys = Array.isArray(query.categoryKeys) && query.categoryKeys.length
      ? query.categoryKeys
      : this.parseDealFilterValues(query.category_id || query.category);
    if (categoryKeys.length) {
      const selected = categoryKeys.map(this.normalizeDealFilterText);
      const productValues = [
        product.category,
        product.categoryId,
        product.category_id,
        product.categoryKey,
        product.categoryName,
      ].map(this.normalizeDealFilterText);
      if (!selected.some((value) => productValues.includes(value))) return false;
    }

    const brand = query.brand_id || query.brand;
    if (brand) {
      const selected = this.parseDealFilterValues(brand).map(this.normalizeDealFilterText);
      const productValues = [
        product.brand,
        product.brandId,
        product.brand_id,
        product.brandName,
        product.manufacturer,
      ].map(this.normalizeDealFilterText);
      if (!selected.some((value) => productValues.includes(value))) return false;
    }

    const minPrice = query.min_price ?? query.minPrice;
    if (minPrice !== undefined && minPrice !== "" && Number(product.price || product.salePrice || 0) < Number(minPrice)) {
      return false;
    }
    const maxPrice = query.max_price ?? query.maxPrice;
    if (maxPrice !== undefined && maxPrice !== "" && Number(product.price || product.salePrice || 0) > Number(maxPrice)) {
      return false;
    }

    const rating = query.min_rating || query.minRating || query.rating;
    const selectedRatings = this.parseDealRatingFilter(rating);
    if (selectedRatings.length && !selectedRatings.some((value) => this.getDealProductRating(product) >= value)) return false;

    const inStock = query.in_stock === "true" || query.inStock === "true";
    const outOfStock = query.out_of_stock === "true" || query.outOfStock === "true";
    if (inStock || outOfStock) {
      const hasStock = this.getDealProductAvailableStock(product) > 0;
      if (inStock && !outOfStock && !hasStock) return false;
      if (outOfStock && !inStock && hasStock) return false;
    }

    if ((query.free_delivery === "true" || query.freeDelivery === "true") && !this.matchesDealDeliveryFilter(product, "free")) return false;
    if ((query.express_delivery === "true" || query.expressDelivery === "true") && !this.matchesDealDeliveryFilter(product, "express")) return false;

    return true;
  }

  sortDealProducts(items = [], sort = "") {
    const sorted = [...items];
    if (sort === "price_asc") {
      return sorted.sort((left, right) => Number(left.price || 0) - Number(right.price || 0));
    }
    if (sort === "price_desc") {
      return sorted.sort((left, right) => Number(right.price || 0) - Number(left.price || 0));
    }
    if (sort === "ending_soon") {
      return sorted.sort((left, right) => new Date(left.deal?.endAt || 0) - new Date(right.deal?.endAt || 0));
    }
    if (sort === "discount") {
      return sorted.sort((left, right) => Number(right.discountPercent || 0) - Number(left.discountPercent || 0));
    }
    return sorted;
  }

  async getPublicDealProducts(query = {}) {
    await this.dealRepository.expireDueDeals({ userId: "system", role: "system" });

    const page = Math.max(1, Number(query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit || 12)));
    const categoryKeys = await this.resolveDealCategoryFilterKeys(query.category_id || query.category);
    const normalizedQuery = { ...query, categoryKeys };
    const dealRows = await this.dealRepository.listActiveDealProducts({
      sellerId: normalizedQuery.sellerId,
      productId: normalizedQuery.productId,
      dealType: normalizedQuery.dealType,
      sortBy: ["price_asc", "price_desc", "ending_soon", "discount"].includes(normalizedQuery.sort)
        ? "priority"
        : normalizedQuery.sortBy,
      sortDir: normalizedQuery.sortDir,
      limit: 500,
    });

    const productIds = Array.from(new Set(dealRows.map((deal) => String(deal.productId)).filter(Boolean)));
    const products = await this.productRepository.findByIds(productIds);
    const productById = new Map(
      products.map((product) => {
        const normalized = this.normalizeProductForDeal(product);
        return [String(normalized._id || normalized.id), normalized];
      }),
    );

    const items = dealRows
      .map((deal) => {
        const baseProduct = productById.get(String(deal.productId));
        const product = baseProduct ? projectDealVariant(baseProduct, deal) : null;
        if (!product || product.status !== "active") return null;


        const dealBadge = deal.metadata?.dealBadge || deal.metadata?.badge || "Deal";
        const remainingQuantity = Math.max(
          0,
          Number(deal.allocatedQuantity || 0) -
            Number(deal.soldQuantity || 0) -
            Number(deal.reservedQuantity || 0),
        );

        return {
          ...product,
          id: String(product._id || product.id),
          listingKey: `${deal.id}:${deal.variantId || deal.variantSku}`,
          productId: String(product._id || product.id),
          price: Number(product.salePrice || 0),
          salePrice: Number(product.salePrice || 0),
          sellingPrice: Number(product.salePrice || 0),
          mrp: Number(product.mrp || product.price || 0),
          originalPrice: Number(product.mrp || product.price || 0),
          compareAtPrice: Number(product.mrp || product.price || 0),
          discountPercent: Number(product.discountPercent || 0),
          metadata: {
            ...(product.metadata || {}),
            isDealProduct: true,
            dealBadge,
            dealSource: deal.metadata?.dealSource || null,
          },
          deal: {
            dealId: deal.id,
            dealNumber: deal.dealNumber,
            title: deal.title,
            badge: dealBadge,
            source: deal.metadata?.dealSource || null,
            dealType: deal.dealType,
            variantId: product.variantId, variantSku: product.variantSku,
            catalogPrice: product.mrp, sellingPrice: product.salePrice,
            allocatedQuantity: Number(deal.allocatedQuantity || 0),
            soldQuantity: Number(deal.soldQuantity || 0),
            reservedQuantity: Number(deal.reservedQuantity || 0),
            remainingQuantity,
            maxQuantityPerOrder: deal.maxQuantityPerOrder,
            startAt: deal.startAt,
            endAt: deal.endAt,
          },
        };
      })
      .filter(Boolean);

    const facetItems = items.filter(product => this.productMatchesDealFilters(product, {
      categoryKeys, q: normalizedQuery.q || normalizedQuery.search,
    }));
    const sortedItems = this.sortDealProducts(items.filter(product => this.productMatchesDealFilters(product, normalizedQuery)), normalizedQuery.sort);
    const total = sortedItems.length;
    const offset = (page - 1) * limit;
    const facets = await this.buildDealProductFacets(facetItems);
    return {
      items: sortedItems.slice(offset, offset + limit),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 0,
      facets,
    };
  }

  async getAnalytics(query = {}, actor = {}) {
    await this.dealRepository.expireDueDeals({ userId: "system", role: "system" });
    const filters = this.scopeListQuery(query, actor);
    return this.dealRepository.getAnalytics(filters);
  }

  async listPayouts(query = {}, actor = {}) {
    return this.dealRepository.listPayouts(this.scopeListQuery(query, actor));
  }

  async generatePayout(payload = {}, actor = {}) {
    if (!this.isAdmin(actor)) throw new AppError("Only admin users can generate deal payouts", 403);
    throw new AppError("Deal earnings are paid through Seller Payouts. Use the seller payout workflow.", 410);
  }

  async processPayout(payoutId, payload = {}, actor = {}) {
    if (!this.isAdmin(actor)) throw new AppError("Only admin users can process deal payouts", 403);
    throw new AppError("Separate deal payouts have been retired. Use Seller Payouts; historical records remain read-only.", 410);
  }

  async findActiveDealForItem(input = {}) {
    const deal = await this.dealRepository.findActiveDealForItem(input);
    if (!deal) return null;
    return this.buildDealPricingSnapshot(deal);
  }

  buildDealPricingSnapshot(deal = {}) {
    return {
      dealId: deal.id,
      dealNumber: deal.dealNumber || deal.deal_number,
      title: deal.title,
      sellerId: deal.sellerId,
      productId: deal.productId,
      variantId: deal.variantId || null,
      variantSku: deal.variantSku || null,
      dealType: deal.dealType,
      catalogPrice: deal.catalogPrice,
      sellingPrice: deal.sellingPrice,
      startAt: deal.startAt,
      endAt: deal.endAt,
      allocatedQuantity: deal.allocatedQuantity,
      soldQuantity: deal.soldQuantity,
      reservedQuantity: deal.reservedQuantity,
      maxQuantityPerOrder: deal.maxQuantityPerOrder,
      commissionRuleSnapshot: deal.commissionRuleSnapshot || {},
      fulfillmentSnapshot: {
        dealId: deal.id,
        fulfillmentModel: deal.fulfillmentModel,
      },
    };
  }

  async reserveOrderSales(order, actor = {}) {
    if (!order?.id) return { reserved: 0, items: [] };
    const items = order.items || [];
    return this.dealRepository.reserveOrderSales({ orderId: order.id, orderItems: items, actor });
  }

  async commitOrderSales(orderId, actor = {}) {
    return this.dealRepository.updateSalesForOrder(orderId, {
      status: "confirmed",
      eventType: DEAL_TIMELINE_EVENT.SALE_CONFIRMED,
      actor,
    });
  }

  async releaseOrderSales(orderId, actor = {}) {
    return this.dealRepository.updateSalesForOrder(orderId, {
      status: "cancelled",
      eventType: DEAL_TIMELINE_EVENT.CANCELLED,
      actor,
    });
  }

  async cancelOrderItemSales(orderId, cancellationId, items, actor = {}) {
    return this.dealRepository.cancelOrderItemSales(orderId, cancellationId, items, actor);
  }

  async markOrderDeliveryVerified(orderId, actor = {}) {
    return this.dealRepository.updateSalesForOrder(orderId, {
      status: "delivered",
      payoutEligible: true,
      eventType: DEAL_TIMELINE_EVENT.DELIVERY_VERIFIED,
      actor,
    });
  }

  async publishDealEvent(eventName, deal, actor = {}) {
    if (!eventName || !deal) return;
    await eventPublisher.publish(
      makeEvent(
        eventName,
        {
          dealId: deal.id,
          dealNumber: deal.dealNumber || deal.deal_number,
          sellerId: deal.sellerId || deal.seller_id,
          productId: deal.productId || deal.product_id,
          status: deal.status,
          updatedBy: actor.userId || null,
        },
        { source: "deal-module", aggregateId: deal.id },
      ),
    );
  }
}

module.exports = { DealService };
