const nodemailer = require("nodemailer");
const { env } = require("../../config/env");
const { AppError } = require("../../shared/errors/app-error");
const { logger } = require("../../shared/logger/logger");

const thirdPartyMailEnabled = env.smtp.live && (env.mail.sendEmails || env.mail.sendAuthOtpEmails);
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const transporter = thirdPartyMailEnabled
  ? nodemailer.createTransport({
      host: env.smtp.host,
      port: env.smtp.port,
      secure: env.smtp.secure,
      connectionTimeout: 5000,
      greetingTimeout: 5000,
      socketTimeout: 10000,
      auth: env.smtp.authConfigured ? { user: env.smtp.user, pass: env.smtp.pass } : undefined,
    })
  : null;

function buildStaticMailResult({ to, subject, html, text, from, reason, accepted = [to], rejected = [] }) {
  return {
    accepted,
    rejected,
    messageId: `static-${Date.now()}`,
    response: reason,
    envelope: { from, to: [to] },
    mode: env.smtp.mode,
    preview: { subject, text, html },
  };
}

function isAuthOtpMail(type) {
  return type === "auth_otp";
}

function canSendByType(type) {
  if (isAuthOtpMail(type)) {
    return env.mail.sendAuthOtpEmails;
  }

  return env.mail.sendEmails;
}

async function sendMail({ to, subject, html, text, from = env.defaultFromEmail, type = "general", attachments = [] }) {
  const recipient = String(to || "").trim();
  if (!emailPattern.test(recipient)) {
    throw new AppError("A valid recipient email address is required.", 400);
  }

  if (!canSendByType(type)) {
    logger.warn({
      to: recipient,
      subject,
      from,
      mailType: type,
      sendEmails: env.mail.sendEmails,
      sendAuthOtpEmails: env.mail.sendAuthOtpEmails,
    }, "Email delivery skipped by mail switch");
    return buildStaticMailResult({
      to: recipient,
      subject,
      html,
      text,
      from,
      accepted: [],
      rejected: [recipient],
      reason: `Email skipped: ${isAuthOtpMail(type) ? "SEND_AUTH_OTP_EMAILS" : "SEND_EMAILS"} is false.`,
    });
  }

  if (!thirdPartyMailEnabled) {
    logger.warn({
      to: recipient,
      subject,
      from,
      smtpMode: env.smtp.mode,
      smtpLive: env.smtp.live,
      smtpConfigured: env.smtp.configured,
      missingKeys: env.smtp.missingKeys,
    }, "Email delivery skipped by SMTP configuration");
    return buildStaticMailResult({
      to: recipient,
      subject,
      html,
      text,
      from,
      reason:
        env.smtp.mode === "mock"
          ? "Mock mail mode: third-party email delivery is disabled by environment."
          : "Email delivery is disabled because live SMTP is not configured.",
    });
  }

  try {
    logger.warn({
      to: recipient,
      subject,
      from,
      smtpHost: env.smtp.host,
      smtpPort: env.smtp.port,
      smtpSecure: env.smtp.secure,
      smtpAuthConfigured: env.smtp.authConfigured,
    }, "Sending email through SMTP");
    const result = await transporter.sendMail({
      from,
      to: recipient,
      subject,
      text,
      html,
      attachments,
      headers: {
        "Auto-Submitted": "auto-generated",
        "X-Auto-Response-Suppress": "All",
        "X-Entity-Ref-ID": subject,
      },
      replyTo: process.env.REPLY_TO_EMAIL || process.env.SUPPORT_EMAIL || from,
    });
    logger[type === "auth_otp" ? "warn" : "info"]({
      to: recipient,
      subject,
      messageId: result?.messageId,
      accepted: result?.accepted,
      rejected: result?.rejected,
      response: result?.response,
    }, "Email accepted by SMTP (inbox delivery not confirmed)");
    return result;
  } catch (error) {
    logger.error({
      to: recipient,
      subject,
      errorType: error.name,
      code: error.code || null,
      responseCode: error.responseCode || null,
      command: error.command || null,
    }, "Email delivery failed");
    throw new AppError("Email delivery failed. Please try again later.", 503);
  }
}

module.exports = { transporter, sendMail, thirdPartyMailEnabled };
