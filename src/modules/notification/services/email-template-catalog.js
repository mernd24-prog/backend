const { DOMAIN_EVENTS } = require("../../../contracts/events/domain-events");
const { buildUseCaseEmailDefinitions } = require("./use-case-message-catalog");
const { specs, detailGroup } = require("./notification-content");

const titleCase = (value = "") =>
  String(value || "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (match) => match.toUpperCase());

const brandName = process.env.EMAIL_BRAND_NAME ||
  process.env.BRAND_NAME ||
  titleCase(process.env.APP_NAME) ||
  "Sam Global Ecommerce";
const headerBrandName = process.env.EMAIL_HEADER_BRAND_NAME ||
  brandName.replace(/\s+E-?Commerce$/i, "") ||
  "Sam Global";
const customerAppBaseUrl = String(process.env.CUSTOMER_APP_BASE_URL || "").replace(/\/+$/, "");
const logoUrl = process.env.EMAIL_LOGO_URL ||
  process.env.BRAND_LOGO_URL ||
  process.env.INVOICE_LOGO_URL ||
  (customerAppBaseUrl ? `${customerAppBaseUrl}/favicon.png` : "");
const supportEmail = process.env.SUPPORT_EMAIL || "samglobalsupport@gmail.com";
const currentYear = new Date().getFullYear();

const EMAIL_ICONS = {
  account: "",
  alert: "",
  auth: "",
  cart: "",
  delivery: "",
  document: "",
  inventory: "",
  money: "",
  order: "",
  product: "",
  return: "",
  seller: "",
  support: "",
  success: "",
};

const { renderTrustStrip, renderBrandLink } = require("./email-layout");

const renderOtpCodeBlock = (otp, validityMinutes) => {
  if (!otp) return "";
  const code = String(otp || "").replace(/\s+/g, "");
  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:22px 0 16px;background:#f5f8ff;border:1px dashed #b8c8ff;border-radius:12px;">
      <tr>
        <td class="sg-code-cell" align="center" style="padding:24px 16px 26px;">
          <span class="sg-code" style="font-size:42px;line-height:1.15;letter-spacing:12px;font-weight:800;color:#0a1450;font-family:Arial,Helvetica,sans-serif;white-space:nowrap;">${escapeHtml(code)}</span>
        </td>
      </tr>
    </table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 12px;background:#fff8eb;border:1px solid #ffe2a8;border-radius:10px;">
      <tr>
          <td style="padding:12px 14px;font-size:11px;line-height:1.5;color:#0a1450;"><strong>${Number.isFinite(Number(validityMinutes)) && Number(validityMinutes) > 0 ? `This code expires in ${escapeHtml(validityMinutes)} minutes.` : "Use this code before it expires."}</strong><br>Please do not share it with anyone.</td>
      </tr>
    </table>`;
};

const escapeHtml = (value = "") =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const humanize = (value = "") =>
  String(value || "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (match) => match.toUpperCase());

// Support messages may contain markup from older clients or previously stored
// queries. Show that content as readable text while continuing to escape it in
// the email template.
const plainText = (value = "") =>
  String(value ?? "")
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\s*\/\s*(p|div|li|h[1-6])\s*>/gi, "\n")
    .replace(/<\s*li\b[^>]*>/gi, "• ")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const formatMoney = (value, currency = "INR") => {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return "";
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency,
    maximumFractionDigits: 2,
  }).format(amount);
};

const firstValue = (...values) =>
  values.find((value) => value !== undefined && value !== null && value !== "");

const isPublicReference = (value = "") => {
  const text = String(value || "").trim();
  if (!text) return false;
  if (/^[0-9a-f]{24}$/i.test(text)) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(text)) return false;
  return true;
};

const containsPrivateReference = (value = "") =>
  /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i.test(String(value || "")) ||
  /(^|[^0-9a-f])[0-9a-f]{24}([^0-9a-f]|$)/i.test(String(value || ""));

const publicValue = (...values) => {
  const value = firstValue(...values);
  return isPublicReference(value) ? value : "";
};
const commerceDateTime = (value) => {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime())
    ? new Intl.DateTimeFormat("en-IN", {
        timeZone: "Asia/Kolkata",
        dateStyle: "medium",
        timeStyle: "short",
      }).format(date)
    : "";
};

const compactRows = (rows = []) =>
  rows.filter((row) => row?.value !== undefined && row?.value !== null && row?.value !== "");

const row = (label, value) =>
  value !== undefined && value !== null && value !== "" ? { label, value } : null;

const publicOrderReference = (payload = {}) =>
  publicValue(payload.orderNumber, payload.order_number, payload.publicOrderNumber, payload.displayOrderNumber);

const publicReturnReference = (payload = {}) =>
  publicValue(payload.returnNumber, payload.return_number, payload.publicReturnNumber);

const publicPayoutReference = (payload = {}) =>
  publicValue(payload.payoutNumber, payload.payout_number, payload.referenceId, payload.reference_id, payload.utr);

const moneyOf = (payload = {}, ...keys) => {
  const key = keys.find((candidate) => payload[candidate] !== undefined && payload[candidate] !== null && payload[candidate] !== "");
  return key ? formatMoney(payload[key], payload.currency || "INR") : "";
};

const businessNameOf = (payload = {}) =>
  firstValue(
    payload.businessName,
    payload.legalBusinessName,
    payload.storeDisplayName,
    payload.sellerName,
    payload.legalName,
    payload.sellerProfile?.displayName,
    payload.sellerProfile?.businessName,
  );

const customerNameOf = (payload = {}) => {
  const shippingAddress = payload.shippingAddress || payload.shipping_address || {};
  return firstValue(payload.customerName, payload.buyerName, payload.name, shippingAddress.fullName);
};

const partnerNameOf = (payload = {}) =>
  firstValue(payload.partnerName, payload.referrerName, payload.influencerName, payload.profile?.firstName);

const recipientNameOf = (payload = {}) =>
  firstValue(payload.firstName, payload.name, payload.customerName, payload.buyerName, payload.sellerName);

const orderRows = (payload = {}) => compactRows([
  row("Order", publicOrderReference(payload)),
  row("Status", humanize(firstValue(payload.status, payload.orderStatus))),
  row("Payment status", humanize(firstValue(payload.paymentStatus, payload.payment_status))),
  row("Payment method", humanize(firstValue(payload.paymentProvider, payload.payment_provider))),
  row("Total", moneyOf(payload, "payableAmount", "payable_amount", "totalAmount", "total_amount", "amount")),
  row("Tracking number", publicValue(payload.trackingNumber, payload.tracking_number)),
  row("Carrier", firstValue(payload.carrierName, payload.carrier_name)),
  row("Reason", firstValue(payload.reason, payload.cancellationReason, payload.rejectionReason)),
]);

const returnRows = (payload = {}) => compactRows([
  row("Return", publicReturnReference(payload)),
  row("Order", publicOrderReference(payload)),
  row("Status", humanize(firstValue(payload.status, payload.returnStatus))),
  row("Refund amount", moneyOf(payload, "refundAmount", "refund_amount", "amount")),
  row("Refund method", humanize(firstValue(payload.refundMethod, payload.refund_method, payload.method))),
  row("Reason", firstValue(payload.reason, payload.rejectionReason, payload.failureReason)),
]);

const sellerRows = (payload = {}) => compactRows([
  row("Business", businessNameOf(payload)),
  row("Seller", firstValue(payload.sellerName, payload.legalName)),
  row("Email", firstValue(payload.email, payload.sellerEmail, payload.seller_email)),
  row("Phone", firstValue(payload.phone, payload.sellerPhone, payload.seller_phone)),
  row("Status", humanize(firstValue(payload.status, payload.verificationStatus, payload.approvalStatus))),
  row("KYC status", humanize(payload.kycStatus)),
  row("Bank status", humanize(payload.bankVerificationStatus)),
  row("Go-live status", humanize(payload.goLiveStatus)),
  row("Reason", firstValue(payload.rejectionReason, payload.reason)),
]);

const sellerOnboardingRows = (payload = {}) => {
  const address = payload.businessAddress || {};
  const submittedAt = payload.submittedAt ? new Date(payload.submittedAt) : null;
  return compactRows([
    row("Seller name", firstValue(payload.sellerName, payload.legalName)),
    row("Legal business name", firstValue(payload.legalBusinessName, "Not provided")),
    row("Store name", payload.storeDisplayName !== payload.legalBusinessName ? payload.storeDisplayName : ""),
    row("Business type", humanize(payload.businessType)),
    row("Email", firstValue(payload.sellerEmail, payload.email)),
    row("Mobile", firstValue(payload.sellerPhone, payload.phone)),
    row("GSTIN", payload.gstin),
    row("PAN", payload.pan),
    row("Business address", [address.line1, address.line2, address.city, address.state, address.postalCode, address.country].filter(Boolean).join(", ")),
    row("Review status", "Pending approval"),
    row("KYC status", humanize(firstValue(payload.kycStatus, payload.verificationStatus))),
    row("Bank verification status", humanize(payload.bankVerificationStatus)),
    row("Submitted at (IST)", submittedAt && !Number.isNaN(submittedAt.getTime())
      ? new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }).format(submittedAt)
      : ""),
  ]);
};

const payoutRows = (payload = {}) => compactRows([
  row("Payout", publicPayoutReference(payload)),
  row("Status", humanize(payload.status)),
  row("Amount", moneyOf(payload, "amount", "netAmount", "payoutAmount")),
  row("Reference", publicValue(payload.paymentReference, payload.utr, payload.referenceNumber)),
  row("Processed at", payload.processedAt),
  row("Settlement period", payload.period),
  row("Gross sales", payload.grossSales),
  row("Platform commission", payload.platformCommission),
  row("Tax / TCS / TDS", payload.taxAmount),
  row("Refunds / adjustments", payload.adjustments),
]);

const supportRows = (payload = {}) => compactRows([
  row("Ticket", publicValue(payload.queryId, payload.ticketNumber, payload.ticketNo)),
  row("User type", humanize(payload.userType)),
  row("Name", payload.name || payload.userName),
  row("Email", payload.email || payload.userEmail),
  row("Phone", payload.phone || payload.userPhone),
  row("Organization", payload.organization),
  row("Category", humanize(payload.category)),
  row("Status", humanize(payload.status)),
  row("Subject", payload.subject),
  row("Message", plainText(payload.message)),
  row("Admin message", payload.adminMessage),
]);

const growthRows = (payload = {}) => compactRows([
  row("Program", "Growth Partner"),
  row("Order", publicOrderReference(payload)),
  row("Code", publicValue(payload.referralCode, payload.code)),
  row("Reward", moneyOf(payload, "rewardAmount", "referrerRewardAmount", "amount", "commissionAmount")),
  row("Reward coins", firstValue(payload.rewardCoins, payload.coins)),
  row("Status", humanize(firstValue(payload.status, payload.rewardStatus))),
  row("Reason", firstValue(payload.reason, payload.adjustmentReason)),
]);

const inventoryRows = (payload = {}) => compactRows([
  row("Product", firstValue(payload.productName, payload.productTitle, payload.title)),
  row("SKU", publicValue(payload.sku, payload.variantSku)),
  row("Available stock", payload.available),
  row("Threshold", payload.threshold),
]);

const shipmentRows = (payload = {}) => compactRows([
  row("Order", publicOrderReference(payload)),
  row("Status", humanize(firstValue(payload.status, payload.shipmentStatus))),
  row("Tracking number", publicValue(payload.trackingNumber, payload.tracking_number)),
  row("Carrier", firstValue(payload.carrierName, payload.carrier_name)),
  row("Estimated delivery", commerceDateTime(firstValue(
    payload.expectedDeliveryAt,
    payload.expected_delivery_at,
    payload.estimatedDelivery,
    payload.estimated_delivery,
  ))),
]);

const authRows = (payload = {}) => compactRows([
  row("Action", humanize(payload.action || payload.purpose)),
  row("Account", payload.email),
]);

const EMAIL_TEMPLATE_DEFINITIONS = {
  notification_generic: {
    subject: "Account update", title: "Account update", intro: () => "An update is available in your account.", rows: () => [], ctaText: "View details",
  },
  // Explicit template keys only: the event-to-template map below is unchanged.
  ...buildUseCaseEmailDefinitions((payload, entry) => compactRows(specs[detailGroup(entry)].map(([label, field, format]) => {
    const raw = payload[field];
    if (raw === undefined || raw === null || raw === "") return null;
    const value = format === "reference" ? publicValue(raw)
      : format === "money" ? formatMoney(raw, payload.currency || "INR")
        : format === "coins" ? (Number.isFinite(Number(raw)) ? `${Number(raw)} Coins` : "")
          : /status|purpose|category/i.test(field) ? humanize(raw) : String(raw);
    return row(label, value);
  }))),
  auth_otp: {
    subject: "Your Sam Global verification code",
    title: "Verify Your Account",
    intro: ({ otp, purpose }) => `Use ${otp} to complete ${humanize(purpose) || "verification"}. This code will expire soon.`,
    rows: authRows,
    ctaText: "",
    icon: EMAIL_ICONS.auth,
  },
  auth_password_changed: {
    subject: "Your password was changed",
    title: "Your password was changed",
    intro: () => "Your password was changed. If this was not you, contact support immediately and secure your account.",
    rows: (payload) => compactRows([
      row("Action", humanize(payload.action || "password_changed")),
      row("Account", payload.accountType || "Account owner"),
      row("Email", payload.email),
    ]),
    icon: EMAIL_ICONS.auth,
  },
  account_welcome: {
    subject: "Welcome to Sam Global",
    title: "Welcome to Sam Global",
    intro: () => "Your account is ready. You can now continue shopping or managing your Sam Global account.",
    rows: (payload) => compactRows([row("Account status", "Account Created"), row("Account", payload.email)]),
    ctaText: "Start shopping",
    icon: EMAIL_ICONS.account,
  },
  seller_account_created_admin: {
    subject: "New Seller Account Created",
    title: "New Seller Account Created",
    intro: ({ sellerName, email }) => `${sellerName || email || "A seller"} created a seller account and is waiting for onboarding review.`,
    rows: sellerRows,
    ctaText: "Review seller",
  },
  seller_onboarding_submitted_admin: {
    subject: "Seller Onboarding Awaiting Approval",
    title: "Seller Onboarding Awaiting Approval",
    intro: ({ legalBusinessName, storeDisplayName, legalName, sellerName }) =>
      `${legalBusinessName || storeDisplayName || legalName || sellerName || "A seller"} completed seller onboarding and is ready for admin review.`,
    rows: sellerOnboardingRows,
    ctaText: "Review onboarding",
  },
  seller_onboarding_approved: {
    subject: "Seller Onboarding Approved",
    title: "Seller Onboarding Approved",
    intro: () => "Your seller onboarding has been approved. You can continue selling on Sam Global.",
    rows: sellerRows,
    ctaText: "View status",
  },
  seller_onboarding_rejected: {
    subject: "Seller Onboarding Rejected",
    title: "Seller Onboarding Rejected",
    intro: ({ rejectionReason, reason }) => `Your seller onboarding was not approved. ${rejectionReason || reason || "Please review the requested changes and resubmit."}`,
    rows: sellerRows,
    ctaText: "View status",
  },
  order_created_customer: {
    subject: "Order Placed",
    title: "Order Placed",
    intro: ({ orderNumber }) => `Your order ${publicValue(orderNumber) || ""} has been placed. Complete payment to confirm your order.`,
    rows: orderRows,
    ctaText: "View order",
  },
  order_paid_customer: {
    subject: "Order Confirmed",
    title: "Order Confirmed",
    intro: ({ orderNumber }) => `Your order ${publicValue(orderNumber) || ""} has been confirmed and is being prepared.`,
    rows: orderRows,
    ctaText: "View order",
  },
  order_received_seller: {
    subject: "New Order Received",
    title: "New Order Received",
    intro: ({ paymentProvider }) => `${String(paymentProvider || "").toLowerCase() === "cash_on_delivery" ? "A COD order" : "A confirmed order"} is ready for processing.`,
    rows: orderRows,
    ctaText: "View order",
  },
  order_status_updated_customer: {
    subject: "Order Status Updated",
    title: "Order Status Updated",
    intro: ({ status }) => `Your order is now ${humanize(status) || "updated"}.`,
    rows: orderRows,
    ctaText: "View order",
  },
  payment_failed_customer: {
    subject: "Payment Failed",
    title: "Payment Failed",
    intro: () => "Check this order's payment status before retrying. If your account was debited, contact support with the payment reference.",
    rows: orderRows,
    ctaText: "Retry payment",
  },
  order_cancelled: {
    subject: "Order Cancelled",
    title: "Order Cancelled",
    intro: () => "This order has been cancelled. The details are listed below for your reference.",
    rows: orderRows,
    ctaText: "View order",
  },
  return_requested: {
    subject: "Return Request Received",
    title: "Return Request Received",
    intro: () => "We have received the return request and will share the next update soon.",
    rows: returnRows,
    ctaText: "View return",
  },
  return_approved: {
    subject: "Return Approved",
    title: "Return Approved",
    intro: () => "The return request has been approved. Please follow the return instructions in your account.",
    rows: returnRows,
    ctaText: "View return",
  },
  return_rejected: {
    subject: "Return Rejected",
    title: "Return Rejected",
    intro: () => "The return request was not approved. Please check the reason below.",
    rows: returnRows,
    ctaText: "View return",
  },
  return_received: {
    subject: "Return Received",
    title: "Return Received",
    intro: () => "The returned item has been received and is being checked.",
    rows: returnRows,
    ctaText: "View return",
  },
  refund_processed: {
    subject: "Refund Processed",
    title: "Refund Processed",
    intro: () => "Your refund was marked processed. Review its destination and reference; bank posting time depends on the payment provider.",
    rows: returnRows,
    ctaText: "View details",
  },
  refund_failed: {
    subject: "Refund Failed",
    title: "Refund Failed",
    intro: () => "We could not process the refund. Please review the details below or contact support.",
    rows: returnRows,
    ctaText: "View details",
  },
  invoice_generated: {
    subject: "Invoice Generated",
    title: "Invoice Generated",
    intro: () => "Your invoice is ready and available in your account.",
    rows: orderRows,
    ctaText: "View invoice",
  },
  credit_note_generated: {
    subject: "Credit note available",
    title: "Credit note available",
    intro: () => "A credit note was generated for an adjustment. Review the credit note details and its linked order or refund.",
    rows: (payload) => compactRows([
      row("Credit note number", payload.creditNoteNumber),
      row("Order ID", payload.orderNumber || payload.orderId),
      row("Order link", payload.orderLink),
      row("Credit note amount", payload.creditNoteAmount, "money"),
      row("Reason", payload.reason),
      row("Generated date", payload.generatedAt),
    ]),
    ctaText: "View document",
  },
  support_public_query_completed: {
    subject: "Your support query has been completed",
    title: "Support query update",
    intro: () => "Our team has completed your support query. Contact official support if you need further assistance.",
    rows: supportRows,
  },
  support_ticket_created: {
    subject: "Support Ticket Created",
    title: "Support Ticket Created",
    intro: () => "Your support request has been received. Our team will review it and respond soon.",
    rows: supportRows,
    ctaText: "View ticket",
  },
  support_ticket_admin: {
    subject: "New Support Query",
    title: "New Support Query",
    intro: ({ userType }) => `A new ${humanize(userType) || "user"} support query was submitted.`,
    rows: supportRows,
    ctaText: "Open support",
  },
  low_stock_alert: {
    subject: "Low Stock Alert",
    title: "Low Stock Alert",
    intro: () => "A product has reached its low stock threshold.",
    rows: inventoryRows,
    ctaText: "Review inventory",
    icon: EMAIL_ICONS.inventory,
    heroType: "inventory",
    tone: "alert",
    alertText: "A product has reached its low stock threshold.",
  },
  shipment_created: {
    subject: "Shipment Created",
    title: "Shipment Created",
    intro: ({ orderNumber }) => `Shipment has been created${publicValue(orderNumber) ? ` for order ${publicValue(orderNumber)}` : ""}.`,
    rows: shipmentRows,
    ctaText: "View details",
  },
  shipment_updated: {
    subject: "Shipment Updated",
    title: "Shipment Updated",
    intro: ({ status }) => `Your shipment is now ${humanize(status) || "updated"}.`,
    rows: shipmentRows,
    ctaText: "View details",
  },
  shipment_eta_updated: {
    subject: "Expected Delivery Date Updated",
    title: "Expected Delivery Date Updated",
    intro: ({ expectedDeliveryAt }) =>
      `Your shipment is still in its current stage. The expected delivery date is now ${commerceDateTime(expectedDeliveryAt) || "updated"}.`,
    rows: shipmentRows,
    ctaText: "Track order",
  },
  shipment_delivered: {
    subject: "Shipment Delivered",
    title: "Shipment Delivered",
    intro: () => "Your shipment has been delivered.",
    rows: shipmentRows,
    ctaText: "View details",
  },
  shipment_failed: {
    subject: "Shipment Failed",
    title: "Shipment Failed",
    intro: () => "Shipment could not be completed. Please review the details below.",
    rows: shipmentRows,
    ctaText: "View details",
    tone: "alert",
  },
  product_submitted_admin: {
    subject: "Seller Product — Review Required",
    title: "Seller Product — Review Required",
    intro: ({ action, productName }) => `A seller ${action === "updated" ? "updated" : "added"} ${productName || "a product"}. Please review the product details.`,
    rows: (payload) => compactRows([
      row("Seller name", payload.sellerName ? titleCase(String(payload.sellerName).toLocaleLowerCase()) : null),
      row("Store", payload.storeDisplayName),
      row("Business name", payload.legalBusinessName),
      row("Seller email", payload.sellerEmail),
      row("Seller phone", payload.sellerPhone),
      row("Product", payload.productName),
      row("Action", humanize(payload.action)),
      row("Status", humanize(payload.status)),
      row("Approval status", humanize(payload.approvalStatus)),
    ]),
    ctaText: "Review product",
  },
  product_approved: {
    subject: "Product Approved",
    title: "Product Approved",
    intro: () => "Your product has been approved.",
    rows: inventoryRows,
    ctaText: "View product",
  },
  product_rejected: {
    subject: "Product Needs Changes",
    title: "Product Needs Changes",
    intro: ({ reason }) => `Your product was not approved. ${reason || "Please review the requested changes."}`,
    rows: inventoryRows,
    ctaText: "View product",
  },
  seller_payout_update: {
    subject: "Payout Update",
    title: "Payout Update",
    intro: ({ status }) => `Your payout is now ${humanize(status) || "updated"}.`,
    rows: payoutRows,
    ctaText: "View payout",
  },
  growth_partner_welcome: {
    subject: "Welcome to Sam Global Growth Partner Program",
    title: "Welcome to Growth Partner",
    intro: () => "Your Growth Partner account is ready. You can now share your link and track your rewards.",
    rows: growthRows,
    ctaText: "Open dashboard",
  },
  growth_partner_joined: {
    subject: "New Growth Partner Activity",
    title: "New Customer Joined",
    intro: () => "A new customer joined through your Growth Partner link.",
    rows: growthRows,
    ctaText: "View rewards",
  },
  growth_reward_credited: {
    subject: "Growth Reward Credited",
    title: "Growth Reward Credited",
    intro: () => "A Growth Partner reward has been credited to your account.",
    rows: growthRows,
    ctaText: "View rewards",
  },
  usecase_reward_credited: {
    subject: "Reward credited",
    title: "Reward credited",
    intro: () => "A reward was credited to your account. Review the reward record and its available or locked state.",
    rows: growthRows,
    ctaText: "View rewards",
  },
  growth_order_reward_pending: {
    subject: "Growth Partner Order Reward Pending",
    title: "Growth Partner Order Reward Pending",
    intro: ({ orderNumber }) =>
      `An order${publicValue(orderNumber) ? ` ${publicValue(orderNumber)}` : ""} was placed using your Growth Partner code. Your reward remains pending until the configured release conditions are met.`,
    rows: growthRows,
    ctaText: "View rewards",
  },
  usecase_referral_reward_pending: {
    subject: "Referral reward pending",
    title: "Referral reward pending",
    intro: ({ orderNumber }) =>
      `A referral order${publicValue(orderNumber) ? ` ${publicValue(orderNumber)}` : ""} was recorded. Your reward remains pending until the configured release conditions are met.`,
    rows: growthRows,
    ctaText: "View rewards",
  },
  growth_reward_adjusted: {
    subject: "Growth Reward Adjusted",
    title: "Growth Reward Adjusted",
    intro: () => "A Growth Partner reward was adjusted because the related order status changed.",
    rows: growthRows,
    ctaText: "View rewards",
  },
  growth_partner_payout_update: {
    subject: "Growth Partner Payout Update",
    title: "Growth Partner Payout Update",
    intro: ({ status }) => `Your Growth Partner payout is now ${humanize(status) || "updated"}.`,
    rows: payoutRows,
    ctaText: "View payout",
  },
};

const eventTemplateMap = {
  [DOMAIN_EVENTS.AUTH_USER_REGISTERED_V1]: ({ recipientType, payload }) =>
    recipientType === "admin" ? "seller_account_created_admin" : "account_welcome",
  [DOMAIN_EVENTS.SELLER_KYC_SUBMITTED_V1]: () => "seller_onboarding_submitted_admin",
  [DOMAIN_EVENTS.SELLER_ORGANIZATION_CREATED_V1]: () => "seller_onboarding_submitted_admin",
  [DOMAIN_EVENTS.KYC_STATUS_UPDATED_V1]: ({ payload }) =>
    String(firstValue(payload.status, payload.verificationStatus, payload.approvalStatus) || "") === "rejected"
      ? "seller_onboarding_rejected"
      : "seller_onboarding_approved",
  [DOMAIN_EVENTS.SELLER_ORGANIZATION_STATUS_UPDATED_V1]: ({ payload }) =>
    String(firstValue(payload.status, payload.verificationStatus, payload.approvalStatus) || "") === "rejected"
      ? "seller_onboarding_rejected"
      : "seller_onboarding_approved",
  [DOMAIN_EVENTS.ORDER_CREATED_V1]: ({ recipientType }) =>
    recipientType === "seller" ? "order_received_seller" : "order_created_customer",
  [DOMAIN_EVENTS.ORDER_PAID_V1]: ({ recipientType }) =>
    recipientType === "seller" ? "order_received_seller" : "order_paid_customer",
  [DOMAIN_EVENTS.ORDER_STATUS_UPDATED_V1]: () => "order_status_updated_customer",
  [DOMAIN_EVENTS.ORDER_PAYMENT_FAILED_V1]: () => "payment_failed_customer",
  [DOMAIN_EVENTS.ORDER_CANCELLED_V1]: () => "order_cancelled",
  [DOMAIN_EVENTS.RETURN_REQUESTED_V1]: () => "return_requested",
  [DOMAIN_EVENTS.RETURN_APPROVED_V1]: () => "return_approved",
  [DOMAIN_EVENTS.RETURN_REJECTED_V1]: () => "return_rejected",
  [DOMAIN_EVENTS.RETURN_RECEIVED_V1]: () => "return_received",
  [DOMAIN_EVENTS.RETURN_REFUNDED_V1]: () => "refund_processed",
  [DOMAIN_EVENTS.REFUND_PROCESSED_V1]: () => "refund_processed",
  [DOMAIN_EVENTS.REFUND_FAILED_V1]: () => "refund_failed",
  [DOMAIN_EVENTS.PAYMENT_REFUNDED_V1]: () => "refund_processed",
  [DOMAIN_EVENTS.INVOICE_GENERATED_V1]: () => "invoice_generated",
  [DOMAIN_EVENTS.CREDIT_NOTE_GENERATED_V1]: () => "credit_note_generated",
  [DOMAIN_EVENTS.SELLER_PAYOUT_STATUS_UPDATED_V1]: () => "seller_payout_update",
  [DOMAIN_EVENTS.INVENTORY_LOW_STOCK_V1]: () => "low_stock_alert",
  [DOMAIN_EVENTS.SHIPMENT_CREATED_V1]: () => "shipment_created",
  [DOMAIN_EVENTS.SHIPMENT_TRACKING_UPDATED_V1]: () => "shipment_updated",
  [DOMAIN_EVENTS.SHIPMENT_ETA_UPDATED_V1]: () => "shipment_eta_updated",
  [DOMAIN_EVENTS.SHIPMENT_DELIVERED_V1]: () => "shipment_delivered",
  [DOMAIN_EVENTS.SHIPMENT_FAILED_V1]: () => "shipment_failed",
  [DOMAIN_EVENTS.SHIPMENT_RTO_V1]: () => "shipment_failed",
  [DOMAIN_EVENTS.REFERRAL_REWARDED_V1]: () => "growth_reward_credited",
};

function resolveTemplateKey({ templateKey, eventName, recipientType = "customer", payload = {} } = {}) {
  if (templateKey && EMAIL_TEMPLATE_DEFINITIONS[templateKey]) return templateKey;
  const resolver = eventTemplateMap[eventName || payload.eventName];
  if (resolver) return resolver({ recipientType, payload });
  return null;
}

function renderEmailTemplate({
  templateKey,
  eventName,
  recipientType = "customer",
  subject,
  message,
  payload = {},
  ctaUrl = "",
} = {}) {
  const resolvedKey = resolveTemplateKey({ templateKey, eventName, recipientType, payload });
  const isPasswordChanged = resolvedKey === "auth_password_changed";
  const definition = EMAIL_TEMPLATE_DEFINITIONS[resolvedKey] || { ...EMAIL_TEMPLATE_DEFINITIONS.notification_generic, title: subject || "Account update", intro: () => message || "An update is available in your account." };
  const customerCreated = ["order_created_customer", "usecase_order_placed"].includes(resolvedKey) &&
    ["customer", "buyer"].includes(recipientType);
  const confirmedCreated = customerCreated && (String(payload.status || payload.orderStatus || "").toLowerCase() === "confirmed" ||
    ["captured", "paid", "completed"].includes(String(payload.paymentStatus || payload.payment_status || "").toLowerCase()));
  let title = customerCreated ? (confirmedCreated ? "Order Confirmed" : "Order Placed") : subject || definition.subject;
  let heading = customerCreated ? title : resolvedKey?.startsWith("usecase_") ? title : definition.title || title;
  let intro = customerCreated
    ? confirmedCreated
      ? `Your order ${publicValue(payload.orderNumber) || ""} has been confirmed. We will notify you when your order is shipped.`
      : "Your order has been placed. Complete payment to confirm your order."
    : typeof definition.intro === "function"
    ? definition.intro(payload)
    : definition.intro || message || "";
  if (resolvedKey === "usecase_online_payment_successful" && ["customer", "buyer"].includes(String(recipientType || "").toLowerCase())) {
    title = "Order Confirmed";
    heading = title;
    intro = `Your order ${publicValue(payload.orderNumber) || ""} has been confirmed and is being prepared.`;
  }
  if (resolvedKey === "usecase_delivered") {
    title = "Order Delivered";
    heading = title;
    const orderRef = publicValue(payload.orderNumber, payload.orderId) || "your order";
    const tracking = publicValue(payload.trackingNumber, payload.tracking_number);
    intro = `Order ${orderRef} has been delivered. Review the delivered items${tracking ? ` and tracking number ${tracking}` : ""}. Contact support if there is a problem.`;
  }
  const isAlert = definition.tone === "alert";
  const alertText = definition.alertText || intro;
  const rows = resolvedKey === "usecase_delivered"
    ? shipmentRows(payload)
    : typeof definition.rows === "function" ? definition.rows(payload) : [];
  const preheader = [heading, rows[0]?.value].filter(Boolean).join(" - ");
  const resolvedCtaUrl = ctaUrl || (resolvedKey === "account_welcome" ? customerAppBaseUrl : "");
  const safeCtaUrl = containsPrivateReference(resolvedCtaUrl) || !/^https?:\/\//i.test(resolvedCtaUrl) ? "" : resolvedCtaUrl;
  const isOtpTemplate = (resolvedKey === "auth_otp" || definition.isOtp) && payload.otp;
  const bodyIntro = isOtpTemplate
    ? `Use the verification code below to complete ${humanize(payload.purpose || "verification").toLowerCase()}. If you did not request this, do not share or use the code.`
    : customerCreated ? intro : message || intro;
  const bodyIntroHtml = resolvedKey === "product_submitted_admin"
    ? `A seller ${escapeHtml(payload.action === "updated" ? "updated" : "added")} <span style="color:#9a6500;">${escapeHtml(payload.productName || "a product")}</span>. Please review the product details.`
    : escapeHtml(bodyIntro);
  const recipientName = recipientNameOf(payload) || "User";
  // Keep authentication greetings consistent with the OTP template. Usernames
  // are often stored in lowercase (for example, shivanikadu2004), but the
  // greeting should read naturally as Shivanikadu2004.
  const displayName = /^(auth_|account_welcome)/.test(resolvedKey || "")
    ? recipientName.toLocaleLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (_, separator, letter) => separator + letter.toLocaleUpperCase())
    : recipientName;
  const greeting = /^auth_|account_welcome/.test(resolvedKey || "")
    ? `Hello ${displayName},`
    : "";
  const button = safeCtaUrl && definition.ctaText
    ? `<p style="margin:28px 0 0;"><a href="${escapeHtml(safeCtaUrl)}" style="display:inline-block;background:#d9a327;color:#0a1450;text-decoration:none;border-radius:999px;padding:13px 26px;font-weight:800;font-size:12px;">${escapeHtml(definition.ctaText)}</a></p>`
    : "";
  const detailRows = compactRows(rows)
    .map((item, index, items) => {
      const rowBorder = index < items.length - 1 ? "1px solid #eef0f4" : "0";
      const isStatus = /status/i.test(item.label);
      const isLowStockCount = /available stock/i.test(item.label) && Number(item.value) <= Number(payload.threshold || 0);
      const isLongValue = resolvedKey !== "account_welcome" && !isPasswordChanged && (String(item.value || "").length > 24 || String(item.value || "").includes("@"));
      const valueStyle = isStatus
        ? "display:inline-block;background:#fff1d6;color:#b06000;border-radius:999px;padding:4px 11px;font-size:12px;font-weight:700;"
        : isLowStockCount
          ? "display:inline-block;background:#ffe5e5;color:#d12a2a;border-radius:999px;padding:4px 12px;font-size:11px;font-weight:800;"
        : "color:#0a1450;font-size:12px;font-weight:700;text-align:right;word-break:break-word;";
      if (isLongValue) {
        return `
      <tr>
        <td colspan="2" style="padding:5px 0 5px;color:#8a91a7;font-size:12px;border-bottom:0;vertical-align:top;">${escapeHtml(item.label)}</td>
      </tr>
      <tr>
        <td colspan="2" style="padding:0 0 13px;border-bottom:${rowBorder};text-align:${isPasswordChanged ? "left" : "right"};vertical-align:top;overflow-wrap:anywhere;"><span style="${valueStyle}">${escapeHtml(item.value)}</span></td>
      </tr>`;
      }
      return `
      <tr>
        <td style="padding:5px 0;color:#8a91a7;font-size:12px;border-bottom:${rowBorder};vertical-align:top;">${escapeHtml(item.label)}</td>
        <td style="padding:5px 0;border-bottom:${rowBorder};text-align:right;vertical-align:top;"><span style="${valueStyle}">${escapeHtml(item.value)}</span></td>
      </tr>`;
    })
    .join("");
  const logoBlock = logoUrl
    ? `<img src="${escapeHtml(logoUrl)}" width="40" height="40" alt="SG" style="display:block;width:40px;height:40px;max-width:100%;border:0;outline:none;text-decoration:none;">`
    : `<span style="display:inline-block;width:28px;height:28px;border-radius:7px;background:#d9a327;color:#0a1450;font-size:12px;line-height:28px;text-align:center;font-weight:800;">SG</span>`;

  const html = `<!doctype html>
  <html>
    <head>
      <meta http-equiv="Content-Type" content="text/html; charset=utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${escapeHtml(heading)}</title>
      <style>
        @media only screen and (max-width: 520px) {
          .sg-wrapper { padding: 16px 8px !important; }
          .sg-card { border-radius: 8px !important; }
          .sg-header { padding: 14px 16px !important; }
          .sg-body { padding: 14px 16px 8px !important; }
          .sg-footer { padding: 8px 16px 12px !important; }
          .sg-title { font-size: 21px !important; }
          .sg-brand-text { font-size: 11px !important; letter-spacing: 1.3px !important; white-space: nowrap !important; }
          .sg-code { font-size: 38px !important; letter-spacing: 9px !important; padding-left: 8px !important; padding-right: 8px !important; }
          .sg-code-cell { padding: 8px 12px 24px !important; }
          ${isPasswordChanged ? ".sg-card { table-layout:fixed !important; } .sg-body, .sg-footer { overflow-wrap:anywhere !important; word-break:break-word !important; }" : ""}
        }
      </style>
    </head>
    <body style="margin:0;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;color:#111827;">
      <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;line-height:1px;font-size:1px;">${escapeHtml(preheader)}</div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="sg-wrapper" style="background:#f3f4f6;padding:12px 8px;">
        <tr>
          <td align="center">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="sg-card" style="max-width:600px;background:#ffffff;border-radius:8px;">
              <tr>
                <td class="sg-header" style="background:#0a1450;padding:18px 24px 20px;border-radius:8px 8px 0 0;">
                  <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                    <tr>
                      <td valign="top">
                        <table role="presentation" cellpadding="0" cellspacing="0">
                          <tr>
                            <td width="48" valign="middle" style="padding-right:8px;">${logoBlock}</td>
                            <td valign="middle">
                              <div class="sg-brand-text" style="font-size:11px;line-height:1.3;color:#ffc34d;text-transform:uppercase;letter-spacing:1.4px;font-weight:800;white-space:nowrap;">${escapeHtml(headerBrandName)}</div>
                            </td>
                          </tr>
                        </table>
                        <h1 class="sg-title" style="margin:12px 0 4px;font-size:24px;line-height:1.25;color:#ffffff;font-weight:800;mso-line-height-rule:exactly;">${escapeHtml(heading)}</h1>
                        <p style="margin:2px 0 0;font-size:11px;line-height:1.5;color:#dbe6ff;">${escapeHtml(isOtpTemplate ? "Use this code for the action you requested" : "Important account update")}</p>
                      </td>
                    </tr>
                  </table>
                </td>
              </tr>
              <tr>
                <td class="sg-body" style="padding:22px 24px 8px;">
                  ${isAlert ? `<div style="margin:0 0 24px;border:1px solid #ffb7b7;background:#fff4f4;color:#c1121f;border-radius:9px;padding:8px 12px;font-size:12px;font-weight:800;line-height:1.5;">${escapeHtml(alertText)}</div>` : ""}
                  ${greeting ? `<p style="margin:0 0 8px;font-size:18px;line-height:1.5;color:#0a1450;font-weight:800;">${escapeHtml(greeting)}</p>` : ""}
                  ${isAlert ? "" : `<p style="margin:0 0 12px;font-size:12px;line-height:1.45;color:#0a1450;">${bodyIntroHtml}</p>`}
                  ${renderOtpCodeBlock(isOtpTemplate ? payload.otp : null, payload.validityMinutes)}
                  ${detailRows ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${detailRows}</table>` : ""}
                  ${button}
                  <div class="sg-trust">${renderTrustStrip()}</div>
                </td>
              </tr>
              <tr>
                <td class="sg-footer" align="center" style="background:#ffffff;border-top:1px solid #e6e9f2;padding:8px 20px 12px;">
                  <p style="margin:0;font-size:11px;line-height:1.7;color:#8a91a7;">
                    This is an automated email from ${escapeHtml(brandName)}. Please do not reply to this email.
                    ${supportEmail ? ` For assistance, contact <a href="mailto:${escapeHtml(supportEmail)}" style="color:#1d4ed8;text-decoration:underline;">${escapeHtml(supportEmail)}</a>.` : ""}
                  </p>
                  <p style="margin:12px 0 0;font-size:11px;line-height:1.7;color:#8a91a7;">&copy; ${currentYear} ${renderBrandLink(brandName, recipientType)}. All rights reserved.</p>
                </td>
              </tr>
            </table>
          </td>
        </tr>
      </table>
    </body>
  </html>`;

  const textRows = compactRows(rows).map((item) => `${item.label}: ${item.value}`).join("\n");
  return {
    templateKey: resolvedKey,
    subject: title,
    text: [
      heading,
      "",
      bodyIntro,
      isOtpTemplate ? `Verification code: ${payload.otp}` : "",
      textRows ? `\n${textRows}` : "",
      safeCtaUrl && definition.ctaText ? `${definition.ctaText}: ${safeCtaUrl}` : "",
    ].filter(Boolean).join("\n"),
    html,
  };
}

module.exports = {
  EMAIL_TEMPLATE_DEFINITIONS,
  renderEmailTemplate,
  resolveTemplateKey,
  helpers: {
    escapeHtml,
    humanize,
    formatMoney,
    row,
    compactRows,
    firstValue,
    publicValue,
    publicOrderReference,
    publicReturnReference,
    publicPayoutReference,
    containsPrivateReference,
    customerNameOf,
    businessNameOf,
    partnerNameOf,
  },
};
