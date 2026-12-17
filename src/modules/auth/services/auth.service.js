const { randomUUID } = require("node:crypto");
const { getOtpChannelOverride } = require("./otp-channel");
const { AuthRepository } = require("../repositories/auth.repository");
const { AppError } = require("../../../shared/errors/app-error");
const { hashText, checkHash } = require("../../../shared/tools/hash");
const {
  makeAccessToken,
  makeRefreshToken,
  makeOnboardingToken,
  readRefreshToken,
} = require("../../../shared/tools/tokens");
const { makeEvent } = require("../../../contracts/events/event");
const { DOMAIN_EVENTS } = require("../../../contracts/events/domain-events");
const { RbacService } = require("../../rbac/services/rbac.service");
const { ROLES } = require("../../../shared/constants/roles");
const { eventPublisher } = require("../../../infrastructure/events/event-publisher");
const { socialAuthService } = require("../../../infrastructure/auth/social-auth.service");
const { securityEventService } = require("../../../shared/security/security-event.service");
const { SECURITY_EVENTS } = require("../../../shared/constants/security-events");
const { Role } = require("../../../infrastructure/sequelize/models");
const { WalletService } = require("../../wallet/services/wallet.service");
const { ReferralService } = require("../../referral/services/referral.service");
const { createOtp } = require("../../../shared/tools/otp");
const { redis } = require("../../../infrastructure/redis/redis-client");
const { sendMail } = require("../../../infrastructure/mail/mailer");
const otpEmailTemplate = require("../../../../templates/otp-email.ejs");
const { renderEmailTemplate } = require("../../notification/services/email-template-catalog");
const { env } = require("../../../config/env");
const { logger } = require("../../../shared/logger/logger");
const {
  createHash,
  timingSafeEqual,
} = require("crypto");

const {
  sendSmsOtp,
  sendWhatsappOtp,
} = require("../../../infrastructure/msg/msg-otp");
const { SMS_TEMPLATE_KEYS } = require("../../../infrastructure/msg/sms");
const {
  SELLER_ONBOARDING_STATUS,
  makeSellerOnboardingState,
  getSellerKycStatus,
} = require("../../../shared/domain/seller-onboarding");
const { sellerOrganizationService } = require("../../seller/services/seller-organization.service");

const composeProfileName = (firstName = "", lastName = "") => {
  const first = String(firstName || "").trim();
  const last = String(lastName || "").trim();
  if (!last) return first;
  if (!first) return last;

  const firstParts = first.toLowerCase().split(/\s+/);
  const lastParts = last.toLowerCase().split(/\s+/);
  const alreadyIncludesLast =
    lastParts.length <= firstParts.length &&
    lastParts.every(
      (part, index) =>
        firstParts[firstParts.length - lastParts.length + index] === part,
    );

  return alreadyIncludesLast ? first : `${first} ${last}`;
};
const {
  AUTH_ERROR_CODES,
  authError,
  getSessionAuthError,
  getStatusAuthError,
  normalizeAccountStatus,
} = require("../../../shared/auth/session-state");
const BUYER_OTP_PURPOSE = "buyer_auth";

const BUYER_OTP_TTL_SECONDS = 600;
const BUYER_OTP_CONTEXT_TTL_SECONDS = 600;
const BUYER_OTP_RESEND_SECONDS = 60;
const BUYER_OTP_MAX_ATTEMPTS = 5;
const OTP_DAILY_LIMIT = Math.max(
  1,
  Number(process.env.AUTH_OTP_DAILY_LIMIT || process.env.OTP_DAILY_LIMIT || 3),
);
const OTP_DAILY_TTL_SECONDS = 24 * 60 * 60;
class AuthService {
  constructor({
    authRepository = new AuthRepository(),
    walletService = new WalletService(),
    referralService = new ReferralService(),
    rbacService = new RbacService(),
  } = {}) {
    this.authRepository = authRepository;
    this.walletService = walletService;
    this.referralService = referralService;
    this.rbacService = rbacService;
  }

  validateSelfSignupRole(role) {
    const allowed = [ROLES.BUYER, ROLES.SELLER];
    if (!allowed.includes(role)) {
      throw new AppError("Role is not allowed for self-registration", 400);
    }
  }

  isSellerRole(role) {
    return [ROLES.SELLER, ROLES.SELLER_SUB_ADMIN].includes(role);
  }

  assertPasswordRecoveryRole(user, portal = "customer") {
    const role = user?.role;
    const allowed =
      (portal === "customer" && role === ROLES.BUYER) ||
      (portal === "seller" && [ROLES.SELLER, ROLES.SELLER_ADMIN, ROLES.SELLER_SUB_ADMIN].includes(role)) ||
      (portal === "admin" && [ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.SUB_ADMIN].includes(role));
    if (!allowed) throw new AppError("No eligible account was found for this email in this portal.", 404);
  }

  getOtpPurposeLabel(purpose) {
    const labels = {
      registration: "Account Registration",
      forgot_password: "Password Reset",
      influencer_forgot_password: "Influencer Password Reset",
      login: "Seller Login",
      buyer_auth: "Sam Global Login",
      change_password: "Password Change",

    };
    return labels[purpose] || "Verification";
  }

  normalizeOtpEmail(email) {
    return String(email || "").trim().toLowerCase();
  }

  normalizeSignupPhone(phone) {
    let digits = String(phone || "").replace(/\D/g, "");

    if (digits.length === 11 && digits.startsWith("0")) {
      digits = digits.slice(1);
    }

    if (digits.length === 12 && digits.startsWith("91")) {
      digits = digits.slice(2);
    }

    return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : String(phone || "").trim();
  }

  getSignupRoleLabel(role) {
    return role === ROLES.SELLER ? "Seller" : "Customer";
  }

  getRegistrationSuccessMessage(role) {
    return role === ROLES.SELLER
      ? "Seller account created successfully. Please complete seller onboarding."
      : "Customer account created successfully.";
  }

  getRegistrationOtpMessage(role) {
    return `${this.getSignupRoleLabel(role)} registration OTP sent successfully.`;
  }

  async publishUserRegisteredEvent(user, requestContext = {}) {
    await eventPublisher.publish(
      makeEvent(
        DOMAIN_EVENTS.AUTH_USER_REGISTERED_V1,
        {
          userId: String(user.id || user._id),
          email: user.email,
          phone: user.phone || null,
          role: user.role,
          accountStatus: user.accountStatus,
          profile: user.profile || {},
          sellerProfile: user.sellerProfile || {},
          registeredBy: requestContext.userId || requestContext.actorId || null,
        },
        {
          source: "auth-module",
          aggregateId: String(user.id || user._id),
        },
      ),
    );
  }

  async assertSignupIdentityAvailable(payload = {}, requestContext = {}) {
    const roleLabel = this.getSignupRoleLabel(payload.role);
    const email = this.normalizeOtpEmail(payload.email);
    const phone = this.normalizeSignupPhone(payload.phone);

    const [existingByEmail, existingByPhone] = await Promise.all([
      this.authRepository.findUserByEmail(email),
      this.authRepository.findUserByPhone(phone),
    ]);
    if (existingByEmail) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_FAILED, "failed", {
        email,
        provider: "password",
        ...requestContext,
        metadata: { reason: "duplicate_email", role: payload.role },
      });
      throw new AppError(`email already exists. Please login or use another email.`, 409);
    }

    if (existingByPhone) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_FAILED, "failed", {
        email,
        provider: "password",
        ...requestContext,
        metadata: { reason: "duplicate_phone", role: payload.role },
      });
      throw new AppError(`${roleLabel} phone number already exists. Please login or use another phone number.`, 409);
    }
  }

  makeOtpKey(email, purpose) {
    return `otp:${this.normalizeOtpEmail(email)}:${purpose}`;
  }

  makeVerifiedOtpKey(email, purpose) {
    return `otp_verified:${this.normalizeOtpEmail(email)}:${purpose}`;
  }

  getOtpDayKeyDate() {
    return new Date().toISOString().slice(0, 10);
  }

  makeOtpDailyLimitKey(identifier, purpose) {
    const normalizedIdentifier = String(identifier || "").trim().toLowerCase();
    const hash = createHash("sha256").update(normalizedIdentifier).digest("hex");
    return `otp_daily:${purpose}:${this.getOtpDayKeyDate()}:${hash}`;
  }

  async assertAndConsumeDailyOtpQuota(identifier, purpose) {
    const key = this.makeOtpDailyLimitKey(identifier, purpose);
    const count = await redis.incr(key);
    if (count === 1) {
      await redis.expire(key, OTP_DAILY_TTL_SECONDS);
    }
    if (count > OTP_DAILY_LIMIT) {
      await this.rollbackDailyOtpQuota(key);
      throw new AppError(
        `OTP daily limit reached. You can request only ${OTP_DAILY_LIMIT} OTPs per day.`,
        429,
      );
    }
    return key;
  }

  async rollbackDailyOtpQuota(key) {
    if (!key) return;
    try {
      const next = await redis.decr(key);
      if (next <= 0) await redis.del(key);
    } catch {
      // Best effort only; never hide the original delivery error.
    }
  }

  async sendPasswordChangedEmail(user, payload = {}) {
    const to = String(user?.email || payload.email || "").trim();
    if (!to) return null;
    const template = renderEmailTemplate({
      templateKey: "auth_password_changed",
      recipientType: user?.role || "customer",
      payload: {
        email: to,
        firstName: user?.profile?.firstName,
        accountType: this.isSellerRole(user?.role)
          ? "Seller"
          : user?.role === ROLES.BUYER ? "Customer" : "Account owner",
        action: payload.action || "password_changed",
      },
    });
    const delivery = await sendMail({
      to,
      subject: template.subject,
      text: template.text,
      html: template.html,
    }).catch((error) => {
      logger.error(
        { err: error, userId: user?.id || user?._id },
        "Password changed email failed",
      );
      return null;
    });
    return delivery;
  }

  async sendOtpEmail({ email, existingUser = null, firstName = "", otp, purpose, diagnosticId, recipientType = "customer" }) {
    const isPasswordReset = ["forgot_password", "influencer_forgot_password"].includes(purpose);
    const passwordResetHeading = isPasswordReset && this.isSellerRole(existingUser?.role)
      ? "Reset Password OTP - Seller"
      : "Reset your password";
    const html = otpEmailTemplate({
      recipientType: existingUser?.role || recipientType,
      firstName: firstName || existingUser?.profile?.firstName || "there",
      otp,
      purpose: this.getOtpPurposeLabel(purpose),
      isEmailVerification: purpose === "registration" || purpose === "profile_email",
      isSignIn: purpose === "login",
      isPasswordReset,
      passwordResetHeading,
      validityMinutes: 10,
    });
    const maskedEmail = String(email || "").replace(/^(.).*(@.*)$/, "$1***$2");
    logger.warn({
      diagnosticId, purpose, recipient: maskedEmail, smtpMode: env.smtp.mode,
      smtpConfigured: env.smtp.configured, sendAuthOtpEmails: env.mail.sendAuthOtpEmails
    },
      "OTP email delivery starting");
    let delivery;
    try {
      delivery = await sendMail({
        to: email,
        subject: isPasswordReset ? passwordResetHeading : purpose === "login" ? "Your sign-in code" : purpose === "registration" || purpose === "profile_email"
          ? "Verify your email"
          : `OTP For ${this.getOtpPurposeLabel(purpose)}`,
        text: isPasswordReset
          ? `Your Sam Global verification code is ${otp}. Use the verification code to continue your password reset. If you did not request this, contact support. It expires in 10 minutes. Do not share it with anyone.`
          : purpose === "login"
          ? `Your Sam Global verification code is ${otp}. Use the verification code to sign in. If you did not request it, do not share or use it. It expires in 10 minutes.`
          : `Your Sam Global verification code is ${otp}. ${purpose === "registration" || purpose === "profile_email" ? "Use the verification code to complete email verification. " : ""}It expires in 10 minutes. Do not share it with anyone.`,
        html,
        type: "auth_otp",
      });
    } catch (error) {
      logger.error({
        diagnosticId, purpose, recipient: maskedEmail, errorType: error.name,
        statusCode: error.statusCode || null
      }, "OTP email delivery failed");
      throw error;
    }
    logger.warn({
      diagnosticId, purpose, recipient: maskedEmail, messageId: delivery?.messageId || null,
      acceptedCount: delivery?.accepted?.length || 0, rejectedCount: delivery?.rejected?.length || 0,
      smtpResponse: delivery?.response || null,
      simulated: String(delivery?.messageId || "").startsWith("static-")
    },
      "OTP email transport result (SMTP acceptance does not confirm inbox delivery)");
    if (env.auth.otpMode === "live" && (String(delivery?.messageId || "").startsWith("static-") || delivery?.accepted?.length === 0)) {
      throw new AppError("OTP email delivery is unavailable. Please try again later.", 503);
    }
    return delivery;
  }

  makeInitialSellerProfile(payload = {}) {
    const profileName = composeProfileName(
      payload.profile?.firstName,
      payload.profile?.lastName,
    );

    return {
      displayName: profileName,
      supportEmail: payload.email,
      supportPhone: payload.phone,
      onboardingStatus: SELLER_ONBOARDING_STATUS.INITIATED,
    };
  }

  async getSellerLoginFlowState(user) {
    if (!user || user.role !== ROLES.SELLER) {
      return null;
    }

    return this.getAuthStatus(user.id);
  }

  toPlainObject(value = {}) {
    if (!value) {
      return {};
    }
    if (typeof value.toObject === "function") {
      return value.toObject({ depopulate: true });
    }
    return { ...value };
  }

  formatKycDocuments(documents) {
    if (!documents) return {};
    try {
      return typeof documents === "string" ? JSON.parse(documents) : documents;
    } catch {
      return {};
    }
  }

  formatSellerKycForStatus(kyc) {
    if (!kyc) return null;
    return {
      verificationStatus: kyc.verification_status,
      legalName: kyc.legal_name,
      businessType: kyc.business_type,
      panNumber: kyc.pan_number,
      gstNumber: kyc.gst_number,
      aadhaarNumber: kyc.aadhaar_number,
      panVerified: kyc.pan_verified === true,
      panVerifiedAt: kyc.pan_verified_at || null,
      aadhaarVerified: kyc.aadhaar_verified === true,
      aadhaarReferenceId: kyc.aadhaar_reference_id || null,
      aadhaarVerifiedAt: kyc.aadhaar_verified_at || null,
      rejectionReason: kyc.rejection_reason || null,
      submittedAt: kyc.submitted_at || null,
      reviewedAt: kyc.reviewed_at || null,
      documents: this.formatKycDocuments(kyc.documents),
    };
  }

  sanitizeSellerProfileForStatus(profile = {}) {
    const {
      aadhaarVerification,
      aadhaarPrefill,
      panVerification,
      panPrefill,
      gstVerification,
      gstPrefill,
      ...safeMetadata
    } = profile?.metadata || {};
    const {
      aadhaarVerificationResponse,
      panVerificationResponse,
      gstVerificationResponse,
      gstVerificationProviderReferenceId,
      gstRegistrationDate,
      gstStatus,
      gstRegisteredAddress,
      gstVerified,
      gstVerifiedAt,
      panCategory,
      panStatus,
      panNameMatch,
      panDobMatch,
      panAadhaarSeedingStatus,
      aadhaarGender,
      aadhaarCareOf,
      aadhaarAddress,
      aadhaarMaskedNumber,
      aadhaarHasPhoto,
      ...safeProfile
    } = profile || {};
    if (profile?.metadata) {
      safeProfile.metadata = safeMetadata;
    }
    return safeProfile;
  }

  async makeOnboardingResponse(user, { useExistingUser = false } = {}) {
    const flowState = await this.getAuthStatus(user.id, useExistingUser ? user : null);
    const onboardingToken = makeOnboardingToken({
      sub: user.id,
      email: user.email,
      role: user.role,
      isOnboarding: true,
    });

    return {
      user: flowState.user,
      requiresOnboarding: Boolean(flowState.requiresOnboarding),
      onboardingToken,
      flowState,
    };
  }

  sanitizeAuthUser(user, accessSummary = null) {
    const plainUser = this.toPlainObject(user);
    delete plainUser.passwordHash;
    if (Array.isArray(plainUser.refreshSessions)) {
      plainUser.refreshSessions = plainUser.refreshSessions.map((session) => {
        const cleanSession = { ...session };
        delete cleanSession.tokenHash;
        return cleanSession;
      });
    }

    if (!accessSummary) {
      return plainUser;
    }

    return {
      ...plainUser,
      allowedModules: accessSummary.assignedModules?.length
        ? accessSummary.assignedModules
        : plainUser.allowedModules || [],
      assignedModules: accessSummary.assignedModules,
      assignedPermissions: accessSummary.assignedPermissions,
      permissions: accessSummary.effectivePermissions,
      permissionsByAction: accessSummary.permissionsByAction,
      sidebarModules: accessSummary.sidebarModules,
      effectivePermissions: accessSummary.effectivePermissions,
    };
  }

  async makeTokenPayload(user, accessSummary = null) {
    const assignedModules = Array.isArray(accessSummary?.assignedModules)
      ? accessSummary.assignedModules
      : [];
    const payload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      roles: user.role ? [user.role] : [],
      isSuperAdmin: false,
      userType: user.role,
      status: user.accountStatus || "active",
      tokenVersion: Number(user.tokenVersion || 0),
      sessionVersion: Number(user.sessionVersion || 0),
      permissionVersion: Number(user.permissionVersion || 0),
      issuedAt: new Date().toISOString(),
      allowedModules: assignedModules.length
        ? assignedModules
        : Array.isArray(user.allowedModules) ? user.allowedModules : [],
      ownerAdminId: user.ownerAdminId || null,
      ownerSellerId: user.ownerSellerId || null,
    };

    try {
      const superAdminRecord = await this.rbacService.getSuperAdminByUserId(user.id);
      if (superAdminRecord && superAdminRecord.isActive !== false) {
        payload.isSuperAdmin = true;
      }
    } catch (error) {
      // Preserve login flow if RBAC lookup fails; authorization middleware still denies by default.
    }

    return payload;
  }

  async assignDefaultRbacRole(user, assignedBy = null) {
    if (!user?.role) {
      return null;
    }

    try {
      if ([ROLES.BUYER, ROLES.SELLER].includes(user.role)) {
        return await this.rbacService.assignSignupRole(user, assignedBy);
      }
      return await this.rbacService.assignRoleToUserBySlug(
        String(user.id),
        user.role,
        assignedBy || String(user.id),
        {
          ignoreMissing: true,
          ignoreExisting: true,
          skipSessionInvalidation: true,
        },
      );
    } catch (error) {
      logger.warn({ err: error, userId: String(user.id), role: user.role }, "Default RBAC role assignment failed");
      return null;
    }
  }

  async assertActiveRoleForLogin(user) {
    if (!user?.role) {
      throw authError(AUTH_ERROR_CODES.ROLE_CHANGED, 401);
    }
    const role = await Role.findOne({ where: { slug: user.role } }).catch(() => null);
    if (role && role.active === false) {
      throw authError(AUTH_ERROR_CODES.ROLE_INACTIVE, 403);
    }
  }

  async assertUserCanAuthenticate(user, options = {}) {
    if (!user) {
      throw authError(AUTH_ERROR_CODES.USER_NOT_FOUND, 401);
    }

    const status = normalizeAccountStatus(user.accountStatus);
    const allowSellerOnboarding =
      options.allowSellerOnboarding === true &&
      user.role === ROLES.SELLER &&
      status === "pending_approval";
    const statusError = getStatusAuthError(user);
    if (statusError && !allowSellerOnboarding) {
      throw statusError;
    }

    await this.assertActiveRoleForLogin(user);
  }

  async assertAdminPanelLoginAllowed(user, requestContext = {}) {
    const adminPanelRoles = new Set([ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.SUB_ADMIN]);
    if (!adminPanelRoles.has(user.role)) {
      return;
    }

    const superAdminRecord = await this.rbacService.getSuperAdminByUserId(user.id);
    if (user.role === ROLES.SUPER_ADMIN) {
      if (superAdminRecord && superAdminRecord.isActive !== false) {
        return;
      }
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_FAILED, "failed", {
        userId: user.id,
        email: user.email,
        provider: "password",
        ...requestContext,
        metadata: { reason: "super_admin_not_active" },
      });
      throw new AppError("This super admin account is no longer active", 403);
    }

    const hasActiveRole = await this.rbacService.hasActiveUserRole(user.id);
    if (!hasActiveRole) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_FAILED, "failed", {
        userId: user.id,
        email: user.email,
        provider: "password",
        ...requestContext,
        metadata: { reason: "admin_role_not_assigned" },
      });
      throw new AppError("This admin account is no longer active", 403);
    }
  }

  async register(payload, requestContext = {}) {
    if (payload.role === ROLES.BUYER || !payload.role) {
      return this.registerWithOtp({ ...payload, role: ROLES.BUYER }, requestContext);
    }

    this.validateSelfSignupRole(payload.role);
    await this.referralService.getReferrerByCode(payload.referralCode);
    await this.assertSignupIdentityAvailable(payload, requestContext);

    const passwordHash = await hashText(payload.password);
    const isSeller = payload.role === ROLES.SELLER;
    const user = await this.authRepository.createUser({
      email: payload.email,
      phone: payload.phone,
      phoneNormalized: this.normalizeSignupPhone(payload.phone),
      passwordHash,
      role: payload.role,
      profile: payload.profile,
      referralCode: this.makeReferralCode(payload.profile.firstName),
      accountStatus: isSeller ? "pending_approval" : "active",
      ...(isSeller ? { sellerProfile: this.makeInitialSellerProfile(payload) } : {}),
      emailVerified: false,
      authProviders: [],
      refreshSessions: [],
    });

    await this.walletService.ensureWallet(user.id);
    await this.assignDefaultRbacRole(user);
    await this.referralService.rewardReferral(payload.referralCode, user);
    await this.publishUserRegisteredEvent(user, requestContext);

    if (isSeller) {
      const result = await this.makeOnboardingResponse(user);
      return {
        ...result,
        message: this.getRegistrationSuccessMessage(payload.role),
      };
    }

    const result = await this.issueTokens(user, requestContext, "password");
    return {
      ...result,
      message: this.getRegistrationSuccessMessage(payload.role),
    };
  }

  async registerWithOtp(payload, requestContext = {}) {
    this.validateSelfSignupRole(payload.role);
    await this.referralService.getReferrerByCode(payload.referralCode);
    await this.assertSignupIdentityAvailable(payload, requestContext);

    // Store registration data in Redis temporarily
    const registrationData = {
      email: payload.email,
      phone: payload.phone,
      password: payload.password,
      role: payload.role,
      profile: payload.profile,
      referralCode: payload.referralCode,
    };
    const regKey = `registration:${payload.email}`;
    await redis.setex(regKey, 600, JSON.stringify(registrationData)); // 10 minutes

    try {
      const result = await this.sendOtp(
        {
          email: payload.email,
          mobile: payload.phone,
          role: payload.role,
          purpose: "registration",
          profile: payload.profile,
        },
        requestContext,
      );

      return {
        ...result,
        message: result.message,
      };
    } catch (error) {
      await redis.del(regKey).catch(() => { });
      await redis.del(this.makeOtpKey(payload.email, "registration")).catch(() => { });
      throw error;
    }
  }

  async verifyRegistration(payload, requestContext = {}) {
    const startedAt = performance.now();
    const timings = {};
    const measure = async (step, operation) => {
      const start = performance.now();
      try {
        return await operation();
      } finally {
        timings[step] = Math.round(performance.now() - start);
      }
    };
    let succeeded = false;
    try {
      const { email, otp } = payload;

      // Check the registration session before consuming a valid OTP.
      // Get registration data from Redis
      const regKey = `registration:${email}`;
      const registrationDataStr = await measure("registrationSession", () => redis.get(regKey));
      if (!registrationDataStr) {
        throw new AppError("Registration session expired. Please register again.", 400);
      }

      await measure("verifyOtp", () => this.verifyOtp({ email, otp, purpose: "registration" }, requestContext));
      const registrationData = JSON.parse(registrationDataStr);
      const deliveryData = await redis.get(`${this.makeOtpKey(email, "registration")}:delivery`);
      const registrationDelivery = deliveryData ? JSON.parse(deliveryData) : null;
      const [, passwordHash] = await Promise.all([
        measure("identityCheck", () => this.assertSignupIdentityAvailable(registrationData, requestContext)),
        measure("passwordHash", () => hashText(registrationData.password)),
      ]);
      await measure("deleteSession", () => redis.del(regKey));

      // Create user
      const isSeller = registrationData.role === ROLES.SELLER;
      const user = await measure("createUser", () => this.authRepository.createUser({
        email: registrationData.email,
        phone: registrationData.phone,
        phoneNormalized: this.normalizeSignupPhone(registrationData.phone),
        passwordHash,
        role: registrationData.role,
        profile: registrationData.profile,
        referralCode: this.makeReferralCode(registrationData.profile.firstName),
        emailVerified: true,
        phoneVerified: Boolean(registrationDelivery?.phoneVerified &&
          this.normalizeSignupPhone(registrationDelivery.phone) === this.normalizeSignupPhone(registrationData.phone)),
        accountStatus: isSeller ? "pending_approval" : "active",
        ...(isSeller ? { sellerProfile: this.makeInitialSellerProfile(registrationData) } : {}),
        authProviders: [],
        refreshSessions: [],
      }));

      await Promise.all([
        measure("wallet", () => this.walletService.ensureWallet(user.id)),
        measure("assignRole", () => this.assignDefaultRbacRole(user)),
      ]);
      // Referral rewards depend on wallet initialization.
      await measure("referral", () => this.referralService.rewardReferral(registrationData.referralCode, user));
      await measure("registrationEvent", () => this.publishUserRegisteredEvent(user, requestContext));

      if (isSeller) {
        const result = await measure("onboardingResponse", () => this.makeOnboardingResponse(user, { useExistingUser: true }));
        succeeded = true;
        return {
          ...result,
          message: this.getRegistrationSuccessMessage(registrationData.role),
        };
      }

      const result = await measure("issueTokens", () => this.issueTokens(user, requestContext, "password"));
      succeeded = true;
      return {
        ...result,
        message: this.getRegistrationSuccessMessage(registrationData.role),
      };
    } finally {
      const durationMs = Math.round(performance.now() - startedAt);
      const log = durationMs >= 1000 ? logger.warn.bind(logger) : logger.info.bind(logger);
      log({ operation: "verifyRegistration", requestId: requestContext.requestId || null,
        durationMs, timings, succeeded }, "Registration verification timings");
    }
  }

  async getAuthStatus(userId, existingUser = null) {
    const user = existingUser || await this.authRepository.findUserById(userId);
    if (!user) {
      throw authError(AUTH_ERROR_CODES.USER_NOT_FOUND, 401);
    }

    const isSeller = user.role === ROLES.SELLER;
    let kyc = null;
    let organization = null;
    let organizations = [];
    let organizationSummary = null;
    if (isSeller) {
      [kyc, organizations] = await Promise.all([
        this.authRepository.findSellerKycBySellerId(user.id),
        sellerOrganizationService.organizationRepository.listBySeller(user.id),
      ]);
      organizationSummary = sellerOrganizationService.buildOrganizationCollectionSummary(organizations);
      const selectedOrganizationId =
        organizationSummary.selectedOrganizationId ||
        organizationSummary.onboardingTargetOrganizationId;
      organization =
        organizations.find((item) => String(item.id) === String(selectedOrganizationId)) ||
        organizations.find((item) => item.isDefault) ||
        organizations[0] ||
        null;
    }

    let sellerProfile = isSeller ? this.toPlainObject(user?.sellerProfile || {}) : {};
    if (isSeller) {
      sellerProfile = sellerOrganizationService.buildSellerProfileMirror(
        sellerProfile,
        organization,
      );
      sellerProfile.businessName =
        sellerProfile.businessName ||
        sellerProfile.legalBusinessName ||
        "";
      sellerProfile.legalBusinessName =
        sellerProfile.legalBusinessName ||
        sellerProfile.businessName ||
        "";
      sellerProfile.businessType =
        sellerProfile.businessType || kyc?.business_type || "";
      if (sellerProfile.kycStatus === "rejected") {
        sellerProfile.businessName = null;
        sellerProfile.displayName = null;
        sellerProfile.legalBusinessName = null;
        sellerProfile.businessType = null;
        sellerProfile.registrationNumber = null;
        sellerProfile.gstNumber = null;
        sellerProfile.businessWebsite = null;
        sellerProfile.primaryContactName = null;
        sellerProfile.businessAddress = null;
        sellerProfile.pickupAddress = null;
        sellerProfile.returnAddress = null;
      }
      if (sellerProfile.bankVerificationStatus === "rejected") {
        sellerProfile.bankDetails = null;
        sellerProfile.goLiveStatus = "pending";
        sellerProfile.goLiveApprovedBy = null;
        sellerProfile.goLiveApprovedAt = null;
      }
    }
    const onboardingState = isSeller
      ? makeSellerOnboardingState({ sellerProfile, user, kyc })
      : null;
    const onboardingChecklist = onboardingState?.checklist || {};
    const kycStatus = onboardingState?.kycStatus || getSellerKycStatus(kyc, onboardingChecklist);
    const onboardingStatus = isSeller
      ? onboardingState.onboardingStatus
      : user?.sellerProfile?.onboardingStatus || "initiated";
    const bankVerificationStatus = sellerProfile.bankVerificationStatus || "not_submitted";
    const goLiveStatus = sellerProfile.goLiveStatus || "pending";
    const organizationApproved = organizationSummary?.hasApprovedOrganization || false;
    const sellerOnboardingComplete =
      organizationSummary?.hasApprovedOrganization === true;
    const flowState = {
      user: {
        id: user.id,
        email: user.email,
        phone: user.phone || "",
        phoneVerified: Boolean(user.phoneVerified),
        role: user.role,
        profile: {
          firstName: user.profile?.firstName || "",
          lastName: user.profile?.lastName || "",
        },
      },
      role: user.role,
      emailVerified: Boolean(user.emailVerified),
      accountStatus: user.accountStatus || "active",
      requiresOnboarding: isSeller && !sellerOnboardingComplete,
      onboardingStatus,
      checklist: onboardingChecklist,
      kycStatus,
      kycRejectionReason: kyc?.rejection_reason || null,
      bankVerificationStatus,
      bankRejectionReason: sellerProfile.bankRejectionReason || null,
      goLiveStatus,
      organization: sellerOrganizationService.buildPublicSummary(organization),
      organizations: isSeller
        ? organizations.map((item) => sellerOrganizationService.buildPublicSummary(item))
        : [],
      organizationSummary: organizationSummary || {
        total: 0,
        approvedCount: 0,
        liveCount: 0,
        rejectedCount: 0,
        incompleteCount: 0,
        hasApprovedOrganization: false,
        hasLiveOrganization: false,
        requiresOrganizationOnboarding: true,
        requiresSelection: false,
        selectedOrganizationId: null,
        onboardingTargetOrganizationId: null,
        approvedOrganizationIds: [],
        incompleteOrganizationIds: [],
      },
      organizationApproved,
      sellerProfile: isSeller ? this.sanitizeSellerProfileForStatus(sellerProfile) : null,
      kyc: isSeller ? this.formatSellerKycForStatus(kyc) : null,
      requirements: onboardingState?.requirements || {},
      hasApprovedOrganization: organizationSummary?.hasApprovedOrganization || false,
      hasLiveOrganization: organizationSummary?.hasLiveOrganization || false,
      selectedOrganizationId: organizationSummary?.selectedOrganizationId || null,
      onboardingTargetOrganizationId: organizationSummary?.onboardingTargetOrganizationId || null,
    };

    return flowState;
  }


  async login(payload, requestContext = {}, options = {}) {
    const user = await this.authRepository.findUserByEmail(payload.email);
    if (!user) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_FAILED, "failed", {
        email: payload.email,
        provider: "password",
        ...requestContext,
        metadata: { reason: "user_not_found" },
      });
      throw new AppError("Invalid credentials", 401);
    }

    // Customer authentication must not disclose that valid credentials belong
    // to an admin, seller, or another portal. Reject the role before account
    // status/password-provider checks so those details cannot leak either.
    if (options.requireBuyer && user.role !== ROLES.BUYER) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_FAILED, "failed", {
        userId: user.id,
        email: user.email,
        provider: "password",
        ...requestContext,
        metadata: { reason: "customer_portal_role_mismatch", role: user.role },
      });
      throw new AppError("Invalid credentials", 401);
    }

    await this.assertUserCanAuthenticate(user, { allowSellerOnboarding: true });

    if (!user.passwordHash) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_FAILED, "failed", {
        userId: user.id,
        email: user.email,
        provider: "password",
        ...requestContext,
        metadata: { reason: "password_login_not_enabled" },
      });
      throw new AppError("Password login is not enabled for this account", 401);
    }

    const isMatch = await checkHash(payload.password, user.passwordHash);
    if (!isMatch) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_FAILED, "failed", {
        userId: user.id,
        email: user.email,
        provider: "password",
        ...requestContext,
        metadata: { reason: "invalid_password" },
      });
      throw new AppError("Invalid credentials", 401);
    }

    await this.assertAdminPanelLoginAllowed(user, requestContext);

    const influencerSession = options.requireInfluencer
      ? await this.referralService.getInfluencerSessionByUserId(user.id)
      : null;

    const sellerFlowState = await this.getSellerLoginFlowState(user);
    if (sellerFlowState?.requiresOnboarding) {
      return this.makeOnboardingResponse(user);
    }

    if (user.accountStatus !== "active" && !sellerFlowState?.hasApprovedOrganization) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_FAILED, "failed", {
        userId: user.id,
        email: user.email,
        provider: "password",
        ...requestContext,
        metadata: { reason: "account_not_active" },
      });
      throw new AppError("Account is not active. Please complete registration or contact support.", 403);
    }

    await this.authRepository.updateLastLogin(user.id, new Date());
    const result = await this.issueTokens(user, requestContext, "password");
    return influencerSession ? { ...result, influencer: influencerSession } : result;
  }

  async getInfluencerRegistrationInvite(inviteCode) {
    return this.referralService.resolveChildRegistrationInvite(inviteCode);
  }

  async registerInfluencerAssociate(payload) {
    const result = await this.referralService.registerChildFromInvite(payload);
    return {
      influencerId: result.id || result.influencerId,
      status: "pending_kyc",
      message: "Registration completed. Log in to submit KYC documents and bank details for Admin approval.",
      parent: result.parentInfluencerId || null,
    };
  }

  async loginInfluencer(payload, requestContext = {}) {
    let account = await this.referralService.getInfluencerAccountForLogin(payload.email);
    if (!account) {
      return this.login(payload, requestContext, { requireInfluencer: true });
    }

    // Referral approval controls commerce access, not access to the onboarding
    // profile. Migrate older pending accounts on login so they can submit or
    // correct KYC and payout details while operational modules remain gated.
    if (account.accountStatus === "pending_approval") {
      const profile = await this.referralService.getInfluencerProfileByActorId(account.id);
      if (profile) {
        account = await this.referralService.updateInfluencerAccountStatus(
          account.id,
          "active",
        );
      }
    }

    if (account.accountStatus && account.accountStatus !== "active") {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_FAILED, "failed", {
        userId: account.id,
        email: account.email,
        provider: "influencer-password",
        ...requestContext,
        metadata: { reason: "account_not_active", role: ROLES.INFLUENCER },
      });
      throw new AppError(
        account.accountStatus === "pending_approval"
          ? "Your registration is awaiting Admin approval"
          : "Influencer account is not active",
        403,
      );
    }

    if (!account.passwordHash) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_FAILED, "failed", {
        userId: account.id,
        email: account.email,
        provider: "influencer-password",
        ...requestContext,
        metadata: { reason: "password_login_not_enabled", role: ROLES.INFLUENCER },
      });
      throw new AppError("Password login is not enabled for this influencer account", 401);
    }

    const isMatch = await checkHash(payload.password, account.passwordHash);
    if (!isMatch) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_FAILED, "failed", {
        userId: account.id,
        email: account.email,
        provider: "influencer-password",
        ...requestContext,
        metadata: { reason: "invalid_password", role: ROLES.INFLUENCER },
      });
      throw new AppError("Invalid credentials", 401);
    }

    const influencerSession = await this.referralService.getInfluencerSessionByUserId(account.id);
    await this.referralService.updateInfluencerAccountLastLogin(account.id, new Date());
    const result = await this.issueInfluencerTokens(account, requestContext);
    return { ...result, influencer: influencerSession };
  }

  sanitizeInfluencerAccount(account) {
    const plainAccount = this.toPlainObject(account);
    delete plainAccount.passwordHash;
    if (Array.isArray(plainAccount.refreshSessions)) {
      plainAccount.refreshSessions = plainAccount.refreshSessions.map((session) => {
        const cleanSession = { ...session };
        delete cleanSession.tokenHash;
        return cleanSession;
      });
    }
    return {
      ...plainAccount,
      role: ROLES.INFLUENCER,
      userType: ROLES.INFLUENCER,
    };
  }

  async issueInfluencerTokens(
    account,
    requestContext = {},
    provider = "influencer-password",
    successEventType = SECURITY_EVENTS.AUTH_LOGIN_SUCCESS,
    replacedSessionId = null,
  ) {
    const tokenPayload = {
      sub: account.id,
      email: account.email,
      role: ROLES.INFLUENCER,
      roles: [ROLES.INFLUENCER],
      userType: ROLES.INFLUENCER,
      status: account.accountStatus || "active",
      tokenVersion: Number(account.tokenVersion || 0),
      sessionVersion: Number(account.sessionVersion || 0),
      permissionVersion: Number(account.permissionVersion || 0),
      authScope: "referral",
      isSuperAdmin: false,
    };
    const accessToken = makeAccessToken(tokenPayload);
    const refreshToken = makeRefreshToken(tokenPayload);
    const refreshPayload = readRefreshToken(refreshToken);
    const tokenHash = await hashText(refreshToken);
    const refreshSessions = (account.refreshSessions || [])
      .filter((session) => session.sessionId !== replacedSessionId)
      .slice(-4);

    refreshSessions.push({
      sessionId: refreshPayload.sessionId,
      tokenHash,
      provider,
      ipAddress: requestContext.ipAddress,
      userAgent: requestContext.userAgent,
      platform: requestContext.platform,
      createdAt: new Date(),
      lastUsedAt: new Date(),
    });

    await this.referralService.updateInfluencerAccountRefreshSessions(account.id, refreshSessions);
    await this.recordSecurityEvent(successEventType, "success", {
      userId: account.id,
      email: account.email,
      provider,
      ...requestContext,
      metadata: { role: ROLES.INFLUENCER },
    });

    return {
      user: this.sanitizeInfluencerAccount(account),
      tokens: {
        accessToken,
        refreshToken,
      },
      flowState: null,
      permissions: null,
    };
  }

  async socialLogin(payload, requestContext = {}) {
    try {
      this.validateSelfSignupRole(payload.role);
      await this.referralService.getReferrerByCode(payload.referralCode);
      const providerProfile = await socialAuthService.verifyIdentityToken(payload);
      let user = await this.authRepository.findUserByProvider(
        providerProfile.provider,
        providerProfile.providerUserId,
      );

      if (!user) {
        user = await this.authRepository.findUserByEmail(providerProfile.email);
      }

      if (!user) {
        const isSeller = payload.role === ROLES.SELLER;
        const profile = {
          firstName: providerProfile.firstName,
          lastName: providerProfile.lastName,
          avatarUrl: providerProfile.avatarUrl,
        };
        user = await this.authRepository.createUser({
          email: providerProfile.email,
          role: payload.role,
          referralCode: this.makeReferralCode(providerProfile.firstName || "user"),
          emailVerified: providerProfile.emailVerified,
          passwordHash: undefined,
          profile,
          accountStatus: isSeller ? "pending_approval" : "active",
          ...(isSeller
            ? {
              sellerProfile: this.makeInitialSellerProfile({
                email: providerProfile.email,
                phone: null,
                profile,
              }),
            }
            : {}),
          authProviders: [
            {
              provider: providerProfile.provider,
              providerUserId: providerProfile.providerUserId,
            },
          ],
          refreshSessions: [],
        });
        await this.walletService.ensureWallet(user.id);
        await this.assignDefaultRbacRole(user);
        await this.referralService.rewardReferral(payload.referralCode, user);
        await this.publishUserRegisteredEvent(user, requestContext);
      } else {
        if (payload.role === ROLES.BUYER && user.role !== ROLES.BUYER) {
          await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_FAILED, "failed", {
            userId: user.id,
            email: user.email,
            provider: providerProfile.provider,
            ...requestContext,
            metadata: { reason: "customer_portal_role_mismatch", role: user.role },
          });
          throw new AppError("Invalid credentials", 401);
        }
        user = await this.authRepository.linkSocialProvider(user.id, providerProfile);
      }

      await this.assertUserCanAuthenticate(user, { allowSellerOnboarding: true });

      const sellerFlowState = await this.getSellerLoginFlowState(user);
      if (sellerFlowState?.requiresOnboarding) {
        return this.makeOnboardingResponse(user);
      }

      await this.authRepository.updateLastLogin(user.id, new Date());
      return this.issueTokens(user, requestContext, providerProfile.provider, SECURITY_EVENTS.AUTH_SOCIAL_LOGIN_SUCCESS);
    } catch (error) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_SOCIAL_LOGIN_FAILED, "failed", {
        email: null,
        provider: payload.provider,
        ...requestContext,
        metadata: { reason: error.message },
      });
      throw error;
    }
  }

  async androidFirebaseLogin(payload, requestContext = {}) {
    return this.socialLogin(
      {
        ...payload,
        provider: "firebase",
        role: payload.role || ROLES.BUYER,
      },
      {
        ...requestContext,
        platform: requestContext.platform || "android",
      },
    );
  }

  normalizeBuyerOtpIdentity(payload = {}) {
    const rawEmail = String(payload?.email || "").trim();

    const rawMobile = String(
      payload?.mobile ||
      payload?.phone ||
      "",
    ).trim();

    const suppliedCount =
      Number(Boolean(rawEmail)) +
      Number(Boolean(rawMobile));

    if (suppliedCount !== 1) {
      throw new AppError(
        "Provide exactly one of email or mobile",
        400,
      );
    }

    const channelOverride = getOtpChannelOverride();
    if (channelOverride === "email" && !rawEmail) {
      throw new AppError("Email is required for OTP. Please enter your email address.", 400);
    }
    if (channelOverride === "sms" && !rawMobile) {
      throw new AppError("Mobile number is required for OTP. Please enter your mobile number.", 400);
    }

    if (rawEmail) {
      const email = rawEmail.toLowerCase();

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new AppError(
          "Enter a valid email address",
          400,
        );
      }

      return {
        channel: "email",
        identifier: email,
        email,
        mobile: null,
      };
    }

    let digits = rawMobile.replace(/\D/g, "");

    // 09876543210 -> 9876543210
    if (
      digits.length === 11 &&
      digits.startsWith("0")
    ) {
      digits = digits.slice(1);
    }

    // 919876543210 -> 9876543210
    if (
      digits.length === 12 &&
      digits.startsWith("91")
    ) {
      digits = digits.slice(2);
    }

    if (!/^[6-9]\d{9}$/.test(digits)) {
      throw new AppError(
        "Enter a valid 10-digit Indian mobile number",
        400,
      );
    }

    const mobile = `+91${digits}`;

    return {
      channel: "mobile",
      identifier: mobile,
      email: null,
      mobile,
    };
  }

  makeBuyerOtpSubject(identity) {
    return createHash("sha256")
      .update(
        `${identity.channel}:${identity.identifier}`,
      )
      .digest("hex");
  }

  makeBuyerOtpKeys(identity) {
    const subject = this.makeBuyerOtpSubject(identity);

    return {
      otpKey:
        `buyer_otp:${BUYER_OTP_PURPOSE}:${subject}`,

      contextKey:
        `buyer_otp_context:${BUYER_OTP_PURPOSE}:${subject}`,

      attemptsKey:
        `buyer_otp_attempts:${BUYER_OTP_PURPOSE}:${subject}`,

      cooldownKey:
        `buyer_otp_cooldown:${BUYER_OTP_PURPOSE}:${subject}`,
    };
  }

  maskBuyerOtpIdentifier(identity) {
    if (identity.channel === "email") {
      const [name, domain] =
        identity.identifier.split("@");

      return `${name.slice(0, 2)}***@${domain}`;
    }

    return (
      `${identity.identifier.slice(0, 3)}` +
      `******` +
      `${identity.identifier.slice(-4)}`
    );
  }

  isInternalMobileEmail(email) {
    return String(email || "")
      .toLowerCase()
      .endsWith("@mobile.samglobal.local");
  }

  secureOtpMatches(storedOtp, providedOtp) {
    const stored = Buffer.from(
      String(storedOtp || ""),
    );

    const provided = Buffer.from(
      String(providedOtp || ""),
    );

    if (
      !stored.length ||
      stored.length !== provided.length
    ) {
      return false;
    }

    return timingSafeEqual(stored, provided);
  }

  async findBuyerOtpUser(identity) {
    if (identity.channel === "email") {
      return this.authRepository.findUserByEmail(
        identity.email,
      );
    }

    return this.authRepository.findUserByPhone(
      identity.mobile,
    );
  }

  async assertBuyerOtpRole(user, requestContext = {}) {
    if (!user || user.role === ROLES.BUYER) {
      return;
    }

    await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_FAILED, "failed", {
      userId: user.id,
      email: user.email,
      provider: "otp",
      ...requestContext,
      metadata: {
        reason: "customer_portal_role_mismatch",
        role: user.role,
      },
    });

    // Do not reveal which role owns the supplied identity.
    throw new AppError("Invalid credentials", 401);
  }

  async findBuyerOtpIdentityConflict(identity) {
    const [emailUser, phoneUser] = await Promise.all([
      identity.channel === "email"
        ? this.authRepository.findUserByEmail(identity.email)
        : null,
      identity.channel === "mobile"
        ? this.authRepository.findUserByPhone(identity.mobile)
        : null,
    ]);

    const matchedUser = emailUser || phoneUser;
    const conflictingUsers = [emailUser, phoneUser]
      .filter(Boolean)
      .filter((candidate, index, users) =>
        users.findIndex((entry) => String(entry.id) === String(candidate.id)) === index);

    if (conflictingUsers.length > 1) {
      throw new AppError(
        "This email address and mobile number belong to different accounts. Please contact support.",
        409,
      );
    }

    return matchedUser;
  }

  async assertBuyerOtpEmailAvailableForPhone(email, phone, currentUserId = null) {
    if (!email || !phone) {
      return;
    }

    const [emailUser, phoneUser] = await Promise.all([
      this.authRepository.findUserByEmail(email),
      this.authRepository.findUserByPhone(phone),
    ]);

    if (
      emailUser &&
      phoneUser &&
      String(emailUser.id) !== String(phoneUser.id)
    ) {
      throw new AppError(
        "This email address and mobile number belong to different accounts. Please contact support.",
        409,
      );
    }

    if (
      emailUser &&
      String(emailUser.id) !== String(currentUserId || "")
    ) {
      throw new AppError("This email address is already in use.", 409);
    }

    if (
      phoneUser &&
      String(phoneUser.id) !== String(currentUserId || "")
    ) {
      throw new AppError("This mobile number is already in use.", 409);
    }
  }

  /*
   * SINGLE PUBLIC SERVICE METHOD
   *
   * Without OTP:
   *   request OTP
   *
   * With OTP:
   *   verify and automatically login/register
   */
  async buyerOtpAuth(
    payload = {},
    requestContext = {},
  ) {
    const hasOtp =
      payload.otp !== undefined &&
      payload.otp !== null &&
      String(payload.otp).trim();

    if (hasOtp) {
      return this.verifyBuyerOtpAuth(
        payload,
        requestContext,
      );
    }

    return this.requestBuyerOtpAuth(
      payload,
      requestContext,
    );
  }

  /*
   * PHASE 1: REQUEST OTP
   */
  async requestBuyerOtpAuth(
    payload = {},
    requestContext = {},
  ) {
    const identity =
      this.normalizeBuyerOtpIdentity(payload);

    const keys = this.makeBuyerOtpKeys(identity);

    const existingUser =
      await this.findBuyerOtpUser(identity);

    /*
     * Buyer OTP endpoint must never authenticate seller,
     * admin, influencer or other account types.
     */
    await this.assertBuyerOtpRole(existingUser, requestContext);

    if (existingUser) {
      await this.assertUserCanAuthenticate(existingUser);
    }

    const cooldownTtl =
      await redis.ttl(keys.cooldownKey);

    if (cooldownTtl > 0) {
      throw new AppError(
        `Please wait ${cooldownTtl} seconds before requesting another OTP`,
        429,
      );
    }

    const profile = {
      firstName:
        String(
          payload.profile?.firstName ||
          payload.firstName ||
          "",
        ).trim(),

      lastName: String(
        payload.profile?.lastName ||
        payload.lastName ||
        "",
      ).trim(),
    };

    const referralCode =
      String(payload.referralCode || "").trim() ||
      null;

    if (!existingUser && referralCode) {
      await this.referralService
        .getReferrerByCode(referralCode);
    }

    if (env.auth.otpMode === "disabled") {
      throw new AppError(
        "OTP delivery is disabled by environment configuration",
        503,
      );
    }

    const dailyLimitKey = await this.assertAndConsumeDailyOtpQuota(
      identity.identifier,
      BUYER_OTP_PURPOSE,
    );

    const isStaticOtp = env.auth.otpMode === "static";

    const otp = String(
      isStaticOtp
        ? env.auth.staticOtp
        : createOtp(),
    );

    const authContext = {
      channel: identity.channel,
      identifier: identity.identifier,

      /*
       * This is stored for logging/debugging only.
       * Verification still checks the database again.
       */
      intendedAction:
        existingUser ? "login" : "register",

      profile,
      referralCode,
      requestedAt: new Date().toISOString(),
    };

    await Promise.all([
      redis.setex(
        keys.otpKey,
        BUYER_OTP_TTL_SECONDS,
        otp,
      ),

      redis.setex(
        keys.contextKey,
        BUYER_OTP_CONTEXT_TTL_SECONDS,
        JSON.stringify(authContext),
      ),

      redis.setex(
        keys.cooldownKey,
        BUYER_OTP_RESEND_SECONDS,
        "1",
      ),

      redis.del(keys.attemptsKey),
    ]);

    let delivery = null;

    try {
      logger.info(
        {
          purpose: BUYER_OTP_PURPOSE,
          channel: identity.channel,
          staticOtp: isStaticOtp,
        },
        "Buyer OTP delivery selected",
      );

      /*
       * Email OTP
       */
      if (identity.channel === "email") {
        const html = otpEmailTemplate({
          firstName:
            existingUser?.profile?.firstName ||
            profile.firstName,

          otp,

          purpose:
            this.getOtpPurposeLabel(
              BUYER_OTP_PURPOSE,
            ),
          validityMinutes: Math.ceil(BUYER_OTP_TTL_SECONDS / 60),
          isEmailVerification: !existingUser,
          isSignIn: Boolean(existingUser),
        });

        delivery = await sendMail({
          to: identity.email,

          subject:
            !existingUser ? "Verify your email" : "Your sign-in code",

          text:
            existingUser
              ? `Your Sam Global verification code is ${otp}. Use the verification code to sign in. If you did not request it, do not share or use it. It expires in ${Math.ceil(BUYER_OTP_TTL_SECONDS / 60)} minutes.`
              : `Your Sam Global verification code is ${otp}. It expires in ${Math.ceil(BUYER_OTP_TTL_SECONDS / 60)} minutes. Please do not share it with anyone.`,

          html,
          type: "auth_otp",
        });
      }

      /*
       * Mobile OTP
       */
      if (
        !isStaticOtp &&
        identity.channel === "mobile"
      ) {
        logger.debug({
          purpose: BUYER_OTP_PURPOSE,
          channel: identity.channel,
          existingBuyerFound: Boolean(existingUser),
          templateKey: existingUser ? SMS_TEMPLATE_KEYS.LOGIN_OTP : SMS_TEMPLATE_KEYS.REGISTER_OTP,
          validityMinutes: Math.ceil(BUYER_OTP_TTL_SECONDS / 60),
        }, "Buyer mobile OTP template selected");
        delivery = await sendSmsOtp({
          mobile: identity.mobile,
          otp,
          purpose: BUYER_OTP_PURPOSE,
          template: existingUser
            ? SMS_TEMPLATE_KEYS.LOGIN_OTP
            : SMS_TEMPLATE_KEYS.REGISTER_OTP,
          validityMinutes: Math.ceil(BUYER_OTP_TTL_SECONDS / 60),
        });
      }
    } catch (error) {
      /*
       * Do not leave a valid OTP when delivery failed.
       */
      await Promise.all([
        redis.del(keys.otpKey),
        redis.del(keys.contextKey),
        redis.del(keys.cooldownKey),
        redis.del(keys.attemptsKey),
        this.rollbackDailyOtpQuota(dailyLimitKey),
      ]);

      logger.error(
        {
          err: error,
          purpose: BUYER_OTP_PURPOSE,
          channel: identity.channel,
        },
        "Buyer OTP delivery failed; local OTP state removed",
      );

      if (
        error instanceof AppError &&
        [429, 503].includes(error.statusCode)
      ) {
        throw error;
      }

      throw new AppError(
        "Unable to send OTP. Please try again.",
        502,
      );
    }

    await eventPublisher
      .publish(
        makeEvent(
          DOMAIN_EVENTS.OTP_SENT_V1,
          {
            email:
              identity.channel === "email"
                ? identity.email
                : null,

            phone:
              identity.channel === "mobile"
                ? identity.mobile
                : null,

            channel: identity.channel,
            purpose: BUYER_OTP_PURPOSE,
          },
          {
            source: "auth-module",
          },
        ),
      )
      .catch(() => null);

    logger.info(
      {
        purpose: BUYER_OTP_PURPOSE,
        channel: identity.channel,
        deliveryMode: isStaticOtp
          ? identity.channel === "email" ? "static_email" : "static"
          : identity.channel === "email"
            ? "email"
            : "sms",
        requestId: delivery?.requestId || null,
        testMode: delivery?.testMode === true,
      },
      "Buyer OTP delivery completed",
    );

    return {
      message: isStaticOtp
        ? identity.channel === "email" ? "OTP sent successfully on email" : "Static OTP ready"
        : "OTP sent successfully",

      nextStep: "verify_otp",
      channel: identity.channel,

      identifier:
        this.maskBuyerOtpIdentifier(identity),

      expiresIn: BUYER_OTP_TTL_SECONDS,
      resendAfter: BUYER_OTP_RESEND_SECONDS,

      deliveryMode: isStaticOtp
        ? identity.channel === "email" ? "static_email" : "static"
        : identity.channel === "email"
          ? "email"
          : "sms",

      ...(isStaticOtp &&
        env.auth.exposeStaticOtp
        ? { otp }
        : {}),

      ...(delivery?.requestId
        ? {
          requestId: delivery.requestId,
        }
        : {}),
    };
  }

  /*
   * PHASE 2: VERIFY OTP
   *
   * Existing buyer:
   *   login
   *
   * New email/mobile:
   *   register buyer and login
   */
  async verifyBuyerOtpAuth(
    payload = {},
    requestContext = {},
  ) {
    const identity =
      this.normalizeBuyerOtpIdentity(payload);

    const otp =
      String(payload.otp || "").trim();

    if (!/^\d{4,8}$/.test(otp)) {
      throw new AppError(
        "Enter a valid OTP",
        400,
      );
    }

    const keys = this.makeBuyerOtpKeys(identity);

    const [
      storedOtp,
      contextRaw,
    ] = await Promise.all([
      redis.get(keys.otpKey),
      redis.get(keys.contextKey),
    ]);

    if (!storedOtp || !contextRaw) {
      throw new AppError(
        "OTP is invalid or has expired",
        400,
      );
    }

    let authContext;

    try {
      authContext = JSON.parse(contextRaw);
    } catch {
      throw new AppError(
        "OTP session is invalid. Request a new OTP.",
        400,
      );
    }

    if (
      authContext.channel !== identity.channel ||
      authContext.identifier !== identity.identifier
    ) {
      throw new AppError(
        "OTP session does not match the identifier",
        400,
      );
    }

    const attempts =
      await redis.incr(keys.attemptsKey);

    if (attempts === 1) {
      await redis.expire(
        keys.attemptsKey,
        BUYER_OTP_TTL_SECONDS,
      );
    }

    if (attempts > BUYER_OTP_MAX_ATTEMPTS) {
      await Promise.all([
        redis.del(keys.otpKey),
        redis.del(keys.contextKey),
        redis.del(keys.attemptsKey),
        redis.del(keys.cooldownKey),
      ]);

      throw new AppError(
        "Too many invalid OTP attempts. Request a new OTP.",
        429,
      );
    }

    if (
      !this.secureOtpMatches(
        storedOtp,
        otp,
      )
    ) {
      throw new AppError(
        "OTP is invalid or has expired",
        400,
      );
    }

    /*
     * OTP is single-use.
     */
    await Promise.all([
      redis.del(keys.otpKey),
      redis.del(keys.contextKey),
      redis.del(keys.attemptsKey),
      redis.del(keys.cooldownKey),
    ]);

    let user =
      await this.findBuyerOtpIdentityConflict(identity);

    let authAction = "login";

    await this.assertBuyerOtpRole(user, requestContext);

    /*
     * REGISTER NEW BUYER
     */
    if (!user) {
      authAction = "register";

      const profile = {
        firstName:
          String(
            authContext.profile?.firstName ||
            "",
          ).trim(),

        lastName:
          String(
            authContext.profile?.lastName ||
            "",
          ).trim(),
      };

      const provider =
        identity.channel === "email"
          ? "email_otp"
          : "mobile_otp";

      const userPayload = {
        // Omit absent emails so the sparse unique index allows mobile-only users.
        email:
          identity.channel === "email"
            ? identity.email
            : undefined,

        phone:
          identity.channel === "mobile"
            ? identity.mobile
            : "",

        phoneNormalized:
          identity.channel === "mobile"
            ? identity.mobile
            : undefined,

        phoneVerified:
          identity.channel === "mobile",

        passwordHash: undefined,

        role: ROLES.BUYER,
        profile,

        referralCode:
          this.makeReferralCode(
            profile.firstName || "USER",
          ),

        accountStatus: "active",

        emailVerified:
          identity.channel === "email",

        authProviders: [
          {
            provider,
            providerUserId:
              identity.identifier,
          },
        ],

        refreshSessions: [],
      };

      try {
        user =
          await this.authRepository
            .createUser(userPayload);
      } catch (error) {
        /*
         * Handles two simultaneous verification requests.
         */
        const isDuplicate =
          Number(error?.code) === 11000 ||
          error?.code === "DUPLICATE_ENTRY" ||
          error?.code === "23505";

        if (!isDuplicate) {
          throw error;
        }

        user =
          await this.findBuyerOtpIdentityConflict(identity);

        if (!user) {
          throw error;
        }

        await this.assertBuyerOtpRole(user, requestContext);

        authAction = "login";
      }

      if (authAction === "register") {
        await this.assertBuyerOtpRole(user, requestContext);

        if (identity.channel === "email" && user.phone) {
          await this.assertBuyerOtpEmailAvailableForPhone(
            identity.email,
            user.phoneNormalized || user.phone,
            user.id,
          );
        }

        await Promise.all([
          this.walletService.ensureWallet(
            user.id,
          ),

          this.assignDefaultRbacRole(user),
        ]);

        if (authContext.referralCode) {
          await this.referralService
            .rewardReferral(
              authContext.referralCode,
              user,
            );
        }
      }
    } else {
      /*
       * LOGIN EXISTING BUYER
       */
      await this.assertUserCanAuthenticate(user);

      if (identity.channel === "email" && user.phone) {
        await this.assertBuyerOtpEmailAvailableForPhone(
          identity.email,
          user.phoneNormalized || user.phone,
          user.id,
        );
      }

      const updatedUser =
        await this.authRepository
          .markOtpIdentityVerified(
            user.id,
            {
              channel: identity.channel,
              email: identity.email,
              mobile: identity.mobile,
            },
          );

      user = updatedUser || user;
    }

    if (identity.channel === "mobile" && this.isInternalMobileEmail(user.email)) {
      user = (await this.authRepository.clearInternalMobileEmail(user.id)) || user;
    }

    await this.authRepository.updateLastLogin(
      user.id,
      new Date(),
    );

    const tokenProvider =
      identity.channel === "email"
        ? "buyer-email-otp"
        : "buyer-mobile-otp";

    const result = await this.issueTokens(
      user,
      requestContext,
      tokenProvider,
    );

    return {
      ...result,

      otpAuth: {
        action: authAction,
        channel: identity.channel,

        identifier:
          this.maskBuyerOtpIdentifier(identity),

        verified: true,
      },
    };
  }
  async sendProfileEmailOtp(userId, { email }, requestContext = {}) {
    const user = await this.authRepository.findUserById(userId);
    if (!user) throw new AppError("User not found", 404);
    if (user.emailVerified) {
      throw new AppError("Your verified email address cannot be changed.", 409);
    }
    const existing = await this.authRepository.findUserByEmail(email);
    if (existing && String(existing.id) !== String(userId)) {
      throw new AppError("This email address is already in use.", 409);
    }
    return this.sendOtp({ email, purpose: "profile_email" }, requestContext);
  }

  async verifyProfileEmailOtp(userId, { email, otp }, requestContext = {}) {
    const user = await this.authRepository.findUserById(userId);
    if (!user) throw new AppError("User not found", 404);
    if (user.emailVerified) {
      throw new AppError("Your verified email address cannot be changed.", 409);
    }
    const existing = await this.authRepository.findUserByEmail(email);
    if (existing && String(existing.id) !== String(userId)) {
      throw new AppError("This email address is already in use.", 409);
    }
    await this.verifyOtp({ email, otp, purpose: "profile_email" }, requestContext);
    const updatedUser = await this.authRepository.userRepository.updateById(userId, {
      $set: { email, emailVerified: true },
      $addToSet: { authProviders: { provider: "email_otp", providerUserId: email } },
    });
    return { message: "Email verified successfully", user: updatedUser };
  }

  async sendOtp(payload, requestContext = {}, recoveryPortal = "customer") {
    const diagnosticId = randomUUID();
    const { email, mobile, purpose = "registration", role } = payload;

    const existingUser = await this.authRepository.findUserByEmail(email);
    const roleLabel = this.getSignupRoleLabel(role);
    if (purpose === "registration" && existingUser) {
      throw new AppError(`email already exists. Please login or use another email.`, 409);
    }
    const mobileNumber = String(mobile || existingUser?.phone || "").trim();
    if (purpose === "registration" && mobileNumber) {
      const existingByPhone = await this.authRepository.findUserByPhone(mobileNumber);
      if (existingByPhone) {
        throw new AppError(`${roleLabel} phone number already exists. Please login or use another phone number.`, 409);
      }
    }
    if (purpose === "forgot_password") this.assertPasswordRecoveryRole(existingUser, recoveryPortal);
    if (purpose === "login") {
      if (!existingUser) {
        throw authError(AUTH_ERROR_CODES.USER_NOT_FOUND, 401);
      }
      if (!this.isSellerRole(existingUser.role)) {
        throw new AppError("OTP login is only available for seller accounts", 403);
      }
      await this.assertUserCanAuthenticate(existingUser, { allowSellerOnboarding: true });
    }
    if (env.auth.otpMode === "disabled") {
      throw new AppError(
        env.auth.liveOtpRequested
          ? "OTP email delivery is not configured. Please configure live email or disable live OTP for testing."
          : "OTP delivery is disabled by environment configuration.",
        503,
      );
    }

    const otpIdentifier = email || mobileNumber;
    const dailyLimitKey = await this.assertAndConsumeDailyOtpQuota(
      otpIdentifier,
      purpose,
    );

    const primaryOtpChannel = String(
      process.env.AUTH_PRIMARY_OTP_CHANNEL || "email",
    ).toLowerCase();
    const selectedOtpChannel = purpose === "change_password"
      ? "email"
      : getOtpChannelOverride() || (
        purpose === "registration" && role === ROLES.SELLER
        ? String(
          process.env.AUTH_SELLER_REGISTRATION_OTP_CHANNEL || "sms",
        ).toLowerCase()
        : purpose === "registration" && role === ROLES.BUYER
          ? "sms"
          : primaryOtpChannel);
    const useSellerRegistrationWhatsapp =
      purpose === "registration" &&
      role === ROLES.SELLER &&
      Boolean(mobileNumber) &&
      selectedOtpChannel === "whatsapp";
    const useSellerRegistrationBoth =
      purpose === "registration" &&
      role === ROLES.SELLER &&
      Boolean(mobileNumber) &&
      selectedOtpChannel === "both";
    const useSmsOtp = selectedOtpChannel === "sms" && Boolean(mobileNumber);
    const isStaticOtp = env.auth.otpMode === "static";
    const otp = isStaticOtp ? env.auth.staticOtp : createOtp();
    const smsTemplateKey = {
      // Use the general registration message when no dedicated seller template is configured.
      registration: role === ROLES.SELLER && env.sms.templateIds.sellerRegisterOtp
        ? SMS_TEMPLATE_KEYS.SELLER_REGISTER_OTP
        : SMS_TEMPLATE_KEYS.REGISTER_OTP,
      login: SMS_TEMPLATE_KEYS.LOGIN_OTP,
      forgot_password: SMS_TEMPLATE_KEYS.FORGOT_PASSWORD_OTP,
      change_password: SMS_TEMPLATE_KEYS.RESET_PASSWORD_OTP,
      influencer_forgot_password: SMS_TEMPLATE_KEYS.ACCOUNT_RECOVERY_OTP,
    }[purpose] || SMS_TEMPLATE_KEYS.ACCOUNT_RECOVERY_OTP;
    const smsTemplateId = purpose === "registration"
      ? role === ROLES.SELLER
        ? env.sms.templateIds.sellerRegisterOtp || env.sms.templateIds.registerOtp
        : env.sms.templateIds.registerOtp
      : {
        login: env.sms.templateIds.loginOtp,
        forgot_password: env.sms.templateIds.forgotPasswordOtp,
        change_password: env.sms.templateIds.resetPasswordOtp,
        influencer_forgot_password: env.sms.templateIds.accountRecoveryOtp,
      }[purpose] || env.sms.templateIds.accountRecoveryOtp;
    const otpKey = this.makeOtpKey(otpIdentifier, purpose);

    // Store OTP in Redis with 10 minute expiration
    if (purpose === "registration") await redis.del(`${otpKey}:delivery`);
    await redis.setex(otpKey, 600, otp);

    let delivery = null;
    let deliveryMode = isStaticOtp ? "static" : "third_party_email";

    logger.info(
      {
        diagnosticId,
        purpose,
        role: role || null,
        otpMode: env.auth.otpMode,
        selectedChannel: selectedOtpChannel,
        staticOtp: isStaticOtp,
        hasMobile: Boolean(mobileNumber),
        willSendSms: !isStaticOtp && useSmsOtp,
        smsTemplateKey: useSmsOtp ? smsTemplateKey : null,
        hasDltTemplateId: useSmsOtp ? Boolean(smsTemplateId) : false,
      },
      "Auth OTP generated; delivery route selected",
    );

    try {
      if (isStaticOtp && selectedOtpChannel === "email") {
        delivery = await this.sendOtpEmail({
          recipientType: existingUser?.role || payload.role || recoveryPortal,
          diagnosticId,
          email,
          existingUser,
          firstName: payload.profile?.firstName || payload.firstName,
          otp,
          purpose,
        });
        deliveryMode = "static_email";
      } else if (isStaticOtp) {
        delivery = { testMode: true };
      } else if (useSellerRegistrationBoth) {
        const [smsResult, emailResult] = await Promise.allSettled([
          sendSmsOtp({
            mobile: mobileNumber,
            otp,
            purpose,
            template: smsTemplateKey,
            validityMinutes: 10,
          }),
          this.sendOtpEmail({
            recipientType: existingUser?.role || payload.role || recoveryPortal,
            diagnosticId,
            email,
            existingUser,
            firstName: payload.profile?.firstName || payload.firstName,
            otp,
            purpose,
          }),
        ]);
        const smsOk = smsResult.status === "fulfilled" && !smsResult.value?.skipped;
        const emailOk = emailResult.status === "fulfilled";
        if (!smsOk && !emailOk) {
          throw smsResult.reason || emailResult.reason || new AppError("Unable to deliver OTP.", 503);
        }
        delivery = emailOk ? emailResult.value : smsResult.value;
        deliveryMode = smsOk && emailOk ? "third_party_sms_and_email" : smsOk ? "third_party_sms" : "fallback_email";
      } else if (useSellerRegistrationWhatsapp) {
        logger.info(
          {
            purpose,
            role,
            deliveryMode: "third_party_whatsapp",
          },
          "Seller registration OTP WhatsApp delivery selected",
        );

        try {
          delivery = await sendWhatsappOtp({
            mobile: mobileNumber,
            otp,
            purpose: "seller_registration",
          });
          if (delivery?.skipped) {
            throw new AppError("WhatsApp OTP delivery was skipped", 503);
          }
          deliveryMode = "third_party_whatsapp";
        } catch (primaryError) {
          logger.warn(
            { err: primaryError, purpose, role },
            "Seller registration WhatsApp OTP failed; falling back to email",
          );
          delivery = await this.sendOtpEmail({
          recipientType: existingUser?.role || payload.role || recoveryPortal,
            diagnosticId,
            email,
            existingUser,
            firstName: payload.profile?.firstName || payload.firstName,
            otp,
            purpose,
          });
          deliveryMode = "fallback_email";
        }
      } else if (!isStaticOtp && useSmsOtp) {
        logger.info(
          {
            purpose,
            deliveryMode: "third_party_sms",
          },
          "Auth OTP delivery selected",
        );

        try {
          delivery = await sendSmsOtp({
            mobile: mobileNumber,
            otp,
            purpose,
            template: smsTemplateKey,
            validityMinutes: 10,
          });
          if (delivery?.skipped) {
            throw new AppError("SMS OTP delivery was skipped", 503);
          }
          deliveryMode = "third_party_sms";
        } catch (primaryError) {
          logger.warn(
            {
              diagnosticId, purpose, role, errorType: primaryError.name,
              errorMessage: primaryError.message, statusCode: primaryError.statusCode || null,
              providerCode: primaryError.providerCode || null,
              mobile: `******${mobileNumber.slice(-4)}`,
              templateKey: smsTemplateKey,
            },
            "SMS OTP failed; falling back to email",
          );
          if (!email) {
            throw new AppError("Unable to send OTP by SMS. Please try again later.", 503);
          }
          delivery = await this.sendOtpEmail({
          recipientType: existingUser?.role || payload.role || recoveryPortal,
            diagnosticId,
            email,
            existingUser,
            firstName: payload.profile?.firstName || payload.firstName,
            otp,
            purpose,
          });
          deliveryMode = "fallback_email";
        }
      } else {
        logger.info(
          {
            purpose,
            deliveryMode: isStaticOtp ? "static" : "third_party_email",
          },
          "Auth OTP delivery selected",
        );

        delivery = await this.sendOtpEmail({
          recipientType: existingUser?.role || payload.role || recoveryPortal,
          diagnosticId,
          email,
          existingUser,
          firstName: payload.profile?.firstName || payload.firstName,
          otp,
          purpose,
        });
        deliveryMode = isStaticOtp ? "static" : "third_party_email";
      }
      if (purpose === "registration") {
        await redis.setex(`${otpKey}:delivery`, 600, JSON.stringify({
          phone: mobileNumber,
          phoneVerified: !isStaticOtp && !delivery?.testMode &&
            ["third_party_sms", "third_party_whatsapp", "third_party_sms_and_email"].includes(deliveryMode),
        }));
      }
    } catch (error) {
      await Promise.all([
        redis.del(otpKey),
        this.rollbackDailyOtpQuota(dailyLimitKey),
      ]);
      throw error;
    }

    await eventPublisher.publish(
      makeEvent(
        DOMAIN_EVENTS.OTP_SENT_V1,
        {
          email,
          phone: mobileNumber || null,
          purpose,
        },
        {
          source: "auth-module",
        },
      ),
    );

    logger.info(
      {
        purpose,
        deliveryMode,
        requestId: delivery?.requestId || null,
        testMode: delivery?.testMode === true,
      },
      "Auth OTP delivery completed",
    );

    return {
      message: ["static", "static_email"].includes(deliveryMode)
        ? "Testing mode: use the configured test OTP to verify your account."
        : deliveryMode === "fallback_email"
          ? "OTP sent to your email address."
          : deliveryMode === "third_party_sms_and_email"
            ? "OTP sent to your mobile number and email address."
          : deliveryMode === "third_party_whatsapp"
            ? "OTP sent successfully on WhatsApp"
            : deliveryMode === "third_party_sms" || deliveryMode === "static_sms"
              ? "OTP sent to your mobile number."
              : "OTP sent to your email address.",
      deliveryMode,
      ...(deliveryMode === "third_party_whatsapp" ? { whatsappSent: true } : {}),
      ...(isStaticOtp && env.auth.exposeStaticOtp ? { otp } : {}),
      ...(delivery?.requestId ? { requestId: delivery.requestId } : {}),
      ...(delivery?.testMode ? { testMode: true } : {}),
    };
  }

  async verifyOtp(payload, requestContext = {}, recoveryPortal = "customer") {
    const { email, otp, purpose = "registration", consumeOtp } = payload;
    if (purpose === "forgot_password") {
      this.assertPasswordRecoveryRole(await this.authRepository.findUserByEmail(email), recoveryPortal);
    }
    const otpKey = this.makeOtpKey(email, purpose);
    const verifiedOtpKey = this.makeVerifiedOtpKey(email, purpose);

    const storedOtp = await redis.get(otpKey);
    const isValidStaticOtp =
      env.auth.otpMode === "static" &&
      String(otp || "").trim() === String(env.auth.staticOtp || "").trim();

    if ((!storedOtp || storedOtp !== otp) && (!isValidStaticOtp || purpose === "forgot_password")) {
      throw new AppError("Invalid or expired OTP", 400);
    }

    const shouldConsumeOtp =
      typeof consumeOtp === "boolean" ? consumeOtp : purpose !== "forgot_password";
    if (["forgot_password", "influencer_forgot_password"].includes(purpose)) {
      await redis.setex(verifiedOtpKey, 600, otp);
    }
    if (shouldConsumeOtp) {
      await redis.del(otpKey);
    }

    if (purpose === "login") {
      const user = await this.authRepository.findUserByEmail(email);
      if (!user) {
        throw authError(AUTH_ERROR_CODES.USER_NOT_FOUND, 401);
      }
      if (!this.isSellerRole(user.role)) {
        throw new AppError("OTP login is only available for seller accounts", 403);
      }
      await this.assertUserCanAuthenticate(user, { allowSellerOnboarding: true });
      const sellerFlowState = await this.getSellerLoginFlowState(user);
      if (sellerFlowState?.requiresOnboarding) {
        return this.makeOnboardingResponse(user);
      }
      if (user.accountStatus !== "active" && !sellerFlowState?.hasApprovedOrganization) {
        throw new AppError("Account is not active. Please complete onboarding or contact support.", 403);
      }

      await this.authRepository.updateLastLogin(user.id, new Date());
      return this.issueTokens(user, requestContext, "otp");
    }

    return { message: "OTP verified successfully" };
  }

  async resendOtp(payload, requestContext = {}) {
    if (payload.purpose === "registration") {
      const regKey = `registration:${payload.email}`;
      const registration = await redis.get(regKey);
      if (!registration) throw new AppError("Registration session expired. Please register again.", 400);
      const data = JSON.parse(registration);
      const result = await this.sendOtp({ ...payload, mobile: data.phone, role: data.role, profile: data.profile }, requestContext);
      // Match the fresh OTP lifetime without recreating an expired/deleted session.
      const extended = await redis.expire(regKey, 600);
      if (!extended) {
        await redis.del(this.makeOtpKey(payload.email, "registration"));
        throw new AppError("Registration session expired. Please register again.", 400);
      }
      return result;
    }
    return this.sendOtp(payload, requestContext);
  }

  async forgotPassword(payload, requestContext = {}, recoveryPortal = "customer") {
    const { email } = payload;
    return this.sendOtp({ email, purpose: "forgot_password" }, requestContext, recoveryPortal);
  }

  async influencerForgotPassword(payload, requestContext = {}) {
    const email = this.normalizeOtpEmail(payload.email);
    const account = await this.referralService.referralRepository.findInfluencerAccountByEmail(email);
    if (!account || account.accountStatus !== "active") {
      throw new AppError("No active influencer account was found for this email", 404);
    }
    return this.sendOtp(
      { email, purpose: "influencer_forgot_password" },
      requestContext,
    );
  }

  async influencerVerifyResetOtp(payload, requestContext = {}) {
    const email = this.normalizeOtpEmail(payload.email);
    const account = await this.referralService.referralRepository.findInfluencerAccountByEmail(email);
    if (!account) throw new AppError("Influencer account not found", 404);
    return this.verifyOtp({ email, otp: payload.otp, purpose: "influencer_forgot_password", consumeOtp: false }, requestContext);
  }

  async influencerResetPassword(payload) {
    const email = this.normalizeOtpEmail(payload.email);
    await this.ensureForgotPasswordOtpVerified(email, payload.otp, "influencer_forgot_password");
    const account = await this.referralService.referralRepository.findInfluencerAccountByEmail(email);
    if (!account || account.accountStatus !== "active") {
      throw new AppError("Influencer account not found or inactive", 404);
    }
    const passwordHash = await hashText(payload.newPassword);
    await this.referralService.referralRepository.updateInfluencerAccount(account.id, {
      $set: {
        passwordHash,
        passwordChangedAt: new Date(),
        refreshSessions: [],
      },
      $inc: { tokenVersion: 1, sessionVersion: 1 },
    });
    await redis.del(this.makeOtpKey(email, "influencer_forgot_password"));
    await redis.del(this.makeVerifiedOtpKey(email, "influencer_forgot_password"));
    await this.sendPasswordChangedEmail(account, { action: "growth_partner_password_reset" });
    return { message: "Influencer password reset successfully" };
  }

  async resetPassword(payload, requestContext = {}, recoveryPortal = "customer") {
    const { email, otp, newPassword } = payload;
    const user = await this.authRepository.findUserByEmail(email);
    this.assertPasswordRecoveryRole(user, recoveryPortal);

    // First verify OTP
    await this.ensureForgotPasswordOtpVerified(email, otp);

    // Update password
    const passwordHash = await hashText(newPassword);
    await this.assertUserCanAuthenticate(user);

    if (user.passwordHash && await checkHash(newPassword, user.passwordHash)) {
      throw new AppError("New password must be different from current password", 400);
    }
    await this.authRepository.updatePassword(user.id, passwordHash);
    await redis.del(this.makeOtpKey(email, "forgot_password"));
    await redis.del(this.makeVerifiedOtpKey(email, "forgot_password"));
    await this.sendPasswordChangedEmail(user, { action: "password_reset" });

    return { message: "Password reset successfully" };
  }

  async ensureForgotPasswordOtpVerified(email, otp, purpose = "forgot_password") {
    const otpKey = this.makeOtpKey(email, purpose);
    const verifiedOtpKey = this.makeVerifiedOtpKey(email, purpose);
    const [storedOtp, verifiedOtp] = await Promise.all([
      redis.get(otpKey),
      redis.get(verifiedOtpKey),
    ]);

    if (storedOtp === otp || verifiedOtp === otp) {
      return true;
    }

    throw new AppError("Invalid or expired OTP", 400);
  }

  async changePassword(payload, requestContext = {}) {
    const { userId, currentPassword, newPassword, otp } = payload;

    const user = await this.authRepository.findUserWithPasswordById(userId);
    if (!user) {
      throw authError(AUTH_ERROR_CODES.USER_NOT_FOUND, 401);
    }
    await this.assertUserCanAuthenticate(user);

    if (user.passwordHash) {
      const isMatch = currentPassword && await checkHash(currentPassword, user.passwordHash);
      if (!isMatch) {
        throw new AppError("Current password is incorrect", 400);
      }
      if (await checkHash(newPassword, user.passwordHash)) {
        throw new AppError("New password must be different from current password", 400);
      }
    }

    const email = this.isInternalMobileEmail(user.email) ? undefined : user.email;
    const mobile = user.phoneNormalized || user.phone;
    if (!email && !mobile) throw new AppError("Add a verified email or mobile before setting a password", 400);
    const otpKey = this.makeOtpKey(email || mobile, "change_password");
    const contextKey = `password_change:${user.id}`;
    const passwordDigest = createHash("sha256").update(newPassword).digest("hex");
    if (!otp) {
      const delivery = await this.sendOtp({
        email,
        mobile,
        role: user.role,
        purpose: "change_password",
      }, requestContext);
      await redis.setex(contextKey, 600, passwordDigest);
      return { ...delivery, otpRequired: true };
    }

    // Consume only a matching OTP issued for this account and new password.
    const verified = await redis.eval(
      "if redis.call('GET', KEYS[1]) == ARGV[1] and redis.call('GET', KEYS[2]) == ARGV[2] then redis.call('DEL', KEYS[1], KEYS[2]); return 1 else return 0 end",
      2, otpKey, contextKey, String(otp), passwordDigest,
    );
    if (verified !== 1) throw new AppError("Invalid or expired OTP. Please request a new OTP.", 400);

    const passwordHash = await hashText(newPassword);
    await this.authRepository.updatePassword(user.id, passwordHash);
    await this.sendPasswordChangedEmail(user, { action: "password_changed" });

    return { message: "Password changed successfully" };
  }

  async refreshToken(refreshToken, requestContext = {}, options = {}) {
    if (!refreshToken) {
      throw new AppError("Refresh token is required", 400);
    }

    let payload;

    try {
      payload = readRefreshToken(refreshToken);
    } catch (error) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_REFRESH_FAILED, "failed", {
        provider: "session",
        ...requestContext,
        metadata: { reason: "invalid_signature_or_expired" },
      });
      throw authError(
        error?.name === "TokenExpiredError"
          ? AUTH_ERROR_CODES.TOKEN_EXPIRED
          : AUTH_ERROR_CODES.TOKEN_INVALID,
        401,
      );
    }

    if (options.requireBuyer && payload.role !== ROLES.BUYER) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_REFRESH_FAILED, "failed", {
        userId: payload.sub,
        email: payload.email,
        provider: "session",
        ...requestContext,
        metadata: { reason: "customer_portal_role_mismatch", role: payload.role },
      });
      throw new AppError("Invalid credentials", 401);
    }

    if (payload.role === ROLES.INFLUENCER || payload.authScope === "referral") {
      const account = await this.referralService.getInfluencerAccountForSession(payload.sub);
      if (!account) {
        await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_REFRESH_FAILED, "failed", {
          email: payload.email,
          provider: "influencer-session",
          ...requestContext,
          metadata: { reason: "influencer_account_not_found", role: ROLES.INFLUENCER },
        });
        throw authError(AUTH_ERROR_CODES.USER_NOT_FOUND, 401);
      }
      const sessionError = getSessionAuthError(account, payload);
      if (sessionError) {
        throw sessionError;
      }
      const currentSession = (account.refreshSessions || []).find(
        (session) => session.sessionId === payload.sessionId,
      );
      if (!currentSession) {
        await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_REFRESH_FAILED, "failed", {
          userId: account.id,
          email: account.email,
          provider: "influencer-session",
          ...requestContext,
          metadata: { reason: "session_not_found", role: ROLES.INFLUENCER },
        });
        throw authError(AUTH_ERROR_CODES.SESSION_INVALID, 401);
      }
      const tokenValid = await checkHash(refreshToken, currentSession.tokenHash);
      if (!tokenValid) {
        await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_REFRESH_FAILED, "failed", {
          userId: account.id,
          email: account.email,
          provider: "influencer-session",
          ...requestContext,
          metadata: { reason: "token_hash_mismatch", role: ROLES.INFLUENCER },
        });
        throw authError(AUTH_ERROR_CODES.SESSION_INVALID, 401);
      }

      const result = await this.issueInfluencerTokens(
        account,
        requestContext,
        currentSession.provider || "influencer-session",
        SECURITY_EVENTS.AUTH_REFRESH_SUCCESS,
        currentSession.sessionId,
      );
      return {
        ...result,
        influencer: await this.referralService.getInfluencerSessionByUserId(account.id),
      };
    }

    const user = payload.sub
      ? await this.authRepository.findUserWithPasswordById(payload.sub)
      : null;
    if (!user) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_REFRESH_FAILED, "failed", {
        email: payload.email,
        provider: "session",
        ...requestContext,
        metadata: { reason: "user_not_found" },
      });
      throw authError(AUTH_ERROR_CODES.USER_NOT_FOUND, 401);
    }

    await this.assertUserCanAuthenticate(user, { allowSellerOnboarding: true });

    const sessionError = getSessionAuthError(user, payload);
    if (sessionError) {
      throw sessionError;
    }

    // Look up by sessionId first (bcrypt truncates at 72 bytes, making hash-only
    // lookup unreliable for JWTs — all tokens from the same user share the same
    // first ~72 chars, so bcrypt.compare would return true for any session).
    const currentSession = (user.refreshSessions || []).find(
      (s) => s.sessionId === payload.sessionId,
    );
    if (!currentSession) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_REFRESH_FAILED, "failed", {
        userId: user.id,
        email: user.email,
        provider: "session",
        ...requestContext,
        metadata: { reason: "session_not_found" },
      });
      throw authError(AUTH_ERROR_CODES.SESSION_INVALID, 401);
    }
    // Verify the hash as a secondary integrity check.
    const tokenValid = await checkHash(refreshToken, currentSession.tokenHash);
    if (!tokenValid) {
      await this.recordSecurityEvent(SECURITY_EVENTS.AUTH_REFRESH_FAILED, "failed", {
        userId: user.id,
        email: user.email,
        provider: "session",
        ...requestContext,
        metadata: { reason: "token_hash_mismatch" },
      });
      throw authError(AUTH_ERROR_CODES.SESSION_INVALID, 401);
    }

    const sellerFlowState = await this.getSellerLoginFlowState(user);
    if (sellerFlowState?.requiresOnboarding) {
      return this.makeOnboardingResponse(user);
    }

    return this.issueTokens(
      user,
      requestContext,
      currentSession.provider || "session",
      SECURITY_EVENTS.AUTH_REFRESH_SUCCESS,
      currentSession.sessionId,
    );
  }

  async issueTokens(
    user,
    requestContext = {},
    provider = "password",
    successEventType = SECURITY_EVENTS.AUTH_LOGIN_SUCCESS,
    replacedSessionId = null,
  ) {
    const accessSummary = await this.rbacService
      .getUserEffectivePermissionSummary(String(user.id))
      .catch(() => null);
    const tokenPayload = await this.makeTokenPayload(user, accessSummary);

    const accessToken = makeAccessToken(tokenPayload);
    const refreshToken = makeRefreshToken(tokenPayload);
    const refreshPayload = readRefreshToken(refreshToken);
    const tokenHash = await hashText(refreshToken);
    const refreshSessions = (user.refreshSessions || [])
      .filter((session) => session.sessionId !== replacedSessionId)
      .slice(-4);

    refreshSessions.push({
      sessionId: refreshPayload.sessionId,
      tokenHash,
      provider,
      ipAddress: requestContext.ipAddress,
      userAgent: requestContext.userAgent,
      platform: requestContext.platform,
      createdAt: new Date(),
      lastUsedAt: new Date(),
    });

    await this.authRepository.updateRefreshSessions(user.id, refreshSessions);
    const knownSessions = (user.refreshSessions || []).filter(session => session.userAgent);
    if (!replacedSessionId && requestContext.userAgent && knownSessions.length &&
      !knownSessions.some(session => session.userAgent === requestContext.userAgent && session.platform === requestContext.platform)) {
      await require("../../notification/services/publish-use-case").publishUseCase("N009", String(user.id), {
        status: "new_sign_in", platform: requestContext.platform || "browser", occurredAt: new Date().toISOString(),
        recipientEmail: user.email, purpose: "Review a sign-in from an unfamiliar browser or device", viewUrl: "/account",
      }, refreshPayload.sessionId);
    }
    await this.recordSecurityEvent(successEventType, "success", {
      userId: user.id,
      email: user.email,
      provider,
      ...requestContext,
      metadata: { role: user.role },
    });

    return {
      user: this.sanitizeAuthUser(user, accessSummary),
      tokens: {
        accessToken,
        refreshToken,
      },
      flowState: await this.getAuthStatus(user.id),
      permissions: accessSummary,
    };
  }

  async findMatchingRefreshSession(refreshSessions, refreshToken) {
    for (const session of refreshSessions) {
      const matches = await checkHash(refreshToken, session.tokenHash);
      if (matches) {
        return session;
      }
    }

    return null;
  }

  async recordSecurityEvent(eventType, outcome, payload) {
    try {
      await securityEventService.record({
        eventType,
        outcome,
        userId: payload.userId || null,
        email: payload.email || null,
        provider: payload.provider || null,
        ipAddress: payload.ipAddress || null,
        userAgent: payload.userAgent || null,
        requestId: payload.requestId || null,
        platform: payload.platform || null,
        metadata: payload.metadata || {},
      });
    } catch (error) {
      return null;
    }
  }

  makeReferralCode(seed) {
    const cleanSeed = (seed || "user").replace(/[^a-zA-Z0-9]/g, "").toUpperCase().slice(0, 4) || "USER";
    const randomCode = Math.random().toString(36).slice(2, 8).toUpperCase();
    return `${cleanSeed}${randomCode}`;
  }
}

module.exports = { AuthService };
