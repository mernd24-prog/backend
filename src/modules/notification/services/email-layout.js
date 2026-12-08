// Email clients receive hosted PNG icons rather than inline SVG or emoji.
const escapeHtml = (value = "") => String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const renderTrustStrip = () => {
  const baseUrl = String(process.env.CUSTOMER_APP_BASE_URL || process.env.FRONTEND_PUBLIC_URL || process.env.APP_PUBLIC_URL || "").replace(/\/+$/, "");
  const items = [
    ["lock", "Secure", "Official updates"],
    ["shield", "Protection", "Check your account"],
    ["chat", "Need Help?", "Contact support"],
  ];
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;table-layout:fixed;"><tr>${items.map(([icon, title, text], index) => `
    <td class="sg-trust-item" width="33.333%" align="center" valign="top" style="display:table-cell;width:33.333%;padding:8px 4px 12px;text-align:center;${index ? "border-left:1px solid #e5e7eb;" : ""}">
      ${baseUrl ? `<table role="presentation" align="center" width="40" cellpadding="0" cellspacing="0" style="width:40px;margin:0 auto 8px;"><tr><td align="center" width="40" height="40" bgcolor="#eef0fb" style="width:40px;height:40px;border-radius:50%;"><img src="${escapeHtml(baseUrl)}/email-assets/icons/${icon}.png" width="28" height="28" alt="" style="display:block;width:28px;height:28px;border:0;outline:none;text-decoration:none;"></td></tr></table>` : ""}
      <div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;font-weight:bold;line-height:1.4;color:#0a1450;">${title}</div>
      <div style="margin-top:4px;font-family:Arial,Helvetica,sans-serif;font-size:10px;line-height:1.5;color:#8a91a7;overflow-wrap:break-word;">${text}</div>
    </td>`).join("")}</tr></table>`;
};

const renderBrandLink = (brandName, recipientType = "customer") => {
  const label = escapeHtml(brandName);
  const portal = String(recipientType).toLowerCase();
  const siteUrl = String(
    ["seller", "seller-admin", "seller-sub-admin"].includes(portal)
      ? process.env.SELLER_APP_BASE_URL || ""
      : ["admin", "sub-admin", "super-admin"].includes(portal)
        ? process.env.ADMIN_APP_BASE_URL || ""
        : process.env.VITE_SITE_URL || process.env.CUSTOMER_APP_BASE_URL || process.env.FRONTEND_PUBLIC_URL || process.env.APP_PUBLIC_URL || "",
  ).trim();
  try {
    const url = new URL(siteUrl);
    if (!["https:", "http:"].includes(url.protocol)) return label;
    return `<a href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer" style="color:#8a91a7;text-decoration:underline;">${label}</a>`;
  } catch {
    return label;
  }
};

module.exports = { renderTrustStrip, renderBrandLink };
