const { NotificationRepository } = require("../repositories/notification.repository");
const { createQueue } = require("../../../shared/queues/queue-factory");
const { eventBus } = require("../../../infrastructure/events/event-bus");
const { DOMAIN_EVENTS } = require("../../../contracts/events/domain-events");
const { makeEvent } = require("../../../contracts/events/event");
const { eventPublisher } = require("../../../infrastructure/events/event-publisher");
const { NotificationPreferenceModel, NotificationQueueModel } = require("../models/notification-preference.model");
const { ROLES } = require("../../../shared/constants/roles");
const { UserModel } = require("../../user/models/user.model");
const { SellerOrganizationRepository } = require("../../seller/repositories/seller-organization.repository");
const { ORDER_STATUS, PAYMENT_PROVIDER, PAYMENT_STATUS } = require("../../../shared/domain/commerce-constants");
const { env } = require("../../../config/env");
const { renderEmailTemplate } = require("./email-template-catalog");
const { SMS_TEMPLATE_KEYS } = require("../../../infrastructure/msg/sms");

const notificationQueue = createQueue("notifications");
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
let subscribersRegistered = false;
const { shouldNotify, notificationIdentity } = require("./notification-policy");
const { resolveNotificationContent, normalizeNotificationPayload, sellerNotificationPayload } = require("./notification-content");
const { deliveryDecision } = require("./delivery-preferences");
const SELLER_ROLES = new Set([
  ROLES.SELLER,
  ROLES.SELLER_ADMIN,
  ROLES.SELLER_SUB_ADMIN,
]);

class NotificationService {
  constructor({ notificationRepository = new NotificationRepository() } = {}) {
    this.notificationRepository = notificationRepository;
    this.registerSubscribers();
  }

  registerSubscribers() {
    if (subscribersRegistered) {
      return;
    }

    subscribersRegistered = true;

    eventBus.subscribe(DOMAIN_EVENTS.AUTH_USER_REGISTERED_V1, async (event) => {
      if (!shouldNotify(DOMAIN_EVENTS.AUTH_USER_REGISTERED_V1, event.payload)) return;
      const { userId, email, profile = {} } = event.payload;
      if (!email || !emailPattern.test(String(email).trim())) return;
      await notificationQueue.add("welcome-email", {
        userId, email: String(email).trim(),
        customerName: [profile.firstName, profile.lastName].filter(Boolean).join(" "),
      }, {
        jobId: ["welcome-email", userId || email].filter(Boolean).join("|"),
        delay: env.smtp.queue.initialDelayMs,
        attempts: 3,
        backoff: {
          type: "exponential",
          delay: env.smtp.queue.retryBackoffMs,
        },
      });

    });

    this.registerCommerceSubscribers();
  }

  registerCommerceSubscribers() {
    const definitions = [
      [DOMAIN_EVENTS.ORDER_CREATED_V1, "Order Created", (p) => `Your order ${p.orderNumber || p.orderId} has been created.`],
      [DOMAIN_EVENTS.ORDER_PAID_V1, "Order Confirmed", (p) => `Your order ${p.orderNumber || p.orderId} has been confirmed.`],
      [DOMAIN_EVENTS.ORDER_PAYMENT_FAILED_V1, "Payment Failed", (p) => `Payment could not be completed for order ${p.orderNumber || p.orderId}. Check payment status before retrying. If your account was debited, contact support with the payment reference.`],
      [DOMAIN_EVENTS.ORDER_CANCELLED_V1, "Order Cancelled", (p) => `Order ${p.orderNumber || p.orderId} was cancelled.`],
      [DOMAIN_EVENTS.ORDER_STATUS_UPDATED_V1, "Order Updated", (p) => `Order ${p.orderNumber || p.orderId} is now ${String(p.status || "").replace(/_/g, " ")}.`],
      [DOMAIN_EVENTS.RETURN_REQUESTED_V1, "Return Requested", (p) => `Return requested for order ${p.orderNumber || p.orderId}.`],
      [DOMAIN_EVENTS.RETURN_STATUS_UPDATED_V1, "Return Updated", (p) => `Return ${p.returnNumber || p.returnId} is now ${String(p.status || "").replace(/_/g, " ")}.`],
      [DOMAIN_EVENTS.RETURN_APPROVED_V1, "Return Approved", (p) => `Return ${p.returnNumber || p.returnId} has been approved.`],
      [DOMAIN_EVENTS.RETURN_REJECTED_V1, "Return Rejected", (p) => `Return ${p.returnNumber || p.returnId} has been rejected.`],
      [DOMAIN_EVENTS.RETURN_RECEIVED_V1, "Return Received", (p) => `Return ${p.returnNumber || p.returnId} has been received.`],
      [DOMAIN_EVENTS.RETURN_REFUNDED_V1, "Return Refunded", (p) => `Refund processed for return ${p.returnNumber || p.returnId}.`],
      [DOMAIN_EVENTS.REFUND_PROCESSED_V1, "Refund Processed", (p) => `Refund ${p.referenceId || p.returnId || ""} has been processed.`],
      [DOMAIN_EVENTS.REFUND_FAILED_V1, "Refund Failed", (p) => `Refund failed for order ${p.orderNumber || p.returnNumber || p.orderId || p.returnId}.`],
      [DOMAIN_EVENTS.PAYMENT_REFUNDED_V1, "Payment Refunded", (p) => `Payment refund processed for order ${p.orderNumber || p.orderId}.`],
      [DOMAIN_EVENTS.SHIPMENT_CREATED_V1, "Shipment Created", (p) => `Shipment created for order ${p.orderNumber || p.orderId}.`],
      [DOMAIN_EVENTS.SHIPMENT_TRACKING_UPDATED_V1, "Shipment Updated", (p) => `Shipment ${p.shipmentId} is ${String(p.status || "").replace(/_/g, " ")}.`],
      [DOMAIN_EVENTS.SHIPMENT_ETA_UPDATED_V1, "Delivery Date Updated", (p) => `The expected delivery date for order ${p.orderNumber || p.orderId} is now ${new Date(p.expectedDeliveryAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" })}.`],
      [DOMAIN_EVENTS.SHIPMENT_DELIVERED_V1, "Shipment Delivered", (p) => `Order ${p.orderNumber || p.orderId} has been delivered.`],
      [DOMAIN_EVENTS.DEAL_SUBMITTED_V1, "Deal Submitted", (p) => `Deal ${p.dealNumber || p.dealId} is waiting for approval.`],
      [DOMAIN_EVENTS.DEAL_APPROVED_V1, "Deal Approved", (p) => `Deal ${p.dealNumber || p.dealId} has been approved.`],
      [DOMAIN_EVENTS.DEAL_REJECTED_V1, "Deal Rejected", (p) => `Deal ${p.dealNumber || p.dealId} was rejected.`],
      [DOMAIN_EVENTS.DEAL_CANCELLED_V1, "Deal Cancelled", (p) => `Deal ${p.dealNumber || p.dealId} was cancelled.`],
      [DOMAIN_EVENTS.SHIPMENT_FAILED_V1, "Shipment Failed", (p) => `Shipment failed for order ${p.orderNumber || p.orderId}.`],
      [DOMAIN_EVENTS.SHIPMENT_RTO_V1, "Shipment RTO", (p) => `Shipment for order ${p.orderNumber || p.orderId} is returning to origin.`],
      [DOMAIN_EVENTS.INVOICE_GENERATED_V1, "Invoice Generated", (p) => `Invoice generated for order ${p.orderNumber || p.orderId}.`],
      [DOMAIN_EVENTS.CREDIT_NOTE_GENERATED_V1, "Credit Note Generated", (p) => `Credit note generated for order ${p.orderNumber || p.orderId}.`],
      [DOMAIN_EVENTS.WARRANTY_REGISTERED_V1, "Warranty Registered", () => "Warranty information was recorded. Review the coverage and dates in your account."],
      [DOMAIN_EVENTS.WARRANTY_CLAIMED_V1, "Warranty Claim Received", () => "A warranty claim was received. Review its current status in your account."],
      [DOMAIN_EVENTS.WARRANTY_CLAIM_STATUS_UPDATED_V1, "Warranty Claim Updated", () => "A warranty claim decision is available. Review the status and next steps."],
      [DOMAIN_EVENTS.SUPPORT_REPLY_CREATED_V1, "Support Reply", () => "There is a new reply to your support request."],
      [DOMAIN_EVENTS.SUPPORT_STATUS_UPDATED_V1, "Support Ticket Updated", () => "Your support ticket status changed. Review its latest decision."],
      [DOMAIN_EVENTS.KYC_STATUS_UPDATED_V1, "Verification Updated", () => "A verification decision is available in your account."],
      [DOMAIN_EVENTS.NOTIFICATION_USE_CASE_V1, "Account Update", () => "An update is available in your account."],
    ];

    definitions.forEach(([eventName, subject, templateBuilder]) => {
      eventBus.subscribe(eventName, async (event) => {
        if (!shouldNotify(eventName, event.payload)) return;
        if (eventName === DOMAIN_EVENTS.NOTIFICATION_USE_CASE_V1 && event.payload.notificationCaseId === "N047") {
          if (!event.payload.userId) return;
          const recipientType = event.payload.recipientType === "seller" ? "seller" : "buyer";
          const payload = this.withViewMetadata({ ...event.payload, recipientType, eventName, eventId: event.id }, recipientType);
          const content = resolveNotificationContent(eventName, payload, recipientType);
          await this.createNotification({ userId: String(event.payload.userId), channel: "in_app",
            subject: content.subject, template: content.message, payload, status: "queued",
            idempotencyKey: `${eventName}:${event.id}:${event.payload.userId}:${recipientType}:in_app` });
          return;
        }
        if (eventName === DOMAIN_EVENTS.NOTIFICATION_USE_CASE_V1 && event.payload.notificationCaseId === "N038") {
          // Rebuild from an allowlist: risk reasons and notes never enter customer messages.
          const safePayload = {
            notificationCaseId: "N038", orderId: event.payload.orderId,
            orderNumber: event.payload.orderNumber, status: "on_hold",
            eventName, eventId: event.id,
          };
          const customerId = event.payload.userId || event.payload.buyerId;
          const recipients = [
            ...(customerId ? [{ id: String(customerId), type: "buyer" }] : []),
            ...(await this.findAdminRecipients()).map(admin => ({ id: String(admin._id || admin.id), type: "admin" })),
          ];
          await Promise.all(recipients.map(async recipient => {
            const payload = this.withViewMetadata({ ...safePayload, recipientType: recipient.type }, recipient.type);
            const content = resolveNotificationContent(eventName, payload, recipient.type);
            await this.createNotification({ userId: recipient.id, channel: "in_app",
              subject: content.subject, template: content.message, payload, status: "queued",
              idempotencyKey: `${eventName}:${event.id}:${recipient.id}:${recipient.type}:in_app` });
            if (this.shouldQueueEmail(eventName, recipient.type, payload)) {
              await this.queueEmailForUser(recipient.id, { subject: content.subject, message: content.message,
                eventName, eventId: event.id, recipientType: recipient.type, payload });
            }
          }));
          return;
        }
        const notificationSubject = eventName === DOMAIN_EVENTS.ORDER_STATUS_UPDATED_V1 &&
          String(event.payload.status || event.payload.orderStatus || "").toLowerCase() === ORDER_STATUS.CONFIRMED
          ? "Order Confirmed" : subject;
        const userId = event.payload.buyerId || event.payload.userId;
        const customerRecipientType = event.payload.recipientType === "seller" ? "seller" : "buyer";
        const customerPayload = this.withViewMetadata(event.payload, customerRecipientType);
        let suppressCustomerOrderCreated = false;
        if (eventName === DOMAIN_EVENTS.ORDER_CREATED_V1 && customerRecipientType === "buyer") {
          const provider = String(event.payload.paymentProvider || event.payload.payment_provider || "").toLowerCase();
          const isCod = ["cod", "cash_on_delivery"].includes(provider);
          const confirmed = String(event.payload.status || event.payload.orderStatus || "").toLowerCase() === ORDER_STATUS.CONFIRMED ||
            ["captured", "paid", "completed"].includes(String(event.payload.paymentStatus || event.payload.payment_status || "").toLowerCase());
          suppressCustomerOrderCreated = !isCod || !confirmed;
        }
        const hasCustomerEmail = Boolean(
          customerPayload.recipientEmail ||
            customerPayload.recipient_email ||
            customerPayload.customerEmail ||
            customerPayload.customer_email ||
            customerPayload.buyerEmail ||
            customerPayload.buyer_email ||
            customerPayload.email,
        );
        if (userId && !suppressCustomerOrderCreated) {
          await this.createNotification({
            userId,
            channel: "in_app",
            subject: notificationSubject,
            template: templateBuilder(event.payload),
            payload: {
              eventName,
              eventId: event.id,
              recipientType: customerRecipientType,
              ...customerPayload,
            },
            status: "queued",
            idempotencyKey: `${eventName}:${event.id}:${userId}:buyer:in_app`,
          });
        }

        if (!suppressCustomerOrderCreated && (userId || hasCustomerEmail) && this.shouldQueueEmail(eventName, customerRecipientType, event.payload)) {
          await this.queueEmailForUser(userId, {
            subject: notificationSubject,
            message: templateBuilder(event.payload),
            eventName,
            eventId: event.id,
            recipientType: customerRecipientType,
            payload: customerPayload,
          });
        }

        if (userId && !suppressCustomerOrderCreated) {
          await this.queueCommerceSmsForUser(userId, eventName, event.id, customerPayload);
        }

        const sellerIds = this.extractSellerRecipientIds(event.payload)
          .filter((sellerId) => String(sellerId) !== String(userId || ""));
        await Promise.all(sellerIds.map(async (sellerId) => {
          const sellerMessage = this.buildSellerCommerceMessage(eventName, event.payload, templateBuilder);
          const sellerPayload = this.withViewMetadata(sellerNotificationPayload(event.payload, sellerId), "seller");
          await this.createNotification({
            userId: sellerId,
            channel: "in_app",
            subject: notificationSubject,
            template: sellerMessage,
            payload: {
              eventName,
              eventId: event.id,
              recipientType: "seller",
              ...sellerPayload,
            },
            status: "queued",
            idempotencyKey: `${eventName}:${event.id}:${sellerId}:seller:in_app`,
          });
          if (this.shouldQueueEmail(eventName, "seller", event.payload)) {
            await this.queueEmailForUser(sellerId, {
              subject: notificationSubject,
              message: sellerMessage,
              eventName,
              eventId: event.id,
              recipientType: "seller",
              payload: sellerPayload,
            });
          }
        }));

        if (this.shouldQueueAdminEmail(eventName, event.payload)) {
          const admins = await this.findAdminRecipients();
          const adminPayload = this.withViewMetadata(event.payload, "admin");
          await Promise.all(admins.map((admin) => this.queueEmailForUser(String(admin._id || admin.id), {
            subject: notificationSubject,
            message: templateBuilder(event.payload),
            eventName,
            eventId: event.id,
            recipientType: "admin",
            payload: {
              ...adminPayload,
              adminName: admin.profile?.firstName || admin.email || "",
            },
          })));
        }
      });
    });

    this.registerOnboardingSubscribers();
    this.registerPayoutSubscribers();
    this.registerGrowthPartnerSubscribers();
    this.registerInventorySubscribers();
    this.registerProductSubscribers();
  }

  registerOnboardingSubscribers() {
    eventBus.subscribe(DOMAIN_EVENTS.SELLER_KYC_SUBMITTED_V1, async (event) => {
      const admins = await this.findAdminRecipients();
      await Promise.all(admins.map(async (admin) => {
        const adminId = String(admin._id || admin.id);
        const enrichedPayload = await this.enrichSellerPayload(event.payload);
        const sellerName = this.sellerDisplayName(enrichedPayload);
        const businessName = enrichedPayload.legalBusinessName ||
          enrichedPayload.storeDisplayName ||
          enrichedPayload.legalName ||
          sellerName;
        const subject = "Seller Onboarding Awaiting Approval";
        const message = `${businessName || "A seller"} completed seller onboarding and is ready for admin review.`;
        const payload = {
          ...enrichedPayload,
          eventName: event.eventName,
          eventId: event.id,
          emailDedupeEventName: "seller.onboarding_submitted.admin",
          submittedAt: event.payload.submittedAt || event.occurredAt,
          emailDedupeKey: `seller-onboarding:${enrichedPayload.sellerId || event.id}:${event.payload.submissionCycle || "initial"}`,
          recipientType: "admin",
          adminName: admin.profile?.firstName || admin.email || "",
          sellerName,
          legalBusinessName: enrichedPayload.legalBusinessName || "Not provided",
          targetType: "seller_onboarding",
          viewUrl: `/app/seller-organizations?sellerId=${encodeURIComponent(enrichedPayload.sellerId || "")}`,
        };
        await this.createNotification({
          userId: adminId,
          channel: "in_app",
          subject,
          template: message,
          payload,
          status: "queued",
          idempotencyKey: `${event.eventName}:${event.id}:${adminId}:admin:in_app`,
        });
        if (admin.role !== ROLES.SUPER_ADMIN) return;
        await this.queueEmailForUser(adminId, {
          subject,
          message,
          eventName: event.eventName,
          eventId: event.id,
          recipientType: "admin",
          payload,
        });
      }));
    });

    eventBus.subscribe(DOMAIN_EVENTS.USER_KYC_SUBMITTED_V1, async (event) => {
      const admins = await this.findAdminRecipients();
      await Promise.all(admins.map(async (admin) => {
        const adminId = String(admin._id || admin.id);
        const subject = "Customer KYC Submitted";
        const message = "A customer submitted KYC details for review.";
        const payload = {
          ...event.payload,
          eventName: event.eventName,
          eventId: event.id,
          recipientType: "admin",
          adminName: admin.profile?.firstName || admin.email || "",
          targetType: "customer_kyc",
          viewUrl: `/app/users?userId=${encodeURIComponent(event.payload.userId || "")}`,
        };
        await this.createNotification({
          userId: adminId,
          channel: "in_app",
          subject,
          template: message,
          payload,
          status: "queued",
          idempotencyKey: `${event.eventName}:${event.id}:${adminId}:admin:in_app`,
        });
        await this.queueEmailForUser(adminId, {
          subject,
          message,
          eventName: event.eventName,
          eventId: event.id,
          recipientType: "admin",
          payload,
        });
      }));
    });

    eventBus.subscribe(DOMAIN_EVENTS.SELLER_ORGANIZATION_CREATED_V1, async (event) => {
      const admins = await this.findAdminRecipients();
      await Promise.all(admins.map(async (admin) => {
        const adminId = String(admin._id || admin.id);
        const enrichedPayload = await this.enrichSellerPayload(event.payload);
        const sellerName = this.sellerDisplayName(enrichedPayload);
        const businessName = enrichedPayload.legalBusinessName || enrichedPayload.storeDisplayName || sellerName;
        const subject = "Seller Onboarding Awaiting Approval";
        const message = `${businessName || "A seller"} submitted seller onboarding details and is ready for admin review.`;
        const payload = {
          ...enrichedPayload,
          eventName: event.eventName,
          eventId: event.id,
          emailDedupeEventName: "seller.onboarding_submitted.admin",
          submittedAt: event.payload.submittedAt || event.occurredAt,
          emailDedupeKey: `seller-onboarding:${enrichedPayload.sellerId || event.id}:${event.payload.submissionCycle || "initial"}`,
          recipientType: "admin",
          adminName: admin.profile?.firstName || admin.email || "",
          sellerName,
          legalBusinessName: enrichedPayload.legalBusinessName || "Not provided",
          targetType: "seller_onboarding",
          viewUrl: `/app/seller-organizations?sellerId=${encodeURIComponent(enrichedPayload.sellerId || "")}`,
        };
        await this.createNotification({
          userId: adminId,
          channel: "in_app",
          subject,
          template: message,
          payload,
          status: "queued",
          idempotencyKey: `${event.eventName}:${event.id}:${adminId}:admin:in_app`,
        });
        if (admin.role !== ROLES.SUPER_ADMIN) return;
        await this.queueEmailForUser(adminId, {
          subject,
          message,
          eventName: event.eventName,
          eventId: event.id,
          recipientType: "admin",
          payload,
        });
      }));
    });

    const sellerStatusEvents = [
      DOMAIN_EVENTS.SELLER_ORGANIZATION_STATUS_UPDATED_V1,
    ];
    sellerStatusEvents.forEach((eventName) => {
      eventBus.subscribe(eventName, async (event) => {
        const sellerId = event.payload.sellerId;
        const status = event.payload.status || event.payload.verificationStatus || event.payload.approvalStatus;
        if (!sellerId || !["verified", "approved", "active", "live", "rejected"].includes(String(status || ""))) return;
        // Approval emails represent the organization's review decision, not later
        // KYC, bank, or go-live updates on an already approved organization.
        if (Array.isArray(event.payload.changedFields) &&
          !event.payload.changedFields.includes("approvalStatus")) return;
        const isRejected = String(status) === "rejected";
        const subject = isRejected ? "Seller Onboarding Rejected" : "Seller Onboarding Approved";
        const message = isRejected
          ? `Your seller onboarding was rejected. ${event.payload.rejectionReason || "Please review the requested changes and resubmit."}`
          : "Your seller onboarding has been approved. You can continue selling on Sam Global.";
        const payload = {
          ...event.payload,
          eventName,
          eventId: event.id,
          recipientType: "seller",
          targetType: "seller_onboarding",
          viewUrl: "/app/seller-status",
        };
        await this.createNotification({
          userId: sellerId,
          channel: "in_app",
          subject,
          template: message,
          payload,
          status: "queued",
          idempotencyKey: `${eventName}:${event.id}:${sellerId}:seller:in_app`,
        });
        await this.queueEmailForUser(sellerId, {
          subject,
          message,
          eventName,
          eventId: event.id,
          recipientType: "seller",
          payload,
        });
      });
    });
  }

  sellerDisplayName(payload = {}) {
    const profile = payload.profile || {};
    const sellerProfile = payload.sellerProfile || {};
    return payload.sellerName || sellerProfile.legalBusinessName ||
      sellerProfile.displayName ||
      [profile.firstName, profile.lastName].filter(Boolean).join(" ").trim() ||
      payload.email ||
      "A seller";
  }

  async enrichSellerPayload(payload = {}) {
    const sellerId = payload.sellerId || payload.userId;
    if (!sellerId) return payload;

    const seller = await UserModel.findById(sellerId)
      .select("email phone profile sellerProfile userName full_name")
      .lean()
      .catch(() => null);
    if (!seller) return payload;

    const profile = seller.profile || {};
    const sellerProfile = seller.sellerProfile || {};
    const organizations = new SellerOrganizationRepository();
    const organization = payload.legalBusinessName ? null : await organizations.findDefaultBySeller(sellerId);
    const sellerName = [profile.firstName, profile.lastName].filter(Boolean).join(" ").trim() ||
      sellerProfile.primaryContactName || payload.sellerName || payload.legalName || "Seller";

    return {
      ...payload,
      sellerName,
      email: payload.email || seller.email,
      sellerEmail: payload.sellerEmail || seller.email,
      phone: payload.phone || seller.phone,
      sellerPhone: payload.sellerPhone || seller.phone,
      legalBusinessName: payload.legalBusinessName || organization?.legalBusinessName || sellerProfile.legalBusinessName || sellerProfile.businessName,
      storeDisplayName: payload.storeDisplayName || organization?.storeDisplayName || sellerProfile.displayName || sellerProfile.storeDisplayName,
      businessType: payload.businessType || sellerProfile.businessType,
      gstin: payload.gstin || sellerProfile.gstNumber,
      pan: payload.pan || sellerProfile.panNumber,
      businessAddress: payload.businessAddress || sellerProfile.billingAddress || sellerProfile.businessAddress,
      kycStatus: payload.kycStatus || sellerProfile.kycStatus,
      bankVerificationStatus: payload.bankVerificationStatus || sellerProfile.bankVerificationStatus,
      onboardingStatus: payload.onboardingStatus || sellerProfile.onboardingStatus,
      goLiveStatus: payload.goLiveStatus || sellerProfile.goLiveStatus,
    };
  }

  registerPayoutSubscribers() {
    eventBus.subscribe(DOMAIN_EVENTS.SELLER_BANK_VERIFICATION_UPDATED_V1, async (event) => {
      const { sellerId, status, message } = event.payload;
      if (!sellerId || !["verified", "failed", "review_required"].includes(status)) return;
      await this.createNotification({ userId: sellerId, channel: "in_app", subject: "Bank verification update",
        template: message || `Your bank verification is ${String(status).replace(/_/g, " ")}.`,
        payload: { ...event.payload, eventName: event.eventName, eventId: event.id,
          recipientType: "seller", targetType: "seller_bank", viewUrl: "/app/my-organizations" },
        status: "queued", idempotencyKey: `${event.eventName}:${event.id}:${sellerId}:seller:in_app` });
    });
    eventBus.subscribe(DOMAIN_EVENTS.SELLER_PAYOUT_STATUS_UPDATED_V1, async (event) => {
      const sellerId = event.payload.sellerId;
      if (!sellerId) return;
      const status = String(event.payload.status || "").replace(/_/g, " ");
      const subject = "Payout Update";
      const message = `Your payout ${event.payload.payoutId || ""} is now ${status}.`;
      const payload = {
        ...event.payload,
        eventName: event.eventName,
        eventId: event.id,
        recipientType: "seller",
        targetType: "payout",
        viewUrl: event.payload.viewUrl || `/app/seller-payouts?payoutId=${encodeURIComponent(event.payload.payoutId || "")}`,
      };
      await this.createNotification({
        userId: sellerId,
        channel: "in_app",
        subject,
        template: message,
        payload,
        status: "queued",
        idempotencyKey: `${event.eventName}:${event.id}:${sellerId}:seller:in_app`,
      });
      await this.queueEmailForUser(sellerId, {
        subject,
        message,
        eventName: event.eventName,
        eventId: event.id,
        recipientType: "seller",
        payload,
      });
    });
  }

  registerGrowthPartnerSubscribers() {
    eventBus.subscribe(DOMAIN_EVENTS.REFERRAL_REWARDED_V1, async (event) => {
      const { referrerUserId, refereeUserId } = event.payload || {};
      const growthPartnerUserId = event.payload?.growthPartnerUserId || event.payload?.partnerUserId;
      if (growthPartnerUserId || event.payload?.recipientEmail) {
        const subject = "Growth Partner Order Reward Pending";
        const orderRef = event.payload?.orderNumber ? ` ${event.payload.orderNumber}` : "";
        const message = `An order${orderRef} was placed using your Growth Partner code. Your reward remains pending until the configured release conditions are met.`;
        const payload = {
          ...event.payload,
          eventName: event.eventName,
          eventId: event.id,
          recipientType: "growth_partner",
          targetType: "growth_reward",
          status: event.payload?.status || "pending",
          viewUrl: "/app/referral-commerce",
          templateKey: "usecase_referral_reward_pending",
        };

        if (growthPartnerUserId) {
          await this.createNotification({
            userId: String(growthPartnerUserId),
            channel: "in_app",
            subject,
            template: message,
            payload,
            status: "queued",
            idempotencyKey: `${event.eventName}:${event.id}:${growthPartnerUserId}:growth_partner_order:in_app`,
          });
        }

        await this.queueEmailForUser(growthPartnerUserId ? String(growthPartnerUserId) : "", {
          subject,
          message,
          eventName: event.eventName,
          eventId: event.id,
          recipientType: "growth_partner",
          payload,
        });
        return;
      }

      const referrerAmount = env.commerce?.referralReferrerBonus || event.payload?.referrerRewardAmount || 0;
      const refereeAmount = env.commerce?.referralRefereeBonus || event.payload?.refereeRewardAmount || 0;

      if (referrerUserId) {
        const subject = "Growth Reward Credited";
        const message = "A Growth Partner reward has been credited to your account.";
        const payload = {
          ...event.payload,
          eventName: event.eventName,
          eventId: event.id,
          recipientType: "growth_partner",
          targetType: "growth_reward",
          rewardAmount: referrerAmount,
          status: "credited",
          viewUrl: "/app/referral-commerce",
          templateKey: "usecase_reward_credited",
        };
        await this.createNotification({
          userId: String(referrerUserId),
          channel: "in_app",
          subject,
          template: message,
          payload,
          status: "queued",
          idempotencyKey: `${event.eventName}:${event.id}:${referrerUserId}:growth_partner:in_app`,
        });
        await this.queueEmailForUser(String(referrerUserId), {
          subject,
          message,
          eventName: event.eventName,
          eventId: event.id,
          recipientType: "growth_partner",
          payload,
        });
      }

      if (refereeUserId) {
        const subject = "Welcome Reward Credited";
        const message = "Your welcome reward has been credited to your Sam Global account.";
        const payload = {
          ...event.payload,
          eventName: event.eventName,
          eventId: event.id,
          recipientType: "buyer",
          targetType: "growth_reward",
          rewardAmount: refereeAmount,
          status: "credited",
          viewUrl: "/wallet",
          templateKey: "usecase_reward_credited",
        };
        await this.createNotification({
          userId: String(refereeUserId),
          channel: "in_app",
          subject,
          template: message,
          payload,
          status: "queued",
          idempotencyKey: `${event.eventName}:${event.id}:${refereeUserId}:buyer:in_app`,
        });
        await this.queueEmailForUser(String(refereeUserId), {
          subject,
          message,
          eventName: event.eventName,
          eventId: event.id,
          recipientType: "buyer",
          payload,
        });
      }
    });
  }

  registerInventorySubscribers() {
    eventBus.subscribe(DOMAIN_EVENTS.INVENTORY_LOW_STOCK_V1, async (event) => {
      const sellerId = event.payload?.sellerId;
      if (!sellerId) return;
      const subject = "Low Stock Alert";
      const message = "A product has reached its low stock threshold.";
      const payload = {
        ...event.payload,
        eventName: event.eventName,
        eventId: event.id,
        recipientType: "seller",
        targetType: "inventory",
        viewUrl: "/app/inventory",
        templateKey: "low_stock_alert",
      };
      await this.createNotification({
        userId: String(sellerId),
        channel: "in_app",
        subject,
        template: message,
        payload,
        status: "queued",
        idempotencyKey: `${event.eventName}:${event.id}:${sellerId}:seller:in_app`,
      });
      await this.queueEmailForUser(String(sellerId), {
        subject,
        message,
        eventName: event.eventName,
        eventId: event.id,
        recipientType: "seller",
        payload,
      });

      const admins = await this.findAdminRecipients();
      await Promise.all(admins.map(async (admin) => {
        const adminId = String(admin._id || admin.id);
        await this.createNotification({
          userId: adminId,
          channel: "in_app",
          subject,
          template: message,
          payload: {
            ...payload,
            recipientType: "admin",
            adminName: admin.profile?.firstName || admin.email || "",
            viewUrl: "/app/inventory",
          },
          status: "queued",
          idempotencyKey: `${event.eventName}:${event.id}:${adminId}:admin:in_app`,
        });
      }));
    });
  }

  registerProductSubscribers() {
    eventBus.subscribe(DOMAIN_EVENTS.PRODUCT_SUBMITTED_V1, async (event) => {
      const sellerId = event.payload?.sellerId;
      if (sellerId) {
        await this.createNotification({
          userId: String(sellerId),
          channel: "in_app",
          subject: "Product submitted for review",
          template: "Your product has been submitted for review. Check its details and approval status in the product screen.",
          payload: {
            ...event.payload,
            eventName: event.eventName,
            eventId: event.id,
            recipientType: "seller",
            targetType: "product",
            templateKey: "usecase_product_submitted_for_approval",
            viewUrl: event.payload.viewUrl || "/app/products",
          },
          status: "queued",
          idempotencyKey: `${event.eventName}:${event.id}:${sellerId}:seller:in_app`,
        });
      }
      const admins = await this.findAdminRecipients();
      const action = event.payload.action === "updated" ? "updated" : "added";
      const seller = await this.enrichSellerPayload({ sellerId: event.payload.sellerId });
      const sellerDetails = {
        sellerName: seller.sellerName,
        sellerEmail: seller.sellerEmail,
        sellerPhone: seller.sellerPhone,
        legalBusinessName: seller.legalBusinessName,
        storeDisplayName: seller.storeDisplayName,
      };
      const subject = action === "updated" ? "Seller Product Updated — Review Required" : "New Seller Product — Approval Required";
      const message = `A seller ${action} ${event.payload.productName || "a product"}. Please review the product details.`;
      await Promise.all(admins.map(async (admin) => {
        const adminId = String(admin._id || admin.id);
        const payload = { ...event.payload, ...sellerDetails, eventName: event.eventName, eventId: event.id,
          recipientType: "admin", targetType: "product", templateKey: "product_submitted_admin" };
        await this.createNotification({ userId: adminId, channel: "in_app", subject, template: message,
          payload, status: "queued", idempotencyKey: `${event.eventName}:${event.id}:${adminId}:admin:in_app` });
        await this.queueEmailForUser(adminId, { subject, message, eventName: event.eventName,
          eventId: event.id, recipientType: "admin", payload });
      }));
    });
    [
      [DOMAIN_EVENTS.PRODUCT_APPROVED_V1, "Product Approved", "Your product has been approved.", "product_approved"],
      [DOMAIN_EVENTS.PRODUCT_REJECTED_V1, "Product Needs Changes", "Your product was not approved. Please review the requested changes.", "product_rejected"],
    ].forEach(([eventName, subject, message, templateKey]) => {
      eventBus.subscribe(eventName, async (event) => {
        const sellerId = event.payload?.sellerId;
        if (!sellerId) return;
        const payload = {
          ...event.payload,
          eventName,
          eventId: event.id,
          recipientType: "seller",
          targetType: "product",
          templateKey,
          viewUrl: event.payload?.viewUrl || "/app/products",
        };
        await this.createNotification({
          userId: String(sellerId),
          channel: "in_app",
          subject,
          template: message,
          payload,
          status: "queued",
          idempotencyKey: `${eventName}:${event.id}:${sellerId}:seller:in_app`,
        });
        await this.queueEmailForUser(String(sellerId), {
          subject,
          message,
          eventName,
          eventId: event.id,
          recipientType: "seller",
          payload,
        });
      });
    });
  }

  withViewMetadata(payload = {}, recipientType = "buyer") {
    const orderId = payload.orderId || payload.order_id || "";
    const returnId = payload.returnId || payload.return_id || "";
    const payoutId = payload.payoutId || payload.payout_id || "";
    const viewUrl = payload.viewUrl ||
      (returnId ? recipientType === "buyer" ? `/returns?returnId=${encodeURIComponent(returnId)}` : `/app/returns?returnId=${encodeURIComponent(returnId)}` : "") ||
      (payoutId ? `/app/seller-payouts?payoutId=${encodeURIComponent(payoutId)}` : "") ||
      (orderId
        ? recipientType === "buyer"
          ? `/orders/${encodeURIComponent(orderId)}`
          : `/app/orders/view/${encodeURIComponent(orderId)}`
        : "");
    return {
      ...payload,
      ...(viewUrl ? { viewUrl } : {}),
      targetType: returnId ? "return" : payoutId ? "payout" : orderId ? "order" : payload.targetType,
    };
  }

  async queueEmailForUser(userId, { subject, message, eventName, eventId, recipientType, payload = {} }) {
    if (!shouldNotify(eventName, payload)) return;
    payload = normalizeNotificationPayload(eventName, payload);
    const content = resolveNotificationContent(eventName, payload, recipientType);
    if (content) {
      subject = content.subject;
      message = content.message;
      payload = { ...payload, templateKey: content.templateKey, useCaseId: content.useCaseId };
    }
    const preference = userId ? await NotificationPreferenceModel.findOne({ userId }).lean() : null;
    const decision = deliveryDecision(preference, { channel: "email", eventName, payload });
    if (!decision.allowed) return { skipped: true, reason: decision.reason };
    const isBuyerRecipient = ["buyer", "customer"].includes(String(recipientType || ""));
    const isSellerRecipient = String(recipientType || "") === "seller";
    const directEmail = isBuyerRecipient
      ? payload.recipientEmail || payload.recipient_email || payload.customerEmail || payload.customer_email || payload.buyerEmail || payload.buyer_email || payload.email
      : payload.recipientEmail || payload.recipient_email || (isSellerRecipient ? this.extractSellerRecipientEmail(payload, userId) : null);
    const to = directEmail || await this.findUserEmail(userId, recipientType);
    if (!to || !emailPattern.test(String(to).trim())) return;
    const referenceId = payload.emailDedupeKey || payload.orderId || payload.returnId || payload.payoutId || eventId;
    const statusKey = this.emailJobStatusKey(eventName, payload);
    const identity = notificationIdentity(eventName, payload);
    const jobIdentity = identity ? [identity, recipientType, userId || to].join("|") : [
      payload.emailDedupeEventName || eventName,
      referenceId,
      statusKey,
      recipientType,
      userId || to,
    ].filter(Boolean).join("|");
    const jobId = identity || jobIdentity.includes(":")
      ? require("node:crypto").createHash("sha256").update(jobIdentity).digest("hex")
      : jobIdentity;
    const dispatch = await NotificationQueueModel.findOneAndUpdate({ idempotencyKey: jobId }, { $setOnInsert: {
      userId: userId || to, type: "email", channel: eventName, recipient: to, subject, body: message,
      payload, status: "queued", scheduledFor: new Date(Date.now() + decision.delay),
    } }, { upsert: true, new: true });
    await notificationQueue.add("templated-email", {
      dispatchId: String(dispatch._id || dispatch.id),
      userId,
      to,
      subject,
      message,
      eventName,
      eventId,
      recipientType,
      payload,
    }, {
      jobId,
      delay: Math.max(Number(env.smtp.queue.initialDelayMs || 0), decision.delay),
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: env.smtp.queue.retryBackoffMs,
      },
    });
  }

  async findUserEmail(userId, recipientType = "buyer") {
    if (!userId) return null;
    const id = String(userId);
    const isObjectId = UserModel.db.base.Types.ObjectId.isValid(id);
    const projection = "email sellerProfile";
    let user = isObjectId
      ? await UserModel.findById(id).select(projection).lean().catch(() => null)
      : null;

    if (!user && String(recipientType || "") === "seller") {
      user = await UserModel.findOne({
        $or: [
          { ownerSellerId: id },
          { parentSellerId: id },
        ],
        accountStatus: { $ne: "deleted" },
      }).select(projection).lean().catch(() => null);
    }

    return user?.email || user?.sellerProfile?.supportEmail || null;
  }

  resolveCommerceSms(eventName, payload = {}) {
    const orderNumber = payload.orderNumber || payload.order_number || payload.orderId || payload.order_id;
    const amount = payload.amount ?? payload.totalAmount ?? payload.total_amount ?? payload.refundAmount ?? payload.refund_amount;
    const paymentReference = payload.paymentReference || payload.payment_reference || payload.transactionId || payload.transaction_id;
    const refundReference = payload.refundReference || payload.refund_reference || payload.referenceId || payload.reference_id;
    const trackingNumber = payload.trackingNumber || payload.tracking_number || payload.awb || payload.awbNumber;
    const status = String(payload.status || payload.shipmentStatus || "").toLowerCase();
    const definitions = {
      [DOMAIN_EVENTS.ORDER_CREATED_V1]: [SMS_TEMPLATE_KEYS.ORDER_PLACED, { orderNumber, amount }],
      [DOMAIN_EVENTS.ORDER_PAID_V1]: [SMS_TEMPLATE_KEYS.PAYMENT_SUCCESS, { amount, orderNumber, paymentReference }],
      [DOMAIN_EVENTS.ORDER_PAYMENT_FAILED_V1]: [SMS_TEMPLATE_KEYS.PAYMENT_FAILED, { orderNumber }],
      [DOMAIN_EVENTS.PAYMENT_FAILED_V1]: [SMS_TEMPLATE_KEYS.PAYMENT_FAILED, { orderNumber }],
      [DOMAIN_EVENTS.ORDER_CANCELLED_V1]: [SMS_TEMPLATE_KEYS.ORDER_CANCELLED, { orderNumber }],
      [DOMAIN_EVENTS.RETURN_REFUNDED_V1]: [SMS_TEMPLATE_KEYS.REFUND_COMPLETED, { amount, orderNumber, refundReference }],
      [DOMAIN_EVENTS.REFUND_PROCESSED_V1]: [SMS_TEMPLATE_KEYS.REFUND_COMPLETED, { amount, orderNumber, refundReference }],
      [DOMAIN_EVENTS.PAYMENT_REFUNDED_V1]: [SMS_TEMPLATE_KEYS.REFUND_COMPLETED, { amount, orderNumber, refundReference }],
      [DOMAIN_EVENTS.SHIPMENT_CREATED_V1]: [SMS_TEMPLATE_KEYS.SHIPMENT_DISPATCHED, { orderNumber, trackingNumber }],
      [DOMAIN_EVENTS.SHIPMENT_DELIVERED_V1]: [SMS_TEMPLATE_KEYS.ORDER_DELIVERED, { orderNumber }],
      [DOMAIN_EVENTS.SHIPMENT_FAILED_V1]: [SMS_TEMPLATE_KEYS.DELIVERY_FAILED, { orderNumber }],
    };
    if (eventName === DOMAIN_EVENTS.SHIPMENT_TRACKING_UPDATED_V1) {
      if (["out_for_delivery", "out-for-delivery"].includes(status)) return [SMS_TEMPLATE_KEYS.OUT_FOR_DELIVERY, { orderNumber }];
      if (["dispatched", "shipped", "in_transit"].includes(status)) return [SMS_TEMPLATE_KEYS.SHIPMENT_DISPATCHED, { orderNumber, trackingNumber }];
      if (["delivered"].includes(status)) return [SMS_TEMPLATE_KEYS.ORDER_DELIVERED, { orderNumber }];
      if (["failed", "delivery_failed"].includes(status)) return [SMS_TEMPLATE_KEYS.DELIVERY_FAILED, { orderNumber }];
      return null;
    }
    return definitions[eventName] || null;
  }

  async queueCommerceSmsForUser(userId, eventName, eventId, payload = {}) {
    if (!shouldNotify(eventName, payload)) return;
    if (!env.sms.transactionalEnabled) return;
    const resolved = this.resolveCommerceSms(eventName, payload);
    if (!resolved) return;
    const preference = await NotificationPreferenceModel.findOne({ userId }).lean();
    const decision = deliveryDecision(preference, { channel: "sms", eventName, payload });
    if (!decision.allowed || preference?.channels?.sms !== true) return;
    const id = String(userId || "");
    const user = UserModel.db.base.Types.ObjectId.isValid(id)
      ? await UserModel.findById(id).select("phone phoneNormalized").lean().catch(() => null)
      : null;
    const mobile = payload.recipientPhone || payload.customerPhone || payload.buyerPhone || user?.phoneNormalized || user?.phone;
    if (!mobile) return;
    const [template, variables] = resolved;
    if (Object.values(variables).some((value) => value === undefined || value === null || String(value).trim() === "")) return;
    await notificationQueue.add("templated-sms", { mobile, template, variables, idempotencyKey: `${eventName}:${eventId}:${userId}` }, {
      delay: decision.delay,
      jobId: ["sms", eventName, eventId, userId].join("|"),
      attempts: 3,
      backoff: { type: "exponential", delay: 60000 },
    });
  }

  async queueDirectEmail({ to, subject, html, text, from, idempotencyKey }) {
    if (!to || !emailPattern.test(String(to).trim())) return;
    const jobId = idempotencyKey
      ? `direct-email:${idempotencyKey}`
      : ["direct-email", to, subject].filter(Boolean).join("|");
    await notificationQueue.add("direct-email", {
      to,
      subject,
      html,
      text,
      from,
    }, {
      jobId,
      delay: env.smtp.queue.initialDelayMs,
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: env.smtp.queue.retryBackoffMs,
      },
    });
  }

  isOnlinePaymentProvider(payload = {}) {
    const provider = payload.paymentProvider || payload.payment_provider || payload.metadata?.paymentProvider;
    return [PAYMENT_PROVIDER.RAZORPAY, PAYMENT_PROVIDER.STRIPE].includes(provider);
  }

  emailJobStatusKey(eventName, payload = {}) {
    if (
      [DOMAIN_EVENTS.ORDER_PAID_V1, DOMAIN_EVENTS.ORDER_STATUS_UPDATED_V1].includes(eventName) &&
      String(payload.status || "") === ORDER_STATUS.CONFIRMED
    ) {
      return "confirmed";
    }
    return eventName === DOMAIN_EVENTS.ORDER_STATUS_UPDATED_V1
      ? payload.status || payload.orderStatus || "updated"
      : "";
  }

  shouldQueueEmail(eventName, recipientType = "buyer", payload = {}) {
    if (!shouldNotify(eventName, payload)) return false;
    if (payload.notificationCaseId === "N022" && recipientType === "seller") return true;

    const isBuyerRecipient = ["buyer", "customer"].includes(
      String(recipientType || ""),
    );
    const isSellerRecipient = String(recipientType || "") === "seller";

    if (isBuyerRecipient && eventName === DOMAIN_EVENTS.INVOICE_GENERATED_V1) {
      return false;
    }

    if (eventName === DOMAIN_EVENTS.ORDER_CREATED_V1) {
      if (isSellerRecipient) return !this.isOnlinePaymentProvider(payload);
      if (isBuyerRecipient) {
        return String(payload.status || payload.orderStatus || "").toLowerCase() === ORDER_STATUS.CONFIRMED ||
          ["captured", "paid", "completed"].includes(String(payload.paymentStatus || payload.payment_status || "").toLowerCase());
      }
      return true;
    }

    if (isSellerRecipient) {
      if ([DOMAIN_EVENTS.SUPPORT_STATUS_UPDATED_V1, DOMAIN_EVENTS.SUPPORT_REPLY_CREATED_V1].includes(eventName)) return true;
      if ([DOMAIN_EVENTS.DEAL_APPROVED_V1, DOMAIN_EVENTS.DEAL_REJECTED_V1, DOMAIN_EVENTS.KYC_STATUS_UPDATED_V1,
        DOMAIN_EVENTS.RETURN_APPROVED_V1, DOMAIN_EVENTS.RETURN_REJECTED_V1, DOMAIN_EVENTS.REFUND_FAILED_V1,
        DOMAIN_EVENTS.WARRANTY_REGISTERED_V1, DOMAIN_EVENTS.WARRANTY_CLAIMED_V1, DOMAIN_EVENTS.WARRANTY_CLAIM_STATUS_UPDATED_V1].includes(eventName)) return true;
      if ([DOMAIN_EVENTS.ORDER_PAID_V1, DOMAIN_EVENTS.ORDER_CANCELLED_V1, DOMAIN_EVENTS.ORDER_PAYMENT_FAILED_V1].includes(eventName)) {
        return true;
      }
      return false;
    }

    return true;
  }

  shouldQueueAdminEmail(eventName, payload = {}) {
    return false;
  }

  extractSellerRecipientEmail(payload = {}, sellerId = "") {
    const targetSellerId = String(sellerId || "");
    const addFromObject = (entry = {}) => {
      if (!entry || typeof entry !== "object") return null;
      const entrySellerId = String(entry.sellerId || entry.seller_id || entry.ownerSellerId || entry.userId || entry.id || "");
      if (targetSellerId && entrySellerId && entrySellerId !== targetSellerId) return null;
      return entry.sellerEmail || entry.seller_email || entry.email || entry.supportEmail || null;
    };

    const direct = !targetSellerId || String(payload.sellerId || payload.seller_id || "") === targetSellerId
      ? payload.sellerEmail || payload.seller_email || null : null;
    if (direct) return direct;

    for (const list of [payload.items, payload.sellers, payload.shipments]) {
      for (const entry of Array.isArray(list) ? list : []) {
        const email = addFromObject(entry);
        if (email) return email;
      }
    }

    return null;
  }

  async findAdminRecipients() {
    return UserModel.find({
      role: { $in: [ROLES.ADMIN, ROLES.SUB_ADMIN, ROLES.SUPER_ADMIN, "admin", "sub-admin", "super-admin"] },
      accountStatus: { $ne: "deleted" },
    }).select("_id email role profile").lean();
  }

  async findBroadcastRecipients(audience = "all", userIds = []) {
    const filter = { accountStatus: { $ne: "deleted" } };
    if (audience === "specific_users") {
      const ids = (Array.isArray(userIds) ? userIds : [])
        .map((id) => String(id || "").trim())
        .filter(Boolean);
      if (!ids.length) return [];
      filter._id = { $in: ids.filter((id) => UserModel.db.base.Types.ObjectId.isValid(id)) };
      if (!filter._id.$in.length) return [];
    } else if (audience === "buyers") {
      filter.role = ROLES.BUYER;
    } else if (audience === "sellers") {
      filter.role = { $in: Array.from(SELLER_ROLES) };
    } else if (audience === "admins") {
      filter.role = { $in: [ROLES.ADMIN, ROLES.SUB_ADMIN, ROLES.SUPER_ADMIN, "admin", "sub-admin", "super-admin"] };
    }

    return UserModel.find(filter).select("_id email role profile sellerProfile").limit(5000).lean();
  }

  isBroadcastPayload(payload = {}) {
    return Boolean(payload.title && payload.body && payload.audience);
  }

  async createBroadcastNotifications(payload = {}) {
    const { campaignService } = require("./notification-campaign.service");
    return campaignService.create(payload);
  }

  extractSellerRecipientIds(payload = {}) {
    const sellerIds = new Set();
    const add = (value) => {
      if (value === undefined || value === null || value === "" || value === "platform") return;
      sellerIds.add(String(value));
    };
    const parseObject = (value) => {
      if (!value) return {};
      if (typeof value === "object") return value;
      if (typeof value === "string") {
        try {
          return JSON.parse(value);
        } catch {
          return {};
        }
      }
      return {};
    };
    const addFromObject = (entry = {}) => {
      if (!entry || typeof entry !== "object") return;
      add(entry.sellerId || entry.seller_id || entry.ownerSellerId || entry.userId || entry.id);
      const sellerSnapshot = parseObject(entry.sellerSnapshot || entry.seller_snapshot);
      const productSnapshot = parseObject(entry.productSnapshot || entry.product_snapshot);
      add(sellerSnapshot.sellerId || sellerSnapshot.seller_id);
      add(productSnapshot.sellerId || productSnapshot.seller_id);
    };

    add(payload.sellerId || payload.seller_id || payload.ownerSellerId);
    (Array.isArray(payload.sellerIds) ? payload.sellerIds : []).forEach(add);
    (Array.isArray(payload.seller_ids) ? payload.seller_ids : []).forEach(add);
    (Array.isArray(payload.items) ? payload.items : []).forEach(addFromObject);
    (Array.isArray(payload.sellers) ? payload.sellers : []).forEach(addFromObject);
    (Array.isArray(payload.shipments) ? payload.shipments : []).forEach(addFromObject);
    add(payload.deal?.sellerId || payload.deal?.seller_id);
    add(payload.metadata?.sellerId || payload.metadata?.seller_id);

    return Array.from(sellerIds);
  }

  buildSellerCommerceMessage(eventName, payload = {}, buyerTemplateBuilder) {
    const reference = payload.orderNumber || payload.orderId || payload.dealNumber || payload.dealId || payload.returnNumber || payload.returnId || "";
    const status = String(payload.status || "").replace(/_/g, " ");
    const messages = {
      [DOMAIN_EVENTS.ORDER_CREATED_V1]: `New order ${reference} has been placed.`,
      [DOMAIN_EVENTS.ORDER_PAID_V1]: `Payment received for order ${reference}.`,
      [DOMAIN_EVENTS.ORDER_PAYMENT_FAILED_V1]: `Payment failed for order ${reference}.`,
      [DOMAIN_EVENTS.ORDER_CANCELLED_V1]: `Order ${reference} was cancelled.`,
      [DOMAIN_EVENTS.ORDER_STATUS_UPDATED_V1]: `Order ${reference} is now ${status}.`,
      [DOMAIN_EVENTS.RETURN_REQUESTED_V1]: `Return requested for order ${payload.orderNumber || reference}.`,
      [DOMAIN_EVENTS.RETURN_STATUS_UPDATED_V1]: `Return ${reference} is now ${status}.`,
      [DOMAIN_EVENTS.RETURN_APPROVED_V1]: `Return ${reference} has been approved.`,
      [DOMAIN_EVENTS.RETURN_REJECTED_V1]: `Return ${reference} has been rejected.`,
      [DOMAIN_EVENTS.RETURN_RECEIVED_V1]: `Return ${reference} has been received.`,
      [DOMAIN_EVENTS.RETURN_REFUNDED_V1]: `Refund processed for return ${reference}.`,
      [DOMAIN_EVENTS.SHIPMENT_CREATED_V1]: `Shipment created for order ${payload.orderNumber || reference}.`,
      [DOMAIN_EVENTS.SHIPMENT_TRACKING_UPDATED_V1]: `Shipment ${payload.shipmentId || reference} is ${status}.`,
      [DOMAIN_EVENTS.SHIPMENT_DELIVERED_V1]: `Order ${payload.orderNumber || reference} has been delivered.`,
      [DOMAIN_EVENTS.SHIPMENT_FAILED_V1]: `Shipment failed for order ${payload.orderNumber || reference}.`,
      [DOMAIN_EVENTS.SHIPMENT_RTO_V1]: `Shipment for order ${payload.orderNumber || reference} is returning to origin.`,
    };
    return messages[eventName] || buyerTemplateBuilder(payload);
  }

  async createNotification(payload) {
    if (this.isBroadcastPayload(payload)) {
      return this.createBroadcastNotifications(payload);
    }

    if (!shouldNotify(payload.payload?.eventName, payload.payload || {})) return { skipped: true };
    payload = { ...payload, payload: normalizeNotificationPayload(payload.payload?.eventName || "", payload.payload || {}) };
    if (payload.channel === "push" && !env.firebase.configured) throw new (require("../../../shared/errors/app-error").AppError)("Mobile push is not configured", 503);
    const content = resolveNotificationContent(payload.payload?.eventName, payload.payload || {}, payload.payload?.recipientType);
    if (content) payload = { ...payload, subject: content.subject, template: content.message, payload: { ...payload.payload, templateKey: content.templateKey, useCaseId: content.useCaseId } };
    const preference = await NotificationPreferenceModel.findOne({ userId: payload.userId }).lean();
    const decision = deliveryDecision(preference, { channel: payload.channel, eventName: payload.payload?.eventName, payload: payload.payload });
    if (!decision.allowed) return { skipped: true, reason: decision.reason };
    const identity = notificationIdentity(payload.payload?.eventName, payload.payload || {});
    if (identity) payload = { ...payload, idempotencyKey: `${identity}:${payload.userId}:${payload.channel}` };
    if (payload.channel === "in_app") payload = { ...payload, status: "saved" };
    const notification = await this.notificationRepository.create(payload);

    if (["in_app", "push"].includes(notification.channel) && env.firebase.configured) {
      const pushDecision = deliveryDecision(preference, { channel: "push", eventName: payload.payload?.eventName, payload: payload.payload });
      if (pushDecision.allowed) await notificationQueue.add("mobile-push", {
        notificationId: String(notification._id || notification.id), userId: notification.userId,
        subject: notification.subject, payload: { eventName: payload.payload?.eventName, useCaseId: payload.payload?.useCaseId, notificationCaseId: payload.payload?.notificationCaseId, messageClass: payload.payload?.messageClass },
      }, { jobId: `push-${notification._id || notification.id}`, delay: pushDecision.delay });
    }

    if (notification.channel === "email" && payload.email) {
      const template = renderEmailTemplate({
        templateKey: payload.payload?.templateKey,
        eventName: payload.payload?.eventName,
        recipientType: payload.payload?.recipientType || "customer",
        subject: notification.subject || "Notification",
        message: notification.template,
        payload: payload.payload || {},
      });
      await this.queueDirectEmail({
        to: payload.email,
        subject: template.subject,
        text: template.text,
        html: template.html,
        idempotencyKey: payload.idempotencyKey || notification.id,
      });
    }

    await eventPublisher.publish(
      makeEvent(
        DOMAIN_EVENTS.NOTIFICATION_CREATED_V1,
        {
          userId: notification.userId,
          notificationId: String(notification._id || notification.id),
          channel: notification.channel,
          subject: notification.subject,
        },
        {
          source: "notification-module",
          aggregateId: notification.id,
        },
      ),
    );

    return notification;
  }

  async listMyNotifications(actor, query = {}) {
    const userIds = [actor.userId];
    if (SELLER_ROLES.has(actor.role) && actor.ownerSellerId) {
      userIds.push(actor.ownerSellerId);
    }
    const rawFeedRequested = ["1", "true", "yes"].includes(String(query.raw || "").toLowerCase());
    const compactOrderGroups = actor.role === ROLES.BUYER && !rawFeedRequested;

    const result = await this.notificationRepository.listByUser([...new Set(userIds.filter(Boolean))], {
      channel: query.type || query.channel || null,
      page: query.page,
      limit: query.limit,
      fromDate: query.fromDate,
      toDate: query.toDate,
      search: query.search || query.q || query.keyWord,
      compactOrderGroups,
    });
    return { ...result, items: result.items.map(item => {
      const readAt = item.readBy?.find(entry => entry.userId === actor.userId)?.readAt || null;
      const { readBy, ...safe } = item;
      return { ...safe, readAt, read: Boolean(readAt), isRead: Boolean(readAt) };
    }) };
  }

  async markRead(actor, notificationId) {
    const userIds = [actor.userId];
    if (SELLER_ROLES.has(actor.role) && actor.ownerSellerId) userIds.push(actor.ownerSellerId);
    const result = await this.notificationRepository.markRead(notificationId, userIds, actor.userId);
    if (!result) throw new (require("../../../shared/errors/app-error").AppError)("Notification not found", 404);
    return { id: String(result._id), read: true };
  }

  async getPreferences(userId) {
    return NotificationPreferenceModel.findOneAndUpdate(
      { userId },
      { $setOnInsert: { userId } },
      { upsert: true, new: true },
    );
  }

  async updatePreferences(userId, payload) {
    if (typeof payload.marketingConsent === "boolean") payload = { ...payload, marketingConsent: { granted: payload.marketingConsent, updatedAt: new Date() } };
    return NotificationPreferenceModel.findOneAndUpdate(
      { userId },
      { $set: payload, $setOnInsert: { userId } },
      { upsert: true, new: true },
    );
  }
}

module.exports = { NotificationService, notificationQueue };
