const { randomBytes } = require("crypto");
const { AppError } = require("../../../shared/errors/app-error");
const { ROLES } = require("../../../shared/constants/roles");
const { sendMail } = require("../../../infrastructure/mail/mailer");
const { logger } = require("../../../shared/logger/logger");
const { renderEmailTemplate } = require("../../notification/services/email-template-catalog");
const { UserModel } = require("../../user/models/user.model");
const { NotificationService } = require("../../notification/services/notification.service");
const { eventPublisher } = require("../../../infrastructure/events/event-publisher");
const { makeEvent } = require("../../../contracts/events/event");
const { DOMAIN_EVENTS } = require("../../../contracts/events/domain-events");
const { SellerOrganizationRepository } = require("../../seller/repositories/seller-organization.repository");
const { SupportRepository } = require("../repositories/support.repository");
const {
  CUSTOMER_QUERY_CATEGORIES,
  SELLER_QUERY_CATEGORIES,
  SUPPORT_QUERY_STATUSES,
} = require("../validation/support.validation");

const SELLER_ROLES = new Set([
  ROLES.SELLER,
  ROLES.SELLER_ADMIN,
  ROLES.SELLER_SUB_ADMIN,
]);

const customerCategorySet = new Set(CUSTOMER_QUERY_CATEGORIES);
const sellerCategorySet = new Set(SELLER_QUERY_CATEGORIES);
const statusSet = new Set(SUPPORT_QUERY_STATUSES);
const ADMIN_EMAIL_DELAY_MS = Math.max(
  0,
  Number(process.env.SUPPORT_ADMIN_EMAIL_DELAY_MS || process.env.ADMIN_SUPPORT_EMAIL_DELAY_MS || 30000),
);

class SupportService {
  constructor({
    supportRepository = new SupportRepository(),
    sellerOrganizationRepository = new SellerOrganizationRepository(),
    notificationService = new NotificationService(),
  } = {}) {
    this.supportRepository = supportRepository;
    this.sellerOrganizationRepository = sellerOrganizationRepository;
    this.notificationService = notificationService;
  }

  getSubmitterType(auth = {}) {
    if (SELLER_ROLES.has(auth.role)) return "seller";
    if (auth.role === ROLES.BUYER || !auth.role) return "customer";
    throw new AppError("Only customers and sellers can submit support queries", 403);
  }

  getSupportOwnerId(auth = {}, userType) {
    if (userType === "seller") {
      return String(auth.ownerSellerId || auth.parentSellerId || auth.sub || "");
    }
    return String(auth.sub || "");
  }

  getRequesterName(user = {}, userType) {
    if (userType === "seller") {
      return (
        user.sellerProfile?.displayName ||
        user.sellerProfile?.businessName ||
        user.sellerProfile?.legalBusinessName ||
        user.sellerProfile?.primaryContactName ||
        [user.profile?.firstName, user.profile?.lastName].filter(Boolean).join(" ") ||
        user.email ||
        "Seller"
      );
    }

    return (
      [user.profile?.firstName, user.profile?.lastName].filter(Boolean).join(" ") ||
      user.email ||
      "Customer"
    );
  }

  async getSellerOrganizationSnapshot(auth = {}, sellerId = "") {
    const organizationId = auth.selectedOrganizationId || null;
    if (!organizationId || !sellerId) {
      return { sellerOrganizationId: organizationId, sellerOrganizationName: null };
    }

    const organization = await this.sellerOrganizationRepository
      .findByIdForSeller(sellerId, organizationId)
      .catch(() => null);

    return {
      sellerOrganizationId: organizationId,
      sellerOrganizationName:
        organization?.storeDisplayName ||
        organization?.legalBusinessName ||
        null,
    };
  }

  assertCategoryAllowed(userType, category) {
    const allowed = userType === "seller" ? sellerCategorySet : customerCategorySet;
    if (!allowed.has(category)) {
      throw new AppError("Selected category is not available for this user type", 400);
    }
  }

  generateQueryId(userType) {
    const prefix = userType === "seller" ? "SQ" : "CQ";
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const suffix = randomBytes(3).toString("hex").toUpperCase();
    return `${prefix}-${date}-${suffix}`;
  }

  normalizeOptionalText(value) {
    const text = String(value || "").trim();
    return text || null;
  }

  escapeHtml(value = "") {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  getAdminSupportRecipients() {
    return String(
      process.env.SUPPORT_ADMIN_EMAIL ||
      process.env.ADMIN_SUPPORT_EMAIL ||
      process.env.ADMIN_EMAIL ||
      process.env.SUPPORT_EMAIL ||
      process.env.EMAIL_FROM ||
      "",
    )
      .split(",")
      .map((email) => email.trim())
      .filter(Boolean);
  }

  buildAdminQueryEmail(query = {}) {
    const userType = query.userType === "seller" ? "Seller" : "Customer";
    const subject = `[Support] New ${userType} Query ${query.queryId}`;
    const text = [
      `New ${userType.toLowerCase()} support query received.`,
      `Query ID: ${query.queryId}`,
      `Name: ${query.userName || "N/A"}`,
      `Email: ${query.userEmail || "N/A"}`,
      `Category: ${query.category || "OTHER"}`,
      `Subject: ${query.subject || "N/A"}`,
      "",
      query.message || "",
    ].join("\n");
    const template = renderEmailTemplate({
      templateKey: "support_ticket_admin",
      recipientType: "admin",
      subject,
      message: `A new ${userType.toLowerCase()} support query was submitted.`,
      payload: {
        queryId: query.queryId,
        userType,
        name: query.userName || "N/A",
        email: query.userEmail || "N/A",
        phone: query.userPhone || "N/A",
        category: query.category || "OTHER",
        status: query.status || "open",
        subject: query.subject || "N/A",
        message: query.message || "No message",
        organization: query.sellerOrganizationName || query.sellerOrganizationId,
      },
    });
    return { subject: template.subject, text, html: template.html };
  }

  async notifyAdminsForNewQuery(query = {}) {
    const recipients = this.getAdminSupportRecipients();
    if (!recipients.length) {
      logger.warn({ queryId: query.queryId }, "Support admin email skipped: no admin recipient configured");
      return null;
    }
    const mail = this.buildAdminQueryEmail(query);
    try {
      const result = await sendMail({
        to: recipients.join(","),
        ...mail,
      });
      logger.warn({
        queryId: query.queryId,
        to: recipients,
        messageId: result?.messageId,
        mode: result?.mode,
      }, "Support admin email sent");
      return result;
    } catch (error) {
      logger.error({ err: error, queryId: query.queryId, to: recipients }, "Support admin email failed");
      return null;
    }
  }

  async notifySubmitterForNewQuery(query = {}) {
    const userId = String(query.userId || "").trim();
    if (!userId) return null;
    const subject = "Support Ticket Created";
    const message = "Your support request has been received. Our team will review it and respond soon.";
    const payload = {
      queryId: query.queryId,
      category: query.category,
      status: query.status,
      subject: query.subject,
      userType: query.userType,
      recipientEmail: query.userEmail || null,
      targetType: "support",
      viewUrl: `/support/queries/${encodeURIComponent(query.queryId)}`,
      templateKey: "support_ticket_created",
    };
    await this.notificationService.createNotification({
      userId,
      channel: "in_app",
      subject,
      template: message,
      payload,
      status: "queued",
      idempotencyKey: `support.query.created:${query.queryId}:${userId}:in_app`,
    });
    return this.notificationService.queueEmailForUser(userId, {
      subject,
      message,
      eventName: "support.query.created",
      eventId: query.queryId,
      recipientType: "buyer",
      payload,
    });
  }

  async notifyAdminsInAppForNewQuery(query = {}) {
    const admins = await UserModel.find({
      role: { $in: [ROLES.ADMIN, ROLES.SUB_ADMIN, ROLES.SUPER_ADMIN, "admin", "sub-admin", "super-admin"] },
      accountStatus: { $ne: "deleted" },
    }).select("_id email profile").lean().catch(() => []);
    const subject = "New Support Query";
    const message = `A new ${query.userType || "user"} support query was submitted.`;
    await Promise.all(admins.map((admin) => {
      const adminId = String(admin._id || admin.id);
      return this.notificationService.createNotification({
        userId: adminId,
        channel: "in_app",
        subject,
        template: message,
        payload: {
          queryId: query.queryId,
          category: query.category,
          status: query.status,
          subject: query.subject,
          userType: query.userType,
          targetType: "support",
          viewUrl: `/app/support?queryId=${encodeURIComponent(query.queryId)}`,
          templateKey: "support_ticket_admin",
        },
        status: "queued",
        idempotencyKey: `support.query.created:${query.queryId}:${adminId}:admin:in_app`,
      });
    }));
  }

  async createQuery(payload = {}, auth = {}) {
    const userType = this.getSubmitterType(auth);
    const userId = this.getSupportOwnerId(auth, userType);
    if (!userId) {
      throw new AppError("Authenticated user context is required", 401);
    }

    const category = String(payload.category || "").trim().toUpperCase();
    this.assertCategoryAllowed(userType, category);

    const user = auth.user || {};
    const organizationSnapshot = userType === "seller"
      ? await this.getSellerOrganizationSnapshot(auth, userId)
      : { sellerOrganizationId: null, sellerOrganizationName: null };

    const query = await this.supportRepository.create({
      queryId: this.generateQueryId(userType),
      userId,
      requesterId: auth.sub || userId,
      userType,
      userName: this.getRequesterName(user, userType),
      userEmail: user.email || auth.email || null,
      userPhone: user.phone || user.sellerProfile?.supportPhone || null,
      ...organizationSnapshot,
      category,
      subject: payload.subject,
      message: payload.message,
      attachmentUrls: payload.attachmentUrls || [],
      metadata: {
        ...(payload.metadata || {}),
        otherCategory: this.normalizeOptionalText(payload.otherCategory),
        orderNumber: this.normalizeOptionalText(payload.orderNumber),
        product: this.normalizeOptionalText(payload.product),
        requesterRole: auth.role || null,
        requesterUserId: auth.sub || null,
      },
    });
    setTimeout(() => {
      this.notifyAdminsForNewQuery(query).catch((error) => {
        logger.error({ err: error, queryId: query?.queryId }, "Support admin email async failure");
      });
      this.notifyAdminsInAppForNewQuery(query).catch((error) => {
        logger.error({ err: error, queryId: query?.queryId }, "Support admin in-app async failure");
      });
      this.notifySubmitterForNewQuery(query).catch((error) => {
        logger.error({ err: error, queryId: query?.queryId }, "Support submitter notification async failure");
      });
    }, ADMIN_EMAIL_DELAY_MS).unref?.();
    return query;
  }

  async createPublicQuery(payload = {}) {
    if (payload.inquiryType !== "General Inquiry") {
      throw new AppError("Please sign in to submit order, return, payment, or seller-specific queries.", 403);
    }
    const query = await this.supportRepository.create({
      queryId: `PQ-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${randomBytes(3).toString("hex").toUpperCase()}`,
      userId: null,
      requesterId: null,
      userType: "public",
      userName: this.normalizeOptionalText(payload.name) || "Guest visitor",
      userEmail: this.normalizeOptionalText(payload.email),
      userPhone: this.normalizeOptionalText(payload.phone),
      category: "OTHER",
      subject: payload.subject,
      message: payload.message,
      metadata: { ...(payload.metadata || {}), source: "public_contact_form", inquiryType: payload.inquiryType || null },
    });
    setTimeout(() => {
      this.notifyAdminsForNewQuery(query).catch(() => {});
      this.notifyAdminsInAppForNewQuery(query).catch(() => {});
    }, ADMIN_EMAIL_DELAY_MS).unref?.();
    return query;
  }

  async listMine(query = {}, auth = {}) {
    const userType = this.getSubmitterType(auth);
    const userId = this.getSupportOwnerId(auth, userType);
    return this.supportRepository.list({
      ...query,
      userType,
      userId,
    });
  }

  async getMine(queryId, auth = {}) {
    const userType = this.getSubmitterType(auth);
    const userId = this.getSupportOwnerId(auth, userType);
    const query = await this.supportRepository.findByQueryIdForUser(queryId, userType, userId);
    if (!query) {
      throw new AppError("Support query not found", 404);
    }
    return query;
  }

  async replyMine(queryId, payload = {}, auth = {}) {
    const userType = this.getSubmitterType(auth);
    const userId = this.getSupportOwnerId(auth, userType);
    const existing = await this.supportRepository.findByQueryIdForUser(queryId, userType, userId);
    if (!existing) {
      throw new AppError("Support query not found", 404);
    }

    if (["resolved", "closed"].includes(existing.status)) {
      throw new AppError("This ticket is resolved or closed. Please create a new support ticket.", 400);
    }

    const message = String(payload.message || "").trim();
    if (!message) {
      throw new AppError("Message is required", 400);
    }

    const updated = await this.supportRepository.addReply(queryId, {
      message,
      senderType: userType,
      senderId: auth.sub || userId,
      senderName: this.getRequesterName(auth.user || {}, userType),
    });
    if (!updated) {
      throw new AppError("Ticket is no longer available for replies. Refresh its status.", 409);
    }
    return updated;
  }

  async listForAdmin(filters = {}) {
    if (!["customer", "seller", "public"].includes(filters.userType)) {
      throw new AppError("User type is required", 400);
    }
    return this.supportRepository.list(filters);
  }

  async getForAdmin(queryId) {
    const query = await this.supportRepository.findByQueryId(queryId);
    if (!query) {
      throw new AppError("Support query not found", 404);
    }
    return query;
  }

  async updateStatus(queryId, payload = {}, actor = {}) {
    if (!statusSet.has(payload.status)) {
      throw new AppError("Unsupported query status", 400);
    }
    const existing = await this.getForAdmin(queryId);
    if (existing.status === payload.status && payload.adminNotes === undefined) {
      return existing;
    }
    const updated = await this.supportRepository.updateStatus(queryId, {
      status: payload.status,
      adminNotes: payload.adminNotes,
      actorId: actor.userId,
    });
    if (!updated) {
      throw new AppError("Support query not found", 404);
    }
    const statusChanged = existing.status !== updated.status;
    const replyChanged = String(updated.adminNotes || "").trim() && updated.adminNotes !== existing.adminNotes;
    if (updated.userType === "public") {
      if (statusChanged && ["resolved", "closed"].includes(updated.status) && updated.userEmail) {
        await this.notificationService.queueEmailForUser(null, {
          subject: `Your support query ${updated.queryId} is ${updated.status}`,
          message: `Hello ${updated.userName || "there"}, your support query has been marked ${updated.status} by our team. For further assistance, contact samglobalsupport@gmail.com and mention your query reference.`,
          eventName: "support.public_query.completed",
          eventId: `${updated.queryId}:${updated.status}`,
          recipientType: "public",
          payload: {
            recipientEmail: updated.userEmail,
            templateKey: "support_public_query_completed",
            queryId: updated.queryId,
            userName: updated.userName,
            category: updated.category,
            status: updated.status,
            subject: updated.subject,
            adminMessage: updated.adminNotes || null,
          },
        });
      }
      return updated;
    }
    if (statusChanged || replyChanged) await eventPublisher.publish(makeEvent(statusChanged ? DOMAIN_EVENTS.SUPPORT_STATUS_UPDATED_V1 : DOMAIN_EVENTS.SUPPORT_REPLY_CREATED_V1, {
      buyerId: updated.userId,
      recipientEmail: updated.userEmail || null,
      userName: updated.userName,
      status: updated.status,
      queryNumber: updated.queryId,
      queryId: updated.queryId,
      category: updated.category,
      subject: updated.subject,
      adminMessage: updated.adminNotes || null,
      recipientType: updated.userType === "seller" ? "seller" : "buyer",
      targetType: "support", viewUrl: updated.userType === "seller" ? `/app/support?queryId=${encodeURIComponent(updated.queryId)}` : `/support/tickets/${encodeURIComponent(updated.queryId)}`,
    }, { source: "support-module", aggregateId: updated.queryId }));
    return updated;
  }

  async deleteForAdmin(queryId) {
    const existing = await this.getForAdmin(queryId);
    const deleted = await this.supportRepository.deleteByQueryId(existing.queryId);
    if (!deleted) {
      throw new AppError("Support query not found", 404);
    }
    return {
      deleted: true,
      queryId: deleted.queryId,
    };
  }

  async bulkDeleteForAdmin(payload = {}) {
    const queryIds = Array.from(new Set(
      (Array.isArray(payload.queryIds) ? payload.queryIds : [])
        .map((queryId) => String(queryId || "").trim())
        .filter(Boolean),
    ));

    if (!queryIds.length) {
      throw new AppError("Select at least one support query", 400);
    }

    const result = await this.supportRepository.deleteManyByQueryIds(queryIds);
    return {
      deleted: true,
      ...result,
    };
  }
}

module.exports = { SupportService };
