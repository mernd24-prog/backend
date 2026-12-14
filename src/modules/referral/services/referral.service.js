const { env } = require("../../../config/env");
const { randomBytes } = require("crypto");
const QRCode = require("qrcode");
const { AppError } = require("../../../shared/errors/app-error");
const { hashText } = require("../../../shared/tools/hash");
const { makeEvent } = require("../../../contracts/events/event");
const { DOMAIN_EVENTS } = require("../../../contracts/events/domain-events");
const {
  eventPublisher,
} = require("../../../infrastructure/events/event-publisher");
const { ReferralRepository } = require("../repositories/referral.repository");
const { WalletService } = require("../../wallet/services/wallet.service");
const { ReturnModel } = require("../../returns/models/return.model");
const { knex } = require("../../../infrastructure/postgres/postgres-client");
const { coinOrderContext } = require("../utils/coin-order-context");

const comparableValue = (value) => {
  if (Array.isArray(value)) return value.map(comparableValue);
  if (value && typeof value === "object") {
    return Object.keys(value)
      .sort()
      .reduce((result, key) => {
        if (value[key] !== undefined) result[key] = comparableValue(value[key]);
        return result;
      }, {});
  }
  return value === undefined ? null : value;
};

const valuesEqual = (left, right) =>
  JSON.stringify(comparableValue(left)) ===
  JSON.stringify(comparableValue(right));

class ReferralService {
  constructor({
    referralRepository = new ReferralRepository(),
    walletService = new WalletService(),
  } = {}) {
    this.referralRepository = referralRepository;
    this.walletService = walletService;
  }

  async getReferrerByCode(referralCode) {
    if (!referralCode) {
      return null;
    }

    const referrer =
      await this.referralRepository.findReferrerByCode(referralCode);
    if (!referrer) {
      throw new AppError("Invalid referral code", 400);
    }

    return referrer;
  }

  async rewardReferral(referralCode, refereeUser) {
    if (!referralCode) {
      return null;
    }

    const existingReferral = await this.referralRepository.findByRefereeUserId(
      refereeUser.id,
    );
    if (existingReferral) {
      return existingReferral;
    }

    const referrer = await this.getReferrerByCode(referralCode);

    if (String(referrer.id) === String(refereeUser.id)) {
      throw new AppError("You cannot refer yourself", 400);
    }

    await this.walletService.credit(
      referrer.id,
      env.commerce.referralReferrerBonus,
      {
        referenceType: "referral",
        referenceId: refereeUser.id,
        metadata: { role: "referrer" },
      },
    );
    await this.walletService.credit(
      refereeUser.id,
      env.commerce.referralRefereeBonus,
      {
        referenceType: "referral",
        referenceId: referrer.id,
        metadata: { role: "referee" },
      },
    );

    const referral = await this.referralRepository.createReward({
      referrerUserId: referrer.id,
      refereeUserId: refereeUser.id,
      referralCode,
      referrerRewardAmount: env.commerce.referralReferrerBonus,
      refereeRewardAmount: env.commerce.referralRefereeBonus,
    });

    await eventPublisher.publish(
      makeEvent(
        DOMAIN_EVENTS.REFERRAL_REWARDED_V1,
        {
          referrerUserId: referrer.id,
          refereeUserId: refereeUser.id,
          referralCode,
          referrerRewardAmount: env.commerce.referralReferrerBonus,
          refereeRewardAmount: env.commerce.referralRefereeBonus,
          status: "credited",
        },
        { source: "referral-module", aggregateId: refereeUser.id },
      ),
    );

    return referral;
  }

  toPlainObject(value = {}) {
    if (!value) return {};
    if (typeof value.toObject === "function") {
      return value.toObject({ depopulate: true });
    }
    return { ...value };
  }

  getRecordId(value = {}) {
    return String(value._id || value.id || "");
  }

  displayNameFromProfile(profile = {}, fallback = "") {
    const name = [profile?.firstName, profile?.lastName]
      .filter(Boolean)
      .join(" ")
      .trim();
    return name || fallback || "";
  }

  normalizeCode(code) {
    return String(code || "")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, "");
  }

  async makeUniqueCode() {
    const rule = await this.referralRepository.getActiveCommissionRule();
    const configuredPrefix = this.normalizeCode(
      rule?.referralCodePrefix ?? "SAM",
    )
      .replace(/[_-]/g, "")
      .slice(0, 8);
    const cleanSeed = configuredPrefix;
    const randomLength = Math.min(
      Math.max(Number(rule?.referralCodeRandomLength ?? 4), 4),
      16,
    );
    const characters =
      (rule?.referralCodeCharacterSet ?? "numeric") === "numeric"
        ? "0123456789"
        : rule?.referralCodeCharacterSet === "alphabetic"
          ? "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
          : "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const makeSuffix = () =>
      Array.from(
        { length: randomLength },
        () => characters[randomBytes(1)[0] % characters.length],
      ).join("");
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const code = `${cleanSeed}${makeSuffix()}`;
      const existingCode =
        await this.referralRepository.getReferralCodeByCode(code);
      const existingUser =
        await this.referralRepository.findReferrerByCode(code);
      if (!existingCode && !existingUser) return code;
    }
    throw new AppError("Unable to generate a unique referral code. Retry or increase the random character length.", 409);
  }

  async makeUniqueChildRegistrationCode() {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const code = randomBytes(18).toString("base64url");
      const existing =
        await this.referralRepository.getInfluencerProfileByChildRegistrationCode(
          code,
        );
      if (!existing) return code;
    }
    throw new AppError(
      "Unable to create a unique associate registration invitation",
      503,
    );
  }

  async ensureChildRegistrationCode(profile) {
    if (profile.childRegistrationCode) return profile;
    return this.referralRepository.updateInfluencerProfile(
      this.getRecordId(profile),
      {
        childRegistrationCode: await this.makeUniqueChildRegistrationCode(),
        childRegistrationCodeCreatedAt: new Date(),
      },
    );
  }

  async buildChildRegistrationInvite(profile, { includeQr = false } = {}) {
    const ensured = await this.ensureChildRegistrationCode(profile);
    const verificationApproved = this.isVerificationApproved(ensured);
    const shareable =
      verificationApproved &&
      ensured.status === "active" &&
      ensured.canCreateChildren === true;
    const registrationUrl = `${env.influencerPortalUrl}/register?invite=${encodeURIComponent(ensured.childRegistrationCode)}`;
    const nativeDeepLink = `${env.influencerNativeScheme}://register?invite=${encodeURIComponent(ensured.childRegistrationCode)}`;
    return {
      code: shareable ? ensured.childRegistrationCode : null,
      registrationUrl: shareable ? registrationUrl : null,
      universalLink: shareable ? registrationUrl : null,
      nativeDeepLink: shareable ? nativeDeepLink : null,
      shareable,
      disabledReason: shareable
        ? null
        : !verificationApproved
          ? "KYC documents and bank details must be approved first"
          : "Admin permission to create child accounts is required",
      qrDataUrl:
        includeQr && shareable
          ? await QRCode.toDataURL(registrationUrl, {
              errorCorrectionLevel: "M",
              margin: 2,
              width: 320,
            })
          : null,
    };
  }

  async validateConfiguredCode(code) {
    const normalized = this.normalizeCode(code);
    const rule = await this.referralRepository.getActiveCommissionRule();
    const prefix = this.normalizeCode(rule?.referralCodePrefix ?? "SAM")
      .replace(/[_-]/g, "")
      .slice(0, 8);
    const randomLength = Math.min(
      Math.max(Number(rule?.referralCodeRandomLength ?? 4), 4),
      16,
    );
    const suffix = normalized.slice(prefix.length);
    const suffixPattern =
      (rule?.referralCodeCharacterSet ?? "numeric") === "numeric"
        ? /^\d+$/
        : rule?.referralCodeCharacterSet === "alphabetic"
          ? /^[A-Z]+$/
          : /^[A-Z0-9]+$/;
    if (
      !normalized.startsWith(prefix) ||
      suffix.length !== randomLength ||
      !suffixPattern.test(suffix)
    ) {
      throw new AppError(
        `Referral code must match ${prefix || ""}${(rule?.referralCodeCharacterSet ?? "numeric") === "numeric" ? "0".repeat(randomLength) : "X".repeat(randomLength)} (${randomLength} generated characters)`,
        400,
      );
    }
    return normalized;
  }

  makeInfluencerSnapshot(profile) {
    const plain = this.toPlainObject(profile);
    const influencerId = this.getRecordId(plain);
    return {
      influencerId,
      influencerType: plain.influencerType,
      parentInfluencerId: plain.parentInfluencerId || null,
      rootInfluencerId: plain.rootInfluencerId || null,
      originalParentInfluencerId: plain.originalParentInfluencerId || null,
      level: plain.level,
      path: plain.path || [],
      status: plain.status,
      canCreateChildren: Boolean(plain.canCreateChildren),
      promotedAt: plain.promotedAt || null,
      onboardingStatus: plain.onboardingStatus || "pending_kyc",
      kycStatus: plain.kycStatus || "not_submitted",
      payoutProfileStatus: plain.payoutProfileStatus || "not_submitted",
    };
  }

  isVerificationApproved(profile = {}) {
    return (
      profile.kycStatus === "verified" &&
      profile.payoutProfileStatus === "verified"
    );
  }

  assertVerificationApproved(profile = {}, action = "use referral features") {
    if (!this.isVerificationApproved(profile)) {
      throw new AppError(
        `KYC documents and bank details must be approved before you can ${action}`,
        403,
      );
    }
  }

  async getGrowthPartnerSummary(parentInfluencerId) {
    if (!parentInfluencerId) return null;
    const parent = await this.referralRepository.getInfluencerProfileById(parentInfluencerId);
    if (!parent) return null;
    const plain = this.toPlainObject(parent);
    let identity = plain.accountId
      ? await this.referralRepository.getInfluencerAccountById(plain.accountId) : null;
    if (!identity && plain.userId) identity = await this.referralRepository.getUserById(plain.userId);
    if (!identity && plain.userId) identity = await this.referralRepository.getInfluencerAccountById(plain.userId);
    if (!identity && plain.accountId) identity = await this.referralRepository.getUserById(plain.accountId);
    const user = this.toPlainObject(identity) || {};
    const name = [user.profile?.firstName, user.profile?.lastName].filter(Boolean).join(" ").trim() ||
      user.name || [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
    // Only return display identity; never expose the parent's account or bank data.
    return { id: this.getRecordId(plain), name: name || null };
  }

  async enrichInfluencer(profile) {
    const plainProfile = this.toPlainObject(profile);
    const influencerId = this.getRecordId(plainProfile);
    const [account, legacyUser, primaryCode, wallet] = await Promise.all([
      plainProfile.accountId
        ? this.referralRepository.getInfluencerAccountById(
            plainProfile.accountId,
          )
        : null,
      plainProfile.userId
        ? this.referralRepository.getUserById(plainProfile.userId)
        : null,
      this.referralRepository.getPrimaryReferralCode(influencerId),
      this.referralRepository.ensureWallet(influencerId),
    ]);
    // Older profiles can retain their identity ID in userId after the account
    // was moved into the dedicated influencer account collection.
    const migratedAccount = !account && !legacyUser && plainProfile.userId
      ? await this.referralRepository.getInfluencerAccountById(plainProfile.userId) : null;
    const legacyAccountUser = !account && !legacyUser && !migratedAccount && plainProfile.accountId
      ? await this.referralRepository.getUserById(plainProfile.accountId) : null;
    const identity = account || migratedAccount || legacyUser || legacyAccountUser;
    const growthPartner = plainProfile.influencerType === "child"
      ? await this.getGrowthPartnerSummary(plainProfile.parentInfluencerId) : null;

    return {
      ...plainProfile,
      id: influencerId,
      growthPartner,
      account: account || migratedAccount ? this.toPlainObject(account || migratedAccount) : null,
      user: this.toPlainObject(identity),
      legacyUser: legacyUser ? this.toPlainObject(legacyUser) : null,
      identityMissing: !identity,
      primaryCode:
        this.isVerificationApproved(plainProfile) && primaryCode
          ? this.toPlainObject(primaryCode)
          : null,
      wallet: wallet ? this.toPlainObject(wallet) : null,
      childRegistration: await this.buildChildRegistrationInvite(profile),
    };
  }

  async getInfluencerOrThrow(influencerId) {
    const influencer =
      await this.referralRepository.getInfluencerProfileById(influencerId);
    if (!influencer) {
      throw new AppError("Influencer not found", 404);
    }
    return influencer;
  }

  async ensureInfluencerUser(payload = {}) {
    if (payload.userId) {
      const existingUser = await this.referralRepository.getUserById(
        payload.userId,
      );
      if (!existingUser) {
        throw new AppError("User not found", 404);
      }
      const existingProfile =
        await this.referralRepository.getInfluencerProfileByUserId(
          payload.userId,
        );
      if (existingProfile) {
        throw new AppError("User is already an influencer", 409);
      }
      if (
        [
          "admin",
          "sub-admin",
          "super-admin",
          "seller",
          "seller-sub-admin",
        ].includes(existingUser.role)
      ) {
        throw new AppError("Influencers must be normal customer users", 400);
      }
      return {
        account: null,
        user: existingUser,
        temporaryPassword: null,
        legacyUser: true,
      };
    }

    const email = String(payload.email || "")
      .trim()
      .toLowerCase();
    if (!email) {
      throw new AppError("Email is required for a new influencer user", 400);
    }
    const existingAccount =
      await this.referralRepository.findInfluencerAccountByEmail(email);
    if (existingAccount) {
      if (existingAccount.deletedAt || existingAccount.accountStatus === "deleted") throw new AppError("This influencer account has been deleted", 409);
      const existingProfile =
        await this.referralRepository.getInfluencerProfileByAccountId(
          this.getRecordId(existingAccount),
        );
      if (existingProfile) {
        throw new AppError(
          "Influencer account already exists for this email",
          409,
        );
      }

      // Recover an account left behind when profile creation previously failed.
      const recoveryPassword =
        payload.password || `Influencer@${randomBytes(4).toString("hex")}1`;
      const account = await this.referralRepository.updateInfluencerAccount(
        this.getRecordId(existingAccount),
        {
          $set: {
            accountStatus:
              payload.accountStatus ||
              existingAccount.accountStatus ||
              "active",
            phone: payload.phone || existingAccount.phone || null,
            passwordHash: await hashText(recoveryPassword),
            profile: {
              ...(this.toPlainObject(existingAccount).profile || {}),
              firstName:
                payload.firstName ||
                payload.profile?.firstName ||
                existingAccount.profile?.firstName ||
                "Influencer",
              lastName:
                payload.lastName ||
                payload.profile?.lastName ||
                existingAccount.profile?.lastName ||
                "",
            },
          },
        },
      );
      return {
        account,
        user: null,
        temporaryPassword: payload.password ? null : recoveryPassword,
        legacyUser: false,
        recovered: true,
      };
    }

    const temporaryPassword =
      payload.password || `Influencer@${randomBytes(4).toString("hex")}1`;
    const account = await this.referralRepository.createInfluencerAccount({
      email,
      phone: payload.phone || null,
      passwordHash: await hashText(temporaryPassword),
      profile: {
        firstName:
          payload.firstName || payload.profile?.firstName || "Influencer",
        lastName: payload.lastName || payload.profile?.lastName || "",
      },
      accountStatus: payload.accountStatus || "active",
      createdBy: payload.createdBy || null,
    });

    return {
      account,
      user: null,
      temporaryPassword: payload.password ? null : temporaryPassword,
      legacyUser: false,
    };
  }

  async ensureDefaultCode(profile, actor, payload = {}) {
    const influencerId = this.getRecordId(profile);
    const existing =
      await this.referralRepository.getPrimaryReferralCode(influencerId);
    if (existing) return existing;

    const account = profile.accountId
      ? await this.referralRepository.getInfluencerAccountById(
          profile.accountId,
        )
      : null;
    const user =
      !account && profile.userId
        ? await this.referralRepository.getUserById(profile.userId)
        : null;
    const identity = account || user;
    const code = payload.code
      ? await this.validateConfiguredCode(payload.code)
      : await this.makeUniqueCode(
          `${identity?.profile?.firstName || identity?.email || "REF"}${profile.level || 1}`,
        );
    const existingCustomerSignupCode =
      await this.referralRepository.findReferrerByCode(code);
    if (existingCustomerSignupCode) {
      throw new AppError(
        "Influencer code conflicts with a customer signup referral code",
        409,
      );
    }

    const influencerCode = await this.referralRepository.createReferralCode({
      influencerId,
      accountId: profile.accountId || null,
      userId: profile.userId || null,
      code,
      status: payload.codeStatus || "active",
      startsAt: payload.startsAt || null,
      expiresAt: payload.expiresAt || null,
      usageLimit: payload.usageLimit || null,
      createdBy: actor?.userId || null,
    });
    return influencerCode;
  }

  async listInfluencers(query = {}) {
    const result = await this.referralRepository.listInfluencerProfiles({
      ...query,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
      canCreateChildren:
        query.canCreateChildren === undefined
          ? null
          : String(query.canCreateChildren).toLowerCase() === "true",
    });

    return {
      items: await Promise.all(
        result.items.map((item) => this.enrichInfluencer(item)),
      ),
      total: result.total,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    };
  }

  async listBrandAssociatesByParent(parentId, query = {}) {
    const parent = await this.getInfluencerOrThrow(parentId);
    if (parent.influencerType !== "parent") {
      throw new AppError("The supplied profile is not a Growth Partner", 400);
    }

    const page = Number(query.page || 1);
    const limit = Number(query.limit || 50);
    const result = await this.referralRepository.listInfluencerProfiles({
      q: query.q || "",
      status: query.status || null,
      influencerType: "child",
      parentInfluencerId: this.getRecordId(parent),
      page,
      limit,
    });

    return {
      parent: this.publicInfluencerNode(await this.enrichInfluencer(parent)),
      items: await Promise.all(
        result.items.map((item) => this.enrichInfluencer(item)),
      ),
      total: result.total,
      page,
      limit,
    };
  }

  async createParentInfluencer(payload = {}, actor = {}) {
    const { account, user, temporaryPassword } =
      await this.ensureInfluencerUser({
        ...payload,
        createdBy: actor?.userId || null,
      });
    const created = await this.referralRepository.createInfluencerProfile({
      ...(account
        ? { accountId: this.getRecordId(account) }
        : { userId: this.getRecordId(user) }),
      influencerType: "parent",
      level: 1,
      path: [],
      status: "pending",
      canCreateChildren: false,
      onboardingStatus: "pending_kyc",
      kycStatus: "not_submitted",
      payoutProfileStatus: "not_submitted",
      yearlySalesAmount: Number(payload.yearlySalesAmount || 0),
      createdBy: actor?.userId || null,
      metadata: {
        ...(payload.metadata || {}),
        requestedCanCreateChildren: payload.canCreateChildren ?? true,
      },
    });
    const influencerId = this.getRecordId(created);
    const profile = await this.referralRepository.updateInfluencerProfile(
      influencerId,
      {
        rootInfluencerId: influencerId,
        path: [influencerId],
      },
    );

    const profileWithInvite = await this.ensureChildRegistrationCode(profile);
    await this.referralRepository.ensureWallet(influencerId);
    await this.ensureDefaultCode(profileWithInvite, actor, {
      ...payload,
      codeStatus: "suspended",
    });

    return {
      ...(await this.enrichInfluencer(profileWithInvite)),
      childRegistration:
        await this.buildChildRegistrationInvite(profileWithInvite),
      temporaryPassword,
    };
  }

  async createChildInfluencer(parentId, payload = {}, actor = {}) {
    const parent = await this.getInfluencerOrThrow(parentId);
    if (parent.status !== "active") {
      throw new AppError("Parent influencer must be active", 400);
    }
    if (!parent.canCreateChildren) {
      throw new AppError("Parent influencer cannot create children", 400);
    }
    this.assertVerificationApproved(parent, "create a brand associate");

    const { account, user, temporaryPassword } =
      await this.ensureInfluencerUser({
        ...payload,
        createdBy: actor?.userId || null,
      });
    const parentIdString = this.getRecordId(parent);
    const rootInfluencerId = parent.rootInfluencerId || parentIdString;
    const parentPath =
      Array.isArray(parent.path) && parent.path.length
        ? parent.path.map(String)
        : [parentIdString];

    const created = await this.referralRepository.createInfluencerProfile({
      ...(account
        ? { accountId: this.getRecordId(account) }
        : { userId: this.getRecordId(user) }),
      influencerType: "child",
      parentInfluencerId: parentIdString,
      rootInfluencerId,
      originalParentInfluencerId: parent.originalParentInfluencerId || null,
      level: Number(parent.level || 1) + 1,
      path: parentPath,
      status: "pending",
      canCreateChildren: false,
      onboardingStatus: "pending_kyc",
      kycStatus: "not_submitted",
      payoutProfileStatus: "not_submitted",
      yearlySalesAmount: Number(payload.yearlySalesAmount || 0),
      createdBy: actor?.userId || null,
      metadata: payload.metadata || {},
    });
    const childId = this.getRecordId(created);
    const profile = await this.referralRepository.updateInfluencerProfile(
      childId,
      {
        path: [...parentPath, childId],
      },
    );

    const profileWithInvite = await this.ensureChildRegistrationCode(profile);
    await this.referralRepository.ensureWallet(childId);
    await this.ensureDefaultCode(profileWithInvite, actor, {
      ...payload,
      codeStatus: "suspended",
    });

    return {
      ...(await this.enrichInfluencer(profileWithInvite)),
      childRegistration:
        await this.buildChildRegistrationInvite(profileWithInvite),
      temporaryPassword,
    };
  }

  async createMyChildInfluencer(actor = {}, payload = {}) {
    const parent = await this.getInfluencerProfileByActorId(actor.userId);
    if (!parent) throw new AppError("Influencer profile not found", 404);
    this.assertVerificationApproved(parent, "create a brand associate");
    if (parent.canCreateChildren !== true) {
      throw new AppError(
        "You do not have permission to create brand associates",
        403,
      );
    }
    return this.createChildInfluencer(
      this.getRecordId(parent),
      {
        ...payload,
        accountStatus: "active",
        status: "pending",
        canCreateChildren: false,
        onboardingStatus: "pending_admin_approval",
        codeStatus: "suspended",
      },
      actor,
    );
  }

  async resolveChildRegistrationInvite(code, { includeQr = false } = {}) {
    const parent =
      await this.referralRepository.getInfluencerProfileByChildRegistrationCode(
        code,
      );
    if (
      !parent ||
      parent.status !== "active" ||
      parent.canCreateChildren !== true
    ) {
      throw new AppError(
        "This associate registration invitation is invalid or disabled",
        400,
      );
    }
    this.assertVerificationApproved(
      parent,
      "share an associate registration invitation",
    );
    const enriched = await this.enrichInfluencer(parent);
    return {
      parent: {
        influencerId: this.getRecordId(parent),
        displayName:
          [
            enriched.account?.profile?.firstName,
            enriched.account?.profile?.lastName,
          ]
            .filter(Boolean)
            .join(" ") ||
          enriched.account?.email ||
          "Growth Partner",
        influencerType: parent.influencerType,
      },
      invitation: await this.buildChildRegistrationInvite(parent, {
        includeQr,
      }),
    };
  }

  async registerChildFromInvite(payload = {}) {
    const parent =
      await this.referralRepository.getInfluencerProfileByChildRegistrationCode(
        payload.inviteCode,
      );
    if (
      !parent ||
      parent.status !== "active" ||
      parent.canCreateChildren !== true
    ) {
      throw new AppError(
        "This associate registration invitation is invalid or disabled",
        400,
      );
    }
    this.assertVerificationApproved(parent, "register a brand associate");
    return this.createChildInfluencer(
      this.getRecordId(parent),
      {
        email: payload.email,
        phone: payload.phone,
        password: payload.password,
        firstName: payload.firstName,
        lastName: payload.lastName,
        accountStatus: "active",
        status: "pending",
        onboardingStatus: "pending_admin_approval",
        canCreateChildren: false,
        codeStatus: "suspended",
        metadata: {
          registrationSource: "parent_qr",
          inviteCode: payload.inviteCode,
        },
      },
      { userId: this.getRecordId(parent), role: "influencer" },
    );
  }

  async updateInfluencerStatus(influencerId, payload = {}) {
    const influencer = await this.getInfluencerOrThrow(influencerId);
    if (payload.status === "active") {
      this.assertVerificationApproved(
        influencer,
        "activate this referral partner",
      );
    }
    const profile = await this.referralRepository.updateInfluencerProfile(
      this.getRecordId(influencer),
      {
        status: payload.status,
        onboardingStatus:
          payload.status === "active"
            ? "approved"
            : payload.status === "pending"
              ? "pending_admin_approval"
              : payload.status,
        ...(payload.reason ? { "metadata.statusReason": payload.reason } : {}),
      },
    );

    if (profile.accountId) {
      await this.referralRepository.updateInfluencerAccount(
        String(profile.accountId),
        {
          // Pending referral profiles must still be able to access onboarding.
          $set: {
            accountStatus: ["active", "pending"].includes(payload.status)
              ? "active"
              : payload.status,
          },
          $inc: { sessionVersion: 1 },
        },
      );
    }

    if (["suspended", "rejected", "pending"].includes(payload.status)) {
      await this.referralRepository.updateReferralCodesByInfluencer(
        this.getRecordId(profile),
        { status: "suspended" },
      );
    } else if (payload.status === "active") {
      await this.referralRepository.updateReferralCodesByInfluencer(
        this.getRecordId(profile),
        { status: "active" },
      );
    }

    return this.enrichInfluencer(profile);
  }

  async updateInfluencerProfileByAdmin(influencerId, payload = {}) {
    const profile =
      await this.referralRepository.getInfluencerProfileById(influencerId);
    if (!profile) throw new AppError("Referral partner not found", 404);

    const accountId = profile.accountId || profile.userId;
    const account =
      await this.referralRepository.getInfluencerAccountById(accountId);
    if (!account) throw new AppError("Influencer account not found", 404);

    const current = this.toPlainObject(account);
    const nextEmail = String(payload.email || "")
      .trim()
      .toLowerCase();
    if (
      nextEmail !==
      String(current.email || "")
        .trim()
        .toLowerCase()
    ) {
      const duplicate =
        await this.referralRepository.findInfluencerAccountByEmail(nextEmail);
      if (duplicate && String(duplicate._id) !== String(accountId)) {
        throw new AppError(
          "Email is already used by another referral partner",
          409,
        );
      }
    }

    const nextProfile = {
      ...(current.profile || {}),
      firstName: payload.firstName,
      lastName: payload.lastName || "",
    };
    const update = {
      ...(valuesEqual(nextProfile, current.profile || {})
        ? {}
        : { profile: nextProfile }),
      ...(nextEmail ===
      String(current.email || "")
        .trim()
        .toLowerCase()
        ? {}
        : { email: nextEmail }),
      ...(String(payload.phone || "") === String(current.phone || "")
        ? {}
        : { phone: payload.phone || null }),
    };

    let updatedAccount = current;
    if (Object.keys(update).length) {
      updatedAccount = this.toPlainObject(
        await this.referralRepository.updateInfluencerAccount(accountId, {
          $set: update,
        }),
      );
    }

    // Admin profile corrections never restart KYC/bank approval.
    return {
      ...this.toPlainObject(profile),
      user: {
        id: String(updatedAccount._id || accountId),
        email: updatedAccount.email || null,
        phone: updatedAccount.phone || null,
        profile: updatedAccount.profile || {},
      },
    };
  }

  async updateInfluencerChildPermission(influencerId, payload = {}) {
    const influencer = await this.getInfluencerOrThrow(influencerId);
    if (payload.canCreateChildren === true) {
      this.assertVerificationApproved(influencer, "create brand associates");
      if (influencer.status !== "active") {
        throw new AppError(
          "Referral partner must be active before child creation is enabled",
          409,
        );
      }
    }
    const profile = await this.referralRepository.updateInfluencerProfile(
      this.getRecordId(influencer),
      {
        canCreateChildren: payload.canCreateChildren === true,
        "metadata.childPermissionUpdatedAt": new Date().toISOString(),
        "metadata.childPermissionReason": payload.reason || null,
      },
    );
    const withInvite = await this.ensureChildRegistrationCode(profile);
    return {
      ...(await this.enrichInfluencer(withInvite)),
      childRegistration: await this.buildChildRegistrationInvite(withInvite),
    };
  }

  async reviewInfluencerVerification(influencerId, payload = {}, actor = {}) {
    const influencer = await this.getInfluencerOrThrow(influencerId);
    const current = this.toPlainObject(influencer);
    const section = payload.section;
    const statusField = section === "kyc" ? "kycStatus" : "payoutProfileStatus";
    const submittedStatus = current[statusField] || "not_submitted";
    if (
      !["submitted", "under_review", "rejected", "verified"].includes(
        submittedStatus,
      )
    ) {
      throw new AppError(
        section === "kyc"
          ? "KYC documents have not been submitted"
          : "Bank details have not been submitted",
        409,
      );
    }

    const nextKycStatus =
      section === "kyc" ? payload.decision : current.kycStatus;
    const nextBankStatus =
      section === "bank" ? payload.decision : current.payoutProfileStatus;
    const fullyApproved =
      nextKycStatus === "verified" && nextBankStatus === "verified";
    const rejected =
      nextKycStatus === "rejected" || nextBankStatus === "rejected";
    const readyForReview =
      ["submitted", "verified"].includes(nextKycStatus) &&
      ["submitted", "verified"].includes(nextBankStatus);
    const reviewKey = section === "kyc" ? "kycReview" : "bankReview";
    const requestedChildPermission =
      current.metadata?.requestedCanCreateChildren === true;
    const profile = await this.referralRepository.updateInfluencerProfile(
      influencerId,
      {
        [statusField]: payload.decision,
        onboardingStatus: fullyApproved
          ? "approved"
          : rejected
            ? "rejected"
            : readyForReview
              ? "pending_admin_approval"
              : "pending_kyc",
        status: fullyApproved ? "active" : rejected ? "rejected" : "pending",
        canCreateChildren:
          fullyApproved && current.influencerType === "parent"
            ? requestedChildPermission
            : false,
        [`metadata.${reviewKey}`]: {
          decision: payload.decision,
          reason: payload.reason || null,
          reviewedBy: actor.userId || null,
          reviewedAt: new Date().toISOString(),
        },
      },
    );

    if (profile.accountId) {
      await this.referralRepository.updateInfluencerAccount(
        String(profile.accountId),
        {
          // Keep onboarding accounts able to sign in and correct rejected data.
          $set: { accountStatus: "active" },
          $inc: { sessionVersion: 1 },
        },
      );
    }
    await this.referralRepository.updateReferralCodesByInfluencer(
      influencerId,
      {
        status: fullyApproved ? "active" : "suspended",
      },
    );
    return this.enrichInfluencer(profile);
  }

  async promoteInfluencer(influencerId, payload = {}) {
    const influencer = await this.getInfluencerOrThrow(influencerId);
    this.assertVerificationApproved(influencer, "promote this partner");
    const parentId = influencer.parentInfluencerId || null;
    const profile = await this.referralRepository.updateInfluencerProfile(
      this.getRecordId(influencer),
      {
        influencerType: "parent",
        canCreateChildren: payload.canCreateChildren ?? true,
        originalParentInfluencerId:
          influencer.originalParentInfluencerId || parentId,
        promotedAt: payload.promotedAt || new Date(),
        status: "active",
        ...(payload.note ? { "metadata.promotionNote": payload.note } : {}),
      },
    );

    await this.ensureDefaultCode(profile, {}, payload);
    return this.enrichInfluencer(profile);
  }

  async listReferralCodes(query = {}) {
    const result = await this.referralRepository.listReferralCodes({
      ...query,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    });
    return {
      items: result.items.map((item) => this.toPlainObject(item)),
      total: result.total,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    };
  }

  async createReferralCode(payload = {}, actor = {}) {
    const influencer = await this.getInfluencerOrThrow(payload.influencerId);
    this.assertVerificationApproved(influencer, "create a referral code");
    if (influencer.status !== "active") {
      throw new AppError(
        "Influencer must be active before creating a code",
        400,
      );
    }

    const code = payload.code
      ? await this.validateConfiguredCode(payload.code)
      : await this.makeUniqueCode(payload.influencerId);
    if (!code) throw new AppError("Influencer code is required", 400);

    const existing = await this.referralRepository.getReferralCodeByCode(code);
    if (existing) {
      throw new AppError("Influencer code already exists", 409);
    }
    const existingCustomerSignupCode =
      await this.referralRepository.findReferrerByCode(code);
    if (existingCustomerSignupCode) {
      throw new AppError(
        "Influencer code conflicts with a customer signup referral code",
        409,
      );
    }

    const influencerCode = await this.referralRepository.createReferralCode({
      influencerId: this.getRecordId(influencer),
      accountId: influencer.accountId || null,
      userId: influencer.userId || null,
      code,
      status: payload.status || "active",
      startsAt: payload.startsAt || null,
      expiresAt: payload.expiresAt || null,
      usageLimit: payload.usageLimit || null,
      createdBy: actor?.userId || null,
      metadata: payload.metadata || {},
    });
    return influencerCode;
  }

  async updateReferralCode(codeId, payload = {}) {
    const existing = await this.referralRepository.getReferralCodeById(codeId);
    if (!existing) {
      throw new AppError("Influencer code not found", 404);
    }

    const update = { ...payload };
    delete update.codeId;
    if (update.status === "active") {
      const influencer = await this.getInfluencerOrThrow(existing.influencerId);
      this.assertInfluencerOperational(influencer, "activate a referral code");
    }
    if (update.code) {
      update.code = this.normalizeCode(update.code);
      const duplicate = await this.referralRepository.getReferralCodeByCode(
        update.code,
      );
      if (
        duplicate &&
        this.getRecordId(duplicate) !== this.getRecordId(existing)
      ) {
        throw new AppError("Influencer code already exists", 409);
      }
      const duplicateCustomerSignupCode =
        await this.referralRepository.findReferrerByCode(update.code);
      if (duplicateCustomerSignupCode) {
        throw new AppError(
          "Influencer code conflicts with a customer signup referral code",
          409,
        );
      }
    }

    const updated = await this.referralRepository.updateReferralCode(
      codeId,
      update,
    );
    return updated;
  }

  calculateReferralPool(rule = {}, eligibleAmount = 0) {
    const amount = Math.max(0, Number(eligibleAmount || 0));
    const uncappedPool =
      rule.distributionType === "fixed_amount"
        ? Number(rule.referralPoolAmount || 0)
        : (amount * Number(rule.referralPoolPercent || 0)) / 100;
    const maximumPool = Number(rule.maximumReferralPoolAmount || 0);
    const cappedPool =
      maximumPool > 0 ? Math.min(uncappedPool, maximumPool) : uncappedPool;
    return Number(Math.min(Math.max(cappedPool, 0), amount).toFixed(2));
  }

  validateDistributionShares(shares = {}) {
    const total =
      Number(shares.customer || 0) +
      Number(shares.codeOwner || 0) +
      Number(shares.parent || 0);
    if (Math.abs(total - 100) > 0.001) {
      throw new AppError(
        "Customer, code owner, and parent distribution must total 100%",
        400,
      );
    }
  }

  async listProductAmounts(query = {}) {
    const result = await this.referralRepository.listProductAmounts({
      ...query,
      active:
        query.active === undefined ? null : String(query.active) === "true",
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    });
    return {
      ...result,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    };
  }

  async upsertProductAmount(payload = {}, actor = {}) {
    const amountType = payload.amountType === "percentage"
      ? "percentage"
      : "fixed_amount";
    const amountValue = Number(payload.amountValue);
    const maximumAmount = Number(payload.maximumAmount ?? 0);
    if (payload.amountValue === "" || payload.amountValue == null ||
        !Number.isFinite(amountValue) || amountValue < 0 ||
        !Number.isFinite(maximumAmount) || maximumAmount < 0) {
      throw new AppError("Pool values must be finite, non-negative numbers", 400);
    }
    if ([amountValue, maximumAmount].some((value) =>
      Math.abs(value * 100 - Math.round(value * 100)) > 0.000001)) {
      throw new AppError("Pool values must have at most two decimal places", 400);
    }
    if (amountType === "percentage" && amountValue > 100) {
      throw new AppError("Pool percentage must be between 0 and 100", 400);
    }
    const product = await this.referralRepository.getProductForPool(payload.productId);
    if (!product) throw new AppError("Product not found", 404);
    const variants = (product.variants || []).filter((variant) => variant.status !== "inactive");
    const sources = product.variants?.length ? variants : [product];
    const prices = sources.map((source) => {
      const value = source.salePrice === "" || source.salePrice == null
        ? source.price : source.salePrice;
      return value === "" || value == null ? NaN : Number(value);
    });
    if (payload.active !== false && (!prices.length || prices.some((price) => !Number.isFinite(price) || price < 0))) {
      throw new AppError("Product must have a valid selling price before activating a pool", 400);
    }
    if (payload.active !== false && amountType === "fixed_amount" && amountValue > Math.min(...prices)) {
      throw new AppError(`Product pool cannot exceed the lowest active variant selling price (₹${Math.min(...prices)})`, 400);
    }
    return this.referralRepository.upsertProductAmount({
      ...payload,
      productId: String(payload.productId),
      amountType,
      amountValue,
      maximumAmount:
        amountType === "percentage" ? Number(payload.maximumAmount || 0) : 0,
      active: payload.active !== false,
      updatedBy: actor.userId || null,
      createdBy: actor.userId || null,
    });
  }

  async deleteProductAmount(configId) {
    const deleted = await this.referralRepository.deleteProductAmount(configId);
    if (!deleted) throw new AppError("Product referral amount not found", 404);
    return deleted;
  }

  async calculateReferralPoolWithProductAmounts(
    items = [],
    rule = {},
    eligibleAmount = 0,
    marketingPolicy = null,
  ) {
    // Referral funding is explicitly product-scoped. An item without an active
    // product amount must never inherit a global percentage/fixed discount.
    if (!items.length) return 0;
    const configs = await this.referralRepository.listProductAmountsForItems(
      items.map((item) => item.productId),
    );
    const configByProduct = new Map(
      configs.map((config) => [String(config.productId), config]),
    );
    const poolsByProduct = new Map();
    for (const item of items) {
      const config = configByProduct.get(String(item.productId));
      if (!config || config.active === false) continue;
      const quantity = Math.max(Number(item.quantity || 1), 1);
      // Use one unit's price for percentage configurations and affordability.
      // Each distinct product contributes once, regardless of quantity or duplicate rows.
      const unitAmount = Math.max(Number(item.lineTotal || 0) / quantity, 0);
      const raw = config.amountType === "percentage"
        ? unitAmount * Number(config.amountValue || 0) / 100
        : Number(config.amountValue || 0);
      // A maximum is meaningful only for a percentage pool. Fixed pools are
      // already an explicit per-product, per-order amount.
      const cap = config.amountType === "percentage"
        ? Number(config.maximumAmount || 0)
        : 0;
      const pool = Math.min(Math.max(cap > 0 ? Math.min(raw, cap) : raw, 0), unitAmount);
      if (Number.isFinite(pool) && pool > 0) {
        const productId = String(item.productId);
        // Multiple selected variants share one product configuration. Use its
        // highest eligible unit pool without counting the same product twice.
        poolsByProduct.set(productId, Math.max(poolsByProduct.get(productId) || 0, pool));
      }
    }
    // Add every eligible product's pool; non-referral products contribute nothing.
    const totalPool = [...poolsByProduct.values()].reduce((sum, pool) => sum + pool, 0);
    return Number(Math.min(totalPool, Math.max(Number(eligibleAmount || 0), 0)).toFixed(2));
  }

  async resolveInfluencerCodeForCheckout(
    codeValue,
    eligibleAmount,
    customerId = null,
    items = [],
    marketingPolicy = null,
  ) {
    const code = await this.referralRepository.getReferralCodeByCode(
      this.normalizeCode(codeValue),
    );
    if (!code) throw new AppError("Invalid influencer code", 400);

    const now = new Date();
    if (code.status === "expired") {
      throw new AppError("Influencer code has expired", 400);
    }
    if (code.status === "suspended") {
      throw new AppError("Influencer code has been suspended", 400);
    }
    if (code.status !== "active") {
      throw new AppError("Influencer code is not active", 400);
    }
    if (code.startsAt && new Date(code.startsAt) > now) {
      throw new AppError("Influencer code is not active yet", 400);
    }
    if (code.expiresAt && new Date(code.expiresAt) < now) {
      throw new AppError("Influencer code has expired", 400);
    }
    if (
      code.usageLimit &&
      Number(code.usageCount || 0) >= Number(code.usageLimit)
    ) {
      throw new AppError("Influencer code usage limit reached", 400);
    }
    if (
      customerId &&
      code.userId &&
      String(code.userId) === String(customerId)
    ) {
      throw new AppError("You cannot use your own influencer code", 400);
    }

    const influencer = await this.getInfluencerOrThrow(code.influencerId);
    this.assertVerificationApproved(influencer, "use this referral code");
    if (influencer.status !== "active") {
      throw new AppError("Influencer code is not active", 400);
    }

    const rule = await this.referralRepository.getActiveCommissionRule();
    if (!rule) throw new AppError("Referral commerce is not configured", 400);
    if (
      (rule.effectiveFrom && new Date(rule.effectiveFrom) > now) ||
      (rule.effectiveTo && new Date(rule.effectiveTo) < now)
    ) {
      throw new AppError("Referral commerce is not currently active", 400);
    }
    if (Number(eligibleAmount || 0) < Number(rule.minOrderAmount || 0)) {
      throw new AppError(
        "Order does not meet the influencer code minimum amount",
        400,
      );
    }

    const configuredShares = {
      customer: rule.customerSharePercent,
      codeOwner: rule.childSharePercent,
      parent: rule.parentSharePercent,
    };
    this.validateDistributionShares(configuredShares);
    const codeOwnerPartnerType =
      influencer.influencerType === "parent" ? "growth_partner" : "brand_associate";
    // Distribution follows the recipient's role in this referral, not their
    // account type: the owner always receives the configured owner share.
    const codeOwnerSharePercent = Number(rule.childSharePercent || 0);
    const directParentSharePercent = influencer.parentInfluencerId
      ? Number(rule.parentSharePercent || 0)
      : 0;
    const referralPoolAmount =
      await this.calculateReferralPoolWithProductAmounts(
        items,
        rule,
        eligibleAmount,
        marketingPolicy,
      );
    if (referralPoolAmount <= 0) {
      throw new AppError(
        "This influencer code is not applicable to the products in your order",
        400,
      );
    }
    const customerDiscountAmount = Number(
      ((referralPoolAmount * Number(configuredShares.customer || 0)) / 100).toFixed(2),
    );
    return {
      codeId: this.getRecordId(code),
      code: code.code,
      influencerId: this.getRecordId(influencer),
      influencerAccountId: influencer.accountId
        ? String(influencer.accountId)
        : null,
      influencerUserId: influencer.userId ? String(influencer.userId) : null,
      parentInfluencerId: influencer.parentInfluencerId || null,
      overrideInfluencerId: influencer.originalParentInfluencerId || null,
      codeOwnerPartnerType,
      codeOwnerSharePercent,
      directParentSharePercent,
      eligibleAmount: Number(Number(eligibleAmount || 0).toFixed(2)),
      referralPoolAmount,
      customerDiscountAmount,
      codeOwnerAmount: Number(
        ((referralPoolAmount * codeOwnerSharePercent) / 100).toFixed(2),
      ),
      parentAmount: Number(
        ((referralPoolAmount * directParentSharePercent) / 100).toFixed(2),
      ),
      rule: this.toPlainObject(rule),
    };
  }

  async recordInfluencerReferralOrder(payload = {}) {
    const existing = await this.referralRepository.getReferralOrderByOrderId(
      payload.orderId,
    );
    if (existing) return existing;

    const context = payload.referralContext;
    if (!context?.codeId) return null;
    // Defense in depth: never persist empty referral orders when none of the
    // purchased products has a positive referral amount configured.
    if (Number(context.referralPoolAmount || 0) <= 0) return null;
    const rule = context.rule || {};
    const hasPositiveInfluencerAllocation = [
      context.codeOwnerAmount,
      context.parentAmount,
    ].some((amount) => Number(amount || 0) > 0);
    if (!hasPositiveInfluencerAllocation) return null;
    const referralOrder = await this.referralRepository.createReferralOrder({
      orderId: String(payload.orderId),
      customerId: String(payload.customerId),
      influencerCodeId: context.codeId,
      referralCodeId: context.codeId,
      code: context.code,
      codeOwnerInfluencerId: context.influencerId,
      directParentInfluencerId: context.parentInfluencerId || null,
      overrideInfluencerId: context.overrideInfluencerId || null,
      eligibleAmount: Number(context.eligibleAmount || 0),
      discountAmount: Number(context.customerDiscountAmount || 0),
      status: "pending",
      orderStatus: payload.orderStatus || "pending_payment",
      paymentStatus: payload.paymentStatus || "initiated",
      metadata: {
        referralPoolAmount: Number(context.referralPoolAmount || 0),
        codeOwnerPartnerType: context.codeOwnerPartnerType || "brand_associate",
        undistributedBrandAssociateAmount: 0,
        undistributedParentAmount: context.parentInfluencerId
          ? 0
          : Number(((Number(context.referralPoolAmount || 0) * Number(rule.parentSharePercent || 0)) / 100).toFixed(2)),
        missingParentPolicy: context.parentInfluencerId
          ? "allocated_to_parent"
          : "retain_by_funding_source",
        commissionRuleId: this.getRecordId(rule),
        ruleSnapshot: rule,
      },
    });

    const referralOrderId = this.getRecordId(referralOrder);
    const coinValue = Math.max(Number(rule.coinValue || 1), 0.000001);
    const allocations = [
      {
        influencerId: context.influencerId,
        commissionType: "code_owner_base",
        sharePercent: Number(
          context.codeOwnerSharePercent ?? rule.childSharePercent ?? 0,
        ),
        shareAmount: context.codeOwnerAmount,
        recipientPartnerType:
          context.codeOwnerPartnerType || "brand_associate",
      },
      {
        influencerId: context.parentInfluencerId,
        commissionType: "direct_parent",
        sharePercent: Number(rule.parentSharePercent || 0),
        shareAmount: context.parentAmount,
        recipientPartnerType: "growth_partner",
      },
    ].filter(
      (allocation) => allocation.influencerId && allocation.sharePercent > 0,
    );

    for (const allocation of allocations) {
      const shareAmount =
        allocation.shareAmount === null || allocation.shareAmount === undefined
          ? (Number(context.referralPoolAmount || 0) *
              allocation.sharePercent) /
            100
          : Number(allocation.shareAmount || 0);
      const coins = Number((shareAmount / coinValue).toFixed(2));
      if (coins <= 0) continue;
      await this.referralRepository.createCommissionLedger({
        referralOrderId,
        orderId: String(payload.orderId),
        influencerId: String(allocation.influencerId),
        commissionType: allocation.commissionType,
        basisAmount: Number(context.eligibleAmount || 0),
        percent: allocation.sharePercent,
        amount: coins,
        status: "locked",
        // Order commission release is governed by fulfillment and the
        // purchased return window, not by an additional referral delay.
        releaseAt: null,
        metadata: {
          code: context.code,
          referralPoolAmount: Number(context.referralPoolAmount || 0),
          shareAmount: Number(shareAmount.toFixed(2)),
          coinValue,
          recipientPartnerType: allocation.recipientPartnerType,
        },
      });
      await this.referralRepository.updateWallet(allocation.influencerId, {
        $inc: { pendingBalance: coins },
      });

      const recipient = await this.resolveInfluencerNotificationRecipient(
        allocation.influencerId,
      );
      if (recipient.userId || recipient.email) {
        await eventPublisher.publish(
          makeEvent(
            DOMAIN_EVENTS.REFERRAL_REWARDED_V1,
            {
              growthPartnerUserId: recipient.userId,
              recipientEmail: recipient.email,
              partnerName: recipient.name,
              influencerId: String(allocation.influencerId),
              commissionType: allocation.commissionType,
              referralOrderId,
              orderId: String(payload.orderId),
              orderNumber: payload.orderNumber || payload.order_number || "",
              referralCode: context.code,
              rewardAmount: Number(shareAmount.toFixed(2)),
              rewardCoins: coins,
              eligibleAmount: Number(context.eligibleAmount || 0),
              status: "pending",
            },
            {
              source: "referral-order-module",
              aggregateId: referralOrderId,
            },
          ),
        );
      }
    }

    await this.referralRepository.incrementReferralCodeUsage(context.codeId);
    return referralOrder;
  }

  async resolveInfluencerNotificationRecipient(influencerId) {
    if (!influencerId) return {};
    const profile = await this.referralRepository
      .getInfluencerProfileById(influencerId)
      .catch(() => null);
    if (!profile) return {};
    const plainProfile = this.toPlainObject(profile);

    if (plainProfile.userId) {
      const user = await this.referralRepository
        .getUserById(plainProfile.userId)
        .catch(() => null);
      const plainUser = this.toPlainObject(user);
      return {
        userId: String(plainProfile.userId),
        email: plainUser?.email || "",
        name: this.displayNameFromProfile(plainUser?.profile, plainUser?.email),
      };
    }

    if (plainProfile.accountId) {
      const account = await this.referralRepository
        .getInfluencerAccountById(plainProfile.accountId)
        .catch(() => null);
      const plainAccount = this.toPlainObject(account);
      return {
        email: plainAccount?.email || "",
        name: this.displayNameFromProfile(
          plainAccount?.profile,
          plainAccount?.email,
        ),
      };
    }

    return {};
  }

  async syncInfluencerReferralOrderStatus(
    orderId,
    orderStatus,
    paymentStatus = null,
  ) {
    const referralOrder =
      await this.referralRepository.getReferralOrderByOrderId(orderId);
    if (!referralOrder) return null;

    const cancelled = [
      "cancelled",
      "payment_failed",
      "returned",
      "refunded",
    ].includes(orderStatus);
    const completed = orderStatus === "fulfilled";
    const nextReferralStatus = cancelled
      ? ["returned", "refunded"].includes(orderStatus)
        ? "refunded"
        : "cancelled"
      : completed
        ? "completed"
        : referralOrder.status;
    const ledgers =
      await this.referralRepository.listCommissionLedgerByReferralOrder(
        this.getRecordId(referralOrder),
      );

    for (const ledger of ledgers) {
      if (cancelled && !["reversed", "expired"].includes(ledger.status)) {
        const balanceField =
          ledger.status === "paid"
            ? "paidBalance"
            : ["available", "payout_requested"].includes(ledger.status)
              ? "availableBalance"
              : "pendingBalance";
        await this.referralRepository.updateWallet(ledger.influencerId, {
          $inc: {
            [balanceField]: -Number(ledger.amount || 0),
            reversedBalance: Number(ledger.amount || 0),
          },
        });
        await this.referralRepository.updateCommissionLedgerEntry(
          this.getRecordId(ledger),
          {
            status: "reversed",
            reversedAt: new Date(),
          },
        );
      } else if (
        completed &&
        ["pending", "locked"].includes(ledger.status) &&
        (await this.isReferralOrderEligibleForRelease(orderId))
      ) {
        const claimed =
          await this.referralRepository.claimCommissionAsAvailable(
            this.getRecordId(ledger),
          );
        if (!claimed) continue;
        await this.referralRepository.updateWallet(claimed.influencerId, {
          $inc: {
            pendingBalance: -Number(claimed.amount || 0),
            availableBalance: Number(claimed.amount || 0),
          },
        });
      }
    }

    return this.referralRepository.updateReferralOrderByOrderId(orderId, {
      status: nextReferralStatus,
      orderStatus,
      ...(paymentStatus ? { paymentStatus } : {}),
      ...(completed ? { completedAt: new Date() } : {}),
    });
  }

  async reconcileInfluencerReferralOrderStatuses(limit = 500) {
    const pending = await this.referralRepository.listReferralOrders({
      status: "pending",
      page: 1,
      limit: Math.min(Math.max(Number(limit || 500), 1), 1000),
    });
    const referralOrders = pending.items || [];
    if (!referralOrders.length) {
      return { checked: 0, updated: 0, failed: [] };
    }

    const orderIds = referralOrders.map((entry) => String(entry.orderId));
    const orders = await knex("orders")
      .whereIn("id", orderIds)
      .select("id", "status", "payment_status");
    const terminalStatuses = new Set([
      "fulfilled",
      "cancelled",
      "payment_failed",
      "returned",
      "refunded",
    ]);
    const results = { checked: referralOrders.length, updated: 0, failed: [] };

    for (const order of orders) {
      const orderStatus = String(order.status || "").toLowerCase();
      if (!terminalStatuses.has(orderStatus)) continue;
      try {
        await this.syncInfluencerReferralOrderStatus(
          order.id,
          orderStatus,
          order.payment_status || null,
        );
        results.updated += 1;
      } catch (error) {
        results.failed.push({
          orderId: String(order.id),
          reason: error?.message || "referral_status_sync_failed",
        });
      }
    }

    return results;
  }

  async releaseMaturedInfluencerCoins(influencerId) {
    const matured = await this.referralRepository.listMaturedCommissionLedger(
      influencerId,
      new Date(),
    );
    let releasedCoins = 0;
    for (const entry of matured) {
      if (!(await this.isReferralOrderEligibleForRelease(entry.orderId)))
        continue;
      const claimed = await this.referralRepository.claimCommissionAsAvailable(
        this.getRecordId(entry),
      );
      if (!claimed) continue;
      const amount = Number(claimed.amount || 0);
      await this.referralRepository.updateWallet(influencerId, {
        $inc: { pendingBalance: -amount, availableBalance: amount },
      });
      releasedCoins += amount;
    }
    return this.roundCoins(releasedCoins);
  }

  async releaseAllMaturedInfluencerCoins(limit = 500) {
    const matured =
      await this.referralRepository.listMaturedCommissionLedgerEntries(
        new Date(),
        limit,
      );
    let releasedCoins = 0;
    let releasedEntries = 0;
    const skippedOrderIds = new Set();

    for (const entry of matured) {
      const orderId = String(entry.orderId || "");
      if (skippedOrderIds.has(orderId)) continue;
      if (!(await this.isReferralOrderEligibleForRelease(orderId))) {
        skippedOrderIds.add(orderId);
        continue;
      }
      const claimed = await this.referralRepository.claimCommissionAsAvailable(
        this.getRecordId(entry),
      );
      if (!claimed) continue;
      const amount = Number(claimed.amount || 0);
      await this.referralRepository.updateWallet(claimed.influencerId, {
        $inc: { pendingBalance: -amount, availableBalance: amount },
      });
      releasedCoins += amount;
      releasedEntries += 1;
    }

    return {
      checked: matured.length,
      releasedEntries,
      releasedCoins: this.roundCoins(releasedCoins),
    };
  }

  async isReferralOrderEligibleForRelease(orderId, now = new Date()) {
    if (!orderId) return false;
    const order = await knex("orders")
      .where("id", String(orderId))
      .select(
        "id",
        "status",
        "payment_status",
        "return_eligible_until",
        "fulfillment_eligible_at",
      )
      .first();
    if (!order || String(order.status).toLowerCase() !== "fulfilled")
      return false;
    // A partially refunded order is not fully settled. Keeping its commission
    // locked prevents the full order commission from being released when only
    // part of the merchandise remains eligible.
    if (
      !["captured", "paid"].includes(
        String(order.payment_status || "").toLowerCase(),
      )
    ) {
      return false;
    }
    const eligibleAt =
      order.return_eligible_until || order.fulfillment_eligible_at;
    if (eligibleAt && new Date(eligibleAt) > now) return false;

    const openReturn = await ReturnModel.exists({
      orderId: String(orderId),
      status: {
        $nin: [
          "rejected",
          "refunded",
          "replaced",
          "closed",
          "qc_failure_upheld",
        ],
      },
    });
    return !openReturn;
  }

  async enrichOrderNumbers(items = []) {
    const ids = [...new Set(items.map((item) => item.orderId)
      .filter((id) => id && !String(id).startsWith("bonus:")).map(String))];
    if (!ids.length) return items;
    const orders = await knex("orders").whereIn("id", ids).select("id", "order_number");
    const numbers = new Map(orders.map((order) => [String(order.id), order.order_number]));
    return items.map((item) => ({
      ...item,
      orderNumber: numbers.get(String(item.orderId)) || item.orderNumber || item.metadata?.orderNumber || null,
    }));
  }

  async listReferralOrders(query = {}) {
    const result = await this.referralRepository.listReferralOrders({
      ...query,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    });
    const customerIds = result.items
      .map((item) => item.customerId)
      .filter(Boolean);
    const customers = await this.referralRepository.listUsersByIds(customerIds);
    const customersById = new Map(
      customers.map((customer) => [
        this.getRecordId(customer),
        this.toPlainObject(customer),
      ]),
    );

    return {
      items: await this.enrichOrderNumbers(result.items.map((item) => {
        const order = this.toPlainObject(item);
        const customer = customersById.get(String(order.customerId)) || {};
        const profile = customer.profile || {};
        const customerName = [profile.firstName, profile.lastName]
          .map((value) => String(value || "").trim())
          .filter(Boolean)
          .join(" ");
        const customerEmail = customer.email || "";

        return {
          ...order,
          customerName: customerName || customerEmail || "",
          customerEmail,
          customer: {
            id: String(order.customerId || ""),
            name: customerName || "",
            email: customerEmail,
          },
        };
      })),
      total: result.total,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    };
  }

  async listReferralCommissions(query = {}) {
    const result = await this.referralRepository.listCommissionLedger({
      ...query,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    });
    return {
      items: await this.enrichOrderNumbers(result.items.map((item) => this.toPlainObject(item))),
      total: result.total,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    };
  }

  async listPayouts(query = {}) {
    const result = await this.referralRepository.listPayoutRequests({
      ...query,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    });
    return {
      items: result.items.map((item) => this.toPlainObject(item)),
      total: result.total,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    };
  }

  async approvePayout(payoutId, payload = {}, actor = {}) {
    const payout = await this.referralRepository.getPayoutRequestById(payoutId);
    if (!payout) throw new AppError("Payout request not found", 404);
    if (payout.status !== "pending") {
      throw new AppError("Only pending payouts can be approved", 400);
    }

    if (payout.reservationStatus !== "reserved") {
      throw new AppError("Payout funds are not reserved", 409);
    }

    return this.referralRepository.updatePayoutRequest(payoutId, {
      status: "approved",
      approvedAt: new Date(),
      approvedBy: actor.userId || null,
      adminNote: payload.adminNote || payout.adminNote || null,
    });
  }

  async rejectPayout(payoutId, payload = {}, actor = {}) {
    const payout = await this.referralRepository.getPayoutRequestById(payoutId);
    if (!payout) throw new AppError("Payout request not found", 404);
    if (["paid", "rejected", "cancelled"].includes(payout.status)) {
      throw new AppError("This payout can no longer be rejected", 400);
    }

    if (payout.reservationStatus === "reserved") {
      const claimed = await this.referralRepository.transitionPayoutReservation(
        payoutId,
        "reserved",
        "released",
      );
      if (!claimed)
        throw new AppError("Payout reservation was already processed", 409);
      const wallet = await this.referralRepository.releaseReservedWalletBalance(
        payout.influencerId,
        payout.amount,
      );
      if (!wallet) {
        await this.referralRepository.transitionPayoutReservation(
          payoutId,
          "released",
          "reserved",
        );
        throw new AppError("Reserved wallet balance is inconsistent", 409);
      }
    }

    return this.referralRepository.updatePayoutRequest(payoutId, {
      status: "rejected",
      rejectedAt: new Date(),
      rejectedBy: actor.userId || null,
      adminNote: payload.adminNote || payload.reason || null,
    });
  }

  async markPayoutPaid(payoutId, payload = {}, actor = {}) {
    const payout = await this.referralRepository.getPayoutRequestById(payoutId);
    if (!payout) throw new AppError("Payout request not found", 404);
    if (!["approved", "processing"].includes(payout.status)) {
      throw new AppError(
        "Only approved or processing payouts can be marked paid",
        400,
      );
    }

    const transactionReference = String(
      payload.transactionReference || "",
    ).trim();
    if (!transactionReference) {
      throw new AppError("Bank/UPI transaction reference is required", 400);
    }
    const paymentProofUrl = String(payload.paymentProofUrl || "").trim();
    if (!paymentProofUrl) {
      throw new AppError("Payment proof is required", 400);
    }
    const claimed = await this.referralRepository.transitionPayoutReservation(
      payoutId,
      "reserved",
      "settled",
    );
    if (!claimed)
      throw new AppError("Payout reservation was already processed", 409);
    const wallet = await this.referralRepository.settleReservedWalletBalance(
      payout.influencerId,
      payout.amount,
    );
    if (!wallet) {
      await this.referralRepository.transitionPayoutReservation(
        payoutId,
        "settled",
        "reserved",
      );
      throw new AppError("Reserved wallet balance is inconsistent", 409);
    }

    return this.referralRepository.updatePayoutRequest(payoutId, {
      status: "paid",
      paidAt: payload.paidAt || new Date(),
      paidBy: actor.userId || null,
      paidAmount: Number(
        payout.currencyAmount ??
          Number(payout.coinAmount ?? payout.amount) *
            Number(payout.coinValue || 1),
      ),
      transactionReference,
      paymentProofUrl,
      adminNote: payload.adminNote || payout.adminNote || null,
    });
  }

  async getCommissionRules(query = {}) {
    let current = await this.referralRepository.getActiveCommissionRule();
    if (!current) {
      current = await this.referralRepository.createCommissionRule({
        active: true,
        effectiveFrom: new Date(),
      });
    }
    const history = await this.referralRepository.listCommissionRules({
      active:
        query.active === undefined
          ? null
          : String(query.active).toLowerCase() === "true",
      page: Number(query.page || 1),
      limit: Number(query.limit || 20),
    });

    return {
      current: this.toPlainObject(current),
      history: history.items.map((item) => this.toPlainObject(item)),
      total: history.total,
    };
  }

  validateCommissionRule(rule = {}) {
    const shares = [
      Number(rule.customerSharePercent || 0),
      Number(rule.childSharePercent || 0),
      Number(rule.parentSharePercent || 0),
    ];
    const shareTotal = Number(
      shares.reduce((sum, value) => sum + value, 0).toFixed(2),
    );
    if (shareTotal !== 100) {
      throw new AppError(
        "Customer, child, and parent distribution shares must total 100%",
        400,
      );
    }
    if (
      rule.distributionType === "fixed_amount" &&
      Number(rule.referralPoolAmount || 0) <= 0
    ) {
      throw new AppError(
        "Fixed amount distribution requires a referral pool amount",
        400,
      );
    }
    if (
      rule.distributionType === "percentage" &&
      Number(rule.referralPoolPercent || 0) <= 0
    ) {
      throw new AppError(
        "Percentage distribution requires a referral pool percent",
        400,
      );
    }
  }

  async upsertCommissionRules(payload = {}) {
    const current = await this.referralRepository.getActiveCommissionRule();
    const currentPlain = current ? this.toPlainObject(current) : {};
    const ignoredKeys = [
      "_id",
      "id",
      "createdAt",
      "updatedAt",
      "__v",
      "customerDiscountPercent",
      "codeOwnerBasePercent",
      "directParentPercent",
      "lifetimeOverridePercent",
      "yearlyPromotionThreshold",
      "overrideMode",
      "overrideScope",
      "couponStackAllowed",
      "maxDiscountAmount",
      "monthlyBonusTiers",
    ];
    const base = Object.entries(currentPlain).reduce(
      (acc, [key, value]) => {
        if (!ignoredKeys.includes(key)) acc[key] = value;
        return acc;
      },
      {
        distributionType: "percentage",
        referralPoolAmount: 0,
        referralPoolPercent: 10,
        maximumReferralPoolAmount: 0,
        coinValue: 1,
        coinExpiryDays: 365,
        coinUsage: "wallet",
        customerSharePercent: 50,
        childSharePercent: 30,
        parentSharePercent: 20,
        withdrawalKycRequired: true,
        withdrawalApprovalMode: "manual",
        withdrawalMethods: ["upi", "bank", "manual"],
        referralCodePrefix: "SAM",
        referralCodeRandomLength: 4,
        referralCodeCharacterSet: "numeric",
      },
    );
    const nextRule = {
      ...base,
      ...payload,
      active: payload.active ?? true,
      effectiveFrom: payload.effectiveFrom || new Date(),
      effectiveTo: payload.effectiveTo || null,
    };
    this.validateCommissionRule(nextRule);

    return this.referralRepository.createCommissionRule(nextRule);
  }

  startOfUtcDay(date = new Date()) {
    const value = new Date(date);
    return new Date(
      Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()),
    );
  }

  addDays(date, days = 0) {
    const value = new Date(date);
    value.setUTCDate(value.getUTCDate() + Number(days || 0));
    return value;
  }

  getPeriodWindow(period = "monthly", referenceDate = new Date(), rule = {}) {
    const now = new Date(referenceDate);
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();

    if (period === "custom") {
      const start = rule.customStartAt
        ? this.startOfUtcDay(rule.customStartAt)
        : this.getPeriodWindow(rule.resetCycle || "monthly", referenceDate)
            .periodStart;
      const end = rule.customEndAt
        ? this.addDays(this.startOfUtcDay(rule.customEndAt), 1)
        : this.getPeriodWindow(rule.resetCycle || "monthly", referenceDate)
            .periodEnd;
      return {
        periodStart: start,
        periodEnd: end,
        cycleKey: `${start.toISOString().slice(0, 10)}_${this.addDays(end, -1)
          .toISOString()
          .slice(0, 10)}`,
      };
    }

    if (period === "quarterly") {
      const quarterStartMonth = Math.floor(month / 3) * 3;
      const periodStart = new Date(Date.UTC(year, quarterStartMonth, 1));
      const periodEnd = new Date(Date.UTC(year, quarterStartMonth + 3, 1));
      return {
        periodStart,
        periodEnd,
        cycleKey: `${year}-Q${Math.floor(month / 3) + 1}`,
      };
    }

    if (period === "yearly") {
      return {
        periodStart: new Date(Date.UTC(year, 0, 1)),
        periodEnd: new Date(Date.UTC(year + 1, 0, 1)),
        cycleKey: `${year}`,
      };
    }

    return {
      periodStart: new Date(Date.UTC(year, month, 1)),
      periodEnd: new Date(Date.UTC(year, month + 1, 1)),
      cycleKey: `${year}-${String(month + 1).padStart(2, "0")}`,
    };
  }

  isInfluencerEligibleForBonusRule(profile = {}, rule = {}) {
    if (profile.status !== "active") return false;
    if (rule.applyTo === "parent") {
      return (
        profile.influencerType === "parent" ||
        profile.canCreateChildren === true
      );
    }
    if (rule.applyTo === "child") return profile.influencerType === "child";
    return true;
  }

  async getPerformanceInfluencerIds(profile = {}, rule = {}) {
    const influencerId = this.getRecordId(profile);
    if (rule.applyTo !== "parent" || rule.targetType === "active_children") {
      return [influencerId];
    }
    const children = await this.referralRepository.listDirectChildren(
      influencerId,
      {
        status: "active",
        page: 1,
        limit: 1000,
      },
    );
    return [
      influencerId,
      ...children.items.map((child) => this.getRecordId(child)).filter(Boolean),
    ];
  }

  async getBonusProgressForInfluencer(
    profile = {},
    rule = {},
    periodWindow = {},
  ) {
    const influencerId = this.getRecordId(profile);
    if (rule.targetType === "active_children") {
      const children = await this.referralRepository.listDirectChildren(
        influencerId,
        {
          status: "active",
          page: 1,
          limit: 1,
        },
      );
      return {
        achievedValue: Number(children.total || 0),
        relatedOrders: [],
        orderIds: [],
        customerCount: 0,
      };
    }

    const performanceInfluencerIds = await this.getPerformanceInfluencerIds(
      profile,
      rule,
    );
    const performance =
      await this.referralRepository.aggregateReferralPerformance({
        influencerIds: performanceInfluencerIds,
        fromDate: periodWindow.periodStart,
        toDate: periodWindow.periodEnd,
      });

    const achievedValue =
      {
        order_value: performance.orderValue,
        order_count: performance.orderCount,
        customer_count: performance.customerCount,
      }[rule.targetType] || 0;

    return {
      achievedValue: Number(achievedValue || 0),
      relatedOrders: performance.orders || [],
      orderIds: performance.orderIds || [],
      customerCount: performance.customerCount || 0,
    };
  }

  relatedOrdersAreFulfilled(orders = []) {
    if (!orders.length) return false;
    const fulfilledStatuses = new Set(["completed", "fulfilled", "delivered"]);
    return orders.every((order) => {
      const plain = this.toPlainObject(order);
      return (
        fulfilledStatuses.has(String(plain.orderStatus || "").toLowerCase()) ||
        fulfilledStatuses.has(String(plain.status || "").toLowerCase())
      );
    });
  }

  async calculateBonusCoins(rule = {}, influencerId, periodWindow = {}) {
    if (rule.bonusType === "percentage_extra_coins") {
      const earned =
        await this.referralRepository.aggregateLedgerTotalsByInfluencer({
          influencerId,
          fromDate: periodWindow.periodStart,
          toDate: periodWindow.periodEnd,
          excludeTypes: ["performance_bonus", "reversal"],
        });
      return Number(
        (
          (Number(earned.total || 0) * Number(rule.bonusValue || 0)) /
          100
        ).toFixed(2),
      );
    }
    return Number(Number(rule.bonusValue || 0).toFixed(2));
  }

  getBonusReleaseState(rule = {}, periodWindow = {}, progress = {}) {
    const now = new Date();
    if (rule.releaseRule === "instantly_available") {
      return {
        ledgerStatus: "available",
        achievementStatus: "released",
        releaseAt: now,
      };
    }
    if (rule.releaseRule === "locked_until_period_ends") {
      const periodEnded = periodWindow.periodEnd <= now;
      return {
        ledgerStatus: periodEnded ? "available" : "locked",
        achievementStatus: periodEnded ? "released" : "locked",
        releaseAt: periodWindow.periodEnd,
      };
    }
    const fulfilled = this.relatedOrdersAreFulfilled(
      progress.relatedOrders || [],
    );
    return {
      ledgerStatus: fulfilled ? "available" : "locked",
      achievementStatus: fulfilled ? "released" : "locked",
      releaseAt: fulfilled ? now : null,
    };
  }

  async listBonusRules(query = {}) {
    const result = await this.referralRepository.listBonusRules({
      ...query,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    });
    return {
      items: result.items.map((item) => this.toPlainObject(item)),
      total: result.total,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    };
  }

  async createBonusRule(payload = {}, actor = {}) {
    if (
      payload.period === "custom" &&
      (!payload.customStartAt || !payload.customEndAt)
    ) {
      throw new AppError(
        "Custom bonus period requires start and end dates",
        400,
      );
    }
    if (Number(payload.targetValue || 0) <= 0) {
      throw new AppError("Target value must be greater than zero", 400);
    }
    if (Number(payload.bonusValue || 0) <= 0) {
      throw new AppError("Bonus value must be greater than zero", 400);
    }
    return this.referralRepository.createBonusRule({
      ...payload,
      ruleName: String(payload.ruleName || "").trim(),
      createdBy: actor?.userId || null,
    });
  }

  async updateBonusRule(ruleId, payload = {}) {
    const existing = await this.referralRepository.getBonusRuleById(ruleId);
    if (!existing) throw new AppError("Bonus rule not found", 404);
    if (payload.period === "custom" || existing.period === "custom") {
      const start = payload.customStartAt ?? existing.customStartAt;
      const end = payload.customEndAt ?? existing.customEndAt;
      if (!start || !end) {
        throw new AppError(
          "Custom bonus period requires start and end dates",
          400,
        );
      }
    }
    return this.referralRepository.updateBonusRule(ruleId, payload);
  }

  async listBonusAchievements(query = {}) {
    const result = await this.referralRepository.listBonusAchievements({
      ...query,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    });
    return {
      items: result.items.map((item) => this.toPlainObject(item)),
      total: result.total,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    };
  }

  async buildBonusProgressRows(query = {}) {
    const referenceDate = query.referenceDate
      ? new Date(query.referenceDate)
      : new Date();
    const rules = query.ruleId
      ? [await this.referralRepository.getBonusRuleById(query.ruleId)]
      : await this.referralRepository.listActiveBonusRules();
    const activeRules = rules
      .filter(Boolean)
      .filter((rule) => query.includeInactive || rule.status === "active");
    const profiles = query.influencerId
      ? [
          await this.referralRepository.getInfluencerProfileById(
            query.influencerId,
          ),
        ]
      : await this.referralRepository.listAllInfluencerProfiles();
    const candidates = profiles.filter(Boolean);
    const rows = [];

    for (const rule of activeRules) {
      const plainRule = this.toPlainObject(rule);
      const periodWindow = this.getPeriodWindow(
        plainRule.period,
        referenceDate,
        plainRule,
      );
      for (const profile of candidates) {
        const plainProfile = this.toPlainObject(profile);
        if (!this.isInfluencerEligibleForBonusRule(plainProfile, plainRule))
          continue;
        const influencerId = this.getRecordId(plainProfile);
        const progress = await this.getBonusProgressForInfluencer(
          plainProfile,
          plainRule,
          periodWindow,
        );
        const existing = await this.referralRepository.findBonusAchievement(
          this.getRecordId(plainRule),
          influencerId,
          periodWindow.cycleKey,
        );
        rows.push({
          rule: plainRule,
          influencer: {
            id: influencerId,
            accountId: plainProfile.accountId || null,
            userId: plainProfile.userId,
            influencerType: plainProfile.influencerType,
            parentInfluencerId: plainProfile.parentInfluencerId || null,
            level: plainProfile.level || 1,
          },
          cycleKey: periodWindow.cycleKey,
          periodStart: periodWindow.periodStart,
          periodEnd: periodWindow.periodEnd,
          targetValue: Number(plainRule.targetValue || 0),
          achievedValue: progress.achievedValue,
          progressPercent: Number(
            Math.min(
              100,
              (Number(progress.achievedValue || 0) /
                Number(plainRule.targetValue || 1)) *
                100,
            ).toFixed(2),
          ),
          achieved:
            Number(progress.achievedValue || 0) >=
            Number(plainRule.targetValue || 0),
          existingAchievement: existing ? this.toPlainObject(existing) : null,
        });
      }
    }

    return rows;
  }

  async getBonusProgressReport(query = {}) {
    const page = Number(query.page || 1);
    const limit = Number(query.limit || 50);
    const rows = await this.buildBonusProgressRows(query);
    const start = (page - 1) * limit;
    return {
      items: rows.slice(start, start + limit),
      total: rows.length,
      page,
      limit,
    };
  }

  async evaluateBonusRules(payload = {}) {
    const referenceDate = payload.referenceDate
      ? new Date(payload.referenceDate)
      : new Date();
    const rules = payload.ruleId
      ? [await this.referralRepository.getBonusRuleById(payload.ruleId)]
      : await this.referralRepository.listActiveBonusRules();
    const profiles = payload.influencerId
      ? [
          await this.referralRepository.getInfluencerProfileById(
            payload.influencerId,
          ),
        ]
      : await this.referralRepository.listAllInfluencerProfiles();
    const created = [];
    const skipped = [];

    for (const rule of rules.filter(Boolean)) {
      const plainRule = this.toPlainObject(rule);
      if (plainRule.status !== "active") {
        skipped.push({
          ruleId: this.getRecordId(plainRule),
          reason: "inactive_rule",
        });
        continue;
      }
      const periodWindow = this.getPeriodWindow(
        plainRule.period,
        referenceDate,
        plainRule,
      );

      for (const profile of profiles.filter(Boolean)) {
        const plainProfile = this.toPlainObject(profile);
        if (!this.isInfluencerEligibleForBonusRule(plainProfile, plainRule))
          continue;

        const influencerId = this.getRecordId(plainProfile);
        const existing = await this.referralRepository.findBonusAchievement(
          this.getRecordId(plainRule),
          influencerId,
          periodWindow.cycleKey,
        );
        if (existing) {
          skipped.push({
            ruleId: this.getRecordId(plainRule),
            influencerId,
            cycleKey: periodWindow.cycleKey,
            reason: "already_awarded",
          });
          continue;
        }

        const progress = await this.getBonusProgressForInfluencer(
          plainProfile,
          plainRule,
          periodWindow,
        );
        if (
          Number(progress.achievedValue || 0) <
          Number(plainRule.targetValue || 0)
        ) {
          skipped.push({
            ruleId: this.getRecordId(plainRule),
            influencerId,
            cycleKey: periodWindow.cycleKey,
            reason: "target_not_reached",
            achievedValue: progress.achievedValue,
          });
          continue;
        }

        const bonusCoins = await this.calculateBonusCoins(
          plainRule,
          influencerId,
          periodWindow,
        );
        if (bonusCoins <= 0) {
          skipped.push({
            ruleId: this.getRecordId(plainRule),
            influencerId,
            cycleKey: periodWindow.cycleKey,
            reason: "zero_bonus",
          });
          continue;
        }

        const releaseState = this.getBonusReleaseState(
          plainRule,
          periodWindow,
          progress,
        );
        const achievement =
          await this.referralRepository.createBonusAchievement({
            ruleId: this.getRecordId(plainRule),
            ruleName: plainRule.ruleName,
            influencerId,
            cycleKey: periodWindow.cycleKey,
            periodStart: periodWindow.periodStart,
            periodEnd: periodWindow.periodEnd,
            targetType: plainRule.targetType,
            targetValue: Number(plainRule.targetValue || 0),
            achievedValue: Number(progress.achievedValue || 0),
            bonusType: plainRule.bonusType,
            bonusValue: Number(plainRule.bonusValue || 0),
            bonusCoins,
            applyTo: plainRule.applyTo,
            releaseRule: plainRule.releaseRule,
            status: releaseState.achievementStatus,
            releasedAt:
              releaseState.achievementStatus === "released" ? new Date() : null,
            metadata: {
              relatedOrderIds: progress.orderIds || [],
              customerCount: progress.customerCount || 0,
            },
          });

        const ledger = await this.referralRepository.createCommissionLedger({
          referralOrderId: `bonus:${this.getRecordId(achievement)}`,
          orderId: `bonus:${periodWindow.cycleKey}`,
          influencerId,
          commissionType: "performance_bonus",
          basisAmount: Number(progress.achievedValue || 0),
          percent:
            plainRule.bonusType === "percentage_extra_coins"
              ? Number(plainRule.bonusValue || 0)
              : 0,
          amount: bonusCoins,
          status: releaseState.ledgerStatus,
          releaseAt: releaseState.releaseAt,
          metadata: {
            bonusRuleId: this.getRecordId(plainRule),
            bonusAchievementId: this.getRecordId(achievement),
            cycleKey: periodWindow.cycleKey,
            releaseRule: plainRule.releaseRule,
          },
        });

        await this.referralRepository.updateWallet(influencerId, {
          $inc:
            releaseState.ledgerStatus === "available"
              ? { availableBalance: bonusCoins }
              : { pendingBalance: bonusCoins },
        });

        const updatedAchievement =
          await this.referralRepository.updateBonusAchievement(
            this.getRecordId(achievement),
            { ledgerEntryId: this.getRecordId(ledger) },
          );
        created.push(this.toPlainObject(updatedAchievement));
      }
    }

    return {
      created,
      skipped,
      totalCreated: created.length,
      totalSkipped: skipped.length,
    };
  }

  async getMyInfluencerProfileOrThrow(actor = {}) {
    const profile = await this.getInfluencerProfileByActorId(actor.userId);
    if (!profile) throw new AppError("Influencer profile not found", 404);
    if (profile.deletedAt || profile.status === "deleted") throw new AppError("This influencer account has been deleted", 403);
    return profile;
  }

  assertInfluencerOperational(profile = {}, action = "access this feature") {
    if (profile.status !== "active") {
      throw new AppError("Referral partner is awaiting Admin approval", 403);
    }
    this.assertVerificationApproved(profile, action);
  }

  async getInfluencerProfileByActorId(actorId) {
    if (!actorId) return null;
    return (
      (await this.referralRepository.getInfluencerProfileByAccountId(
        actorId,
      )) ||
      (await this.referralRepository.getInfluencerProfileByUserId(actorId))
    );
  }

  async getInfluencerAccountForLogin(email) {
    return this.referralRepository.findInfluencerAccountByEmail(email, {
      includeSecrets: true,
    });
  }

  async getInfluencerAccountForSession(accountId) {
    return this.referralRepository.getInfluencerAccountById(accountId, {
      includeSecrets: true,
    });
  }

  async updateInfluencerAccountLastLogin(accountId, lastLoginAt) {
    return this.referralRepository.updateInfluencerAccountLastLogin(
      accountId,
      lastLoginAt,
    );
  }

  async updateInfluencerAccountStatus(accountId, accountStatus) {
    return this.referralRepository.updateInfluencerAccount(accountId, {
      $set: { accountStatus },
      $inc: { sessionVersion: 1 },
    });
  }

  async updateInfluencerAccountRefreshSessions(accountId, refreshSessions) {
    return this.referralRepository.updateInfluencerAccountRefreshSessions(
      accountId,
      refreshSessions,
    );
  }

  async getInfluencerSessionByUserId(userId) {
    const profile = await this.getInfluencerProfileByActorId(userId);
    if (!profile)
      throw new AppError(
        "This account is not registered as an influencer",
        403,
      );
    const enriched = await this.enrichInfluencer(profile);
    const status = String(profile.status || "pending");
    const commonModules = [
      { key: "dashboard", label: "Overview", route: "/app/dashboard" },
      { key: "codes", label: "My Referral Codes", route: "/app/codes" },
      { key: "orders", label: "Referred Orders", route: "/app/orders" },
      { key: "earnings", label: "Coin Activity", route: "/app/earnings" },
      { key: "wallet", label: "Wallet & Withdrawals", route: "/app/wallet" },
      { key: "bonuses", label: "Bonus Targets", route: "/app/bonuses" },
      { key: "analytics", label: "Performance", route: "/app/analytics" },
      { key: "profile", label: "My Profile", route: "/app/profile" },
    ];
    const parentModules = [
      { key: "network", label: "My Associates", route: "/app/network" },
    ];
    const verificationApproved = this.isVerificationApproved(profile);
    const allowedModules =
      status === "active" && verificationApproved
        ? [
            ...commonModules,
            ...(profile.canCreateChildren ? parentModules : []),
          ]
        : [{ key: "profile", label: "My Profile", route: "/app/profile" }];

    return {
      isInfluencer: true,
      influencerId: this.getRecordId(profile),
      status,
      active: status === "active" && verificationApproved,
      verificationApproved,
      canAccessAnalytics: status === "active" && verificationApproved,
      onboardingStatus: profile.onboardingStatus || "pending_kyc",
      kycStatus: profile.kycStatus || "not_submitted",
      payoutProfileStatus: profile.payoutProfileStatus || "not_submitted",
      influencerType: profile.influencerType,
      canCreateChildren: Boolean(profile.canCreateChildren),
      childRegistration: {
        ...enriched.childRegistration,
        qrDataUrl: enriched.childRegistration?.shareable
          ? await QRCode.toDataURL(enriched.childRegistration.registrationUrl, {
              errorCorrectionLevel: "M",
              margin: 2,
              width: 320,
            })
          : null,
      },
      parentInfluencerId: profile.parentInfluencerId || null,
      allowedModules,
      primaryCode:
        verificationApproved && enriched.primaryCode
          ? this.formatMobileReferralCode(enriched.primaryCode, {})
          : null,
      api: {
        session: "/influencer/referral/session",
        profile: "/influencer/referral/profile",
        dashboard: "/influencer/referral/dashboard/summary",
        codes: "/influencer/referral/codes",
        orders: "/influencer/referral/orders",
        ledger: "/influencer/referral/ledger",
        wallet: "/influencer/referral/wallet",
        bonusProgress: "/influencer/referral/bonus-progress",
        analytics: "/influencer/referral/analytics",
        network: "/influencer/referral/network",
        createBrandAssociate: "/influencer/referral/network/children",
        withdrawals: "/influencer/referral/withdrawals",
      },
    };
  }

  async getMyInfluencerSession(actor = {}) {
    const session = await this.getInfluencerSessionByUserId(actor.userId);
    return {
      ...session,
      authentication: {
        authenticated: true,
        role: actor.role,
        email: actor.email,
        scope: actor.authScope,
        issuedAt: actor.issuedAt,
        expiresAt: actor.expiresAt,
      },
    };
  }

  maskUser(user = {}) {
    const profile = user.profile || {};
    const name =
      [profile.firstName, profile.lastName].filter(Boolean).join(" ") ||
      user.email ||
      "";
    const phone = String(user.phone || "");
    return {
      name: name ? `${name.slice(0, 2)}***` : "Customer",
      mobile: phone ? `${phone.slice(0, 2)}*****${phone.slice(-2)}` : null,
    };
  }

  publicInfluencerNode(enriched = {}) {
    const profile = enriched.user?.profile || {};
    const displayName = [profile.firstName, profile.lastName]
      .filter(Boolean)
      .join(" ");
    return {
      id: enriched.id || this.getRecordId(enriched),
      influencerType: enriched.influencerType,
      level: enriched.level || 1,
      status: enriched.status,
      canCreateChildren: Boolean(enriched.canCreateChildren),
      displayName: displayName || "Influencer",
      email: enriched.user?.email || null,
      phone: enriched.user?.phone || null,
      joinedOn: enriched.createdAt || null,
      primaryCode: enriched.primaryCode
        ? {
            code: enriched.primaryCode.code,
            status: enriched.primaryCode.status,
            usageCount: enriched.primaryCode.usageCount || 0,
          }
        : null,
    };
  }

  getRangeStart(range = "all") {
    const now = new Date();
    if (range === "today") return this.startOfUtcDay(now);
    if (range === "month")
      return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    if (range === "year") return new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
    return null;
  }

  async getMinimumWithdrawalCoins() {
    const rule = await this.referralRepository.getActiveCommissionRule();
    return Number(rule?.minimumWithdrawalCoins || 0);
  }

  roundCoins(value = 0) {
    const number = Number(value || 0);
    if (!Number.isFinite(number)) return 0;
    return Number(number.toFixed(2));
  }

  getEarningExcludedTypes() {
    return ["reversal", "withdrawal", "coin_expiry"];
  }

  getPendingWithdrawalStatuses() {
    return ["pending", "approved", "processing"];
  }

  getOrderCoinStatus(order = {}, ledgerSummary = {}) {
    const statuses = new Set((ledgerSummary.statuses || []).map(String));
    const commissionTypes = new Set(
      (ledgerSummary.commissionTypes || []).map(String),
    );
    const orderStatus = String(order.status || "").toLowerCase();
    if (
      ["cancelled", "refunded", "reversed"].includes(orderStatus) ||
      statuses.has("reversed") ||
      commissionTypes.has("reversal")
    ) {
      return "reversed";
    }
    if (
      statuses.size > 0 &&
      [...statuses].every((status) =>
        ["available", "payout_requested", "paid"].includes(status),
      )
    ) {
      return "available";
    }
    return "locked";
  }

  getLedgerTransactionType(entry = {}) {
    const status = String(entry.status || "");
    const commissionType = String(entry.commissionType || "");
    if (entry.source === "withdrawal" || commissionType === "withdrawal") {
      return "withdrawal_coins";
    }
    if (status === "expired" || commissionType === "coin_expiry") {
      return "expired_coins";
    }
    if (status === "reversed" || commissionType === "reversal") {
      return "reversed_coins";
    }
    if (["pending", "locked"].includes(status)) {
      return "locked_coins";
    }
    if (status === "available") {
      return "released_coins";
    }
    if (Number(entry.amount || 0) < 0) {
      return "debit_coins";
    }
    return "credit_coins";
  }

  formatMobileLedgerEntry(entry = {}) {
    const plain = this.toPlainObject(entry);
    const transactionType = this.getLedgerTransactionType(plain);
    const debitTypes = new Set([
      "debit_coins",
      "withdrawal_coins",
      "expired_coins",
      "reversed_coins",
    ]);
    const direction = debitTypes.has(transactionType) ? "debit" : "credit";
    const amount = this.roundCoins(Math.abs(Number(plain.amount || 0)));
    return {
      id: plain.sourceId || this.getRecordId(plain),
      source: plain.source || "coin_ledger",
      transactionType,
      direction,
      coins: amount,
      signedCoins: direction === "debit" ? -amount : amount,
      status: plain.status,
      coinStatus: ["pending", "locked"].includes(plain.status) ? "locked" : plain.status,
      commissionType: plain.commissionType,
      orderId: plain.orderId || null,
      referralOrderId: plain.referralOrderId || null,
      releaseAt: plain.releaseAt || null,
      paidAt: plain.paidAt || null,
      reversedAt: plain.reversedAt || null,
      transactionDate: plain.createdAt || null,
      metadata: plain.metadata || {},
    };
  }

  formatWithdrawal(payout = {}) {
    const plain = this.toPlainObject(payout);
    const coinAmount = this.roundCoins(plain.coinAmount ?? plain.amount);
    const coinValue = Number(plain.coinValue || 1);
    const currencyAmount = this.roundCoins(
      plain.currencyAmount ?? coinAmount * coinValue,
    );
    return {
      id: this.getRecordId(plain),
      amount: coinAmount,
      coinAmount,
      coinValue,
      currencyAmount,
      currency: plain.currency || "INR",
      status: plain.status,
      payoutMethod: plain.payoutMethod,
      destinationSource: plain.destinationSource || "legacy",
      destinationSnapshot: plain.destinationSnapshot || {},
      bankAccountId: plain.bankAccountId || null,
      upiId: plain.upiId || null,
      payoutQrUrl: plain.payoutQrUrl || null,
      requestedAt: plain.requestedAt || plain.createdAt || null,
      approvedAt: plain.approvedAt || null,
      approvedBy: plain.approvedBy || null,
      rejectedAt: plain.rejectedAt || null,
      rejectedBy: plain.rejectedBy || null,
      paidAt: plain.paidAt || null,
      paidBy: plain.paidBy || null,
      reservationStatus: plain.reservationStatus || null,
      paidAmount: this.roundCoins(plain.paidAmount),
      transactionReference: plain.transactionReference || null,
      paymentProofUrl: plain.paymentProofUrl || null,
      adminNote: plain.adminNote || null,
      metadata: plain.metadata || {},
      createdAt: plain.createdAt || null,
      updatedAt: plain.updatedAt || null,
    };
  }

  formatWallet(
    wallet = {},
    pendingWithdrawalAmount = 0,
    minimumWithdrawalCoins = 0,
  ) {
    const plain = this.toPlainObject(wallet);
    const lockedCoins = this.roundCoins(plain.pendingBalance);
    const availableCoins = this.roundCoins(plain.availableBalance);
    const reservedCoins = this.roundCoins(
      plain.reservedBalance || pendingWithdrawalAmount,
    );
    const withdrawnCoins = this.roundCoins(plain.paidBalance);
    const reversedCoins = this.roundCoins(plain.reversedBalance);
    const expiredCoins = this.roundCoins(plain.expiredBalance);
    const pendingAmount = reservedCoins;
    const availableForWithdrawal = availableCoins;
    return {
      influencerId: plain.influencerId || null,
      lockedCoins,
      availableCoins,
      reservedCoins,
      withdrawnCoins,
      reversedCoins,
      expiredCoins,
      pendingWithdrawalAmount: pendingAmount,
      availableForWithdrawal,
      totalCoins: this.roundCoins(
        lockedCoins + availableCoins + reservedCoins + withdrawnCoins,
      ),
      minimumWithdrawalRequirement: this.roundCoins(minimumWithdrawalCoins),
      canWithdraw:
        availableForWithdrawal >= Number(minimumWithdrawalCoins || 0),
      withdrawalShortfall: this.roundCoins(
        Math.max(
          Number(minimumWithdrawalCoins || 0) - availableForWithdrawal,
          0,
        ),
      ),
      updatedAt: plain.updatedAt || null,
    };
  }

  formatMobileReferralCode(code = {}, stats = {}) {
    const plain = this.toPlainObject(code);
    const codeValue = plain.code || "";
    const usageLimit = plain.usageLimit || null;
    return {
      id: this.getRecordId(plain),
      code: codeValue,
      status: plain.status,
      usageCount: Number(plain.usageCount || 0),
      usageLimit,
      remainingUsage: usageLimit
        ? Math.max(Number(usageLimit) - Number(plain.usageCount || 0), 0)
        : null,
      expiryDate: plain.expiresAt || null,
      startsAt: plain.startsAt || null,
      totalOrdersFromCode: Number(stats.totalOrders || 0),
      totalCoinsEarned: this.roundCoins(stats.totalCoinsEarned),
      totalSalesAmount: this.roundCoins(stats.totalSalesAmount),
      customerDiscountAmount: this.roundCoins(stats.customerDiscountAmount),
      share: {
        copyText: codeValue,
        shareText: codeValue ? `Use my influencer code ${codeValue}` : "",
      },
      createdAt: plain.createdAt || null,
      updatedAt: plain.updatedAt || null,
    };
  }

  async getInfluencerDashboard(actor = {}, query = {}) {
    const profile = await this.getMyInfluencerProfileOrThrow(actor);
    this.assertInfluencerOperational(profile, "view the dashboard");
    const influencerId = this.getRecordId(profile);
    await this.releaseMaturedInfluencerCoins(influencerId);
    const code = query.code ? this.normalizeCode(query.code) : null;
    const minimumWithdrawalCoins = await this.getMinimumWithdrawalCoins();
    const excludedTypes = this.getEarningExcludedTypes();
    const [
      wallet,
      totalPerformance,
      todayLedger,
      monthLedger,
      allLedger,
      pendingPayouts,
      chart,
      bonusProgress,
      orderStatusRows,
    ] = await Promise.all([
      this.referralRepository.ensureWallet(influencerId),
      this.referralRepository.aggregateReferralPerformance({
        influencerIds: [influencerId],
        code,
      }),
      this.referralRepository.aggregateLedgerTotalsByInfluencer({
        influencerId,
        code,
        fromDate: this.getRangeStart("today"),
        excludeTypes: excludedTypes,
      }),
      this.referralRepository.aggregateLedgerTotalsByInfluencer({
        influencerId,
        code,
        fromDate: this.getRangeStart("month"),
        excludeTypes: excludedTypes,
      }),
      this.referralRepository.aggregateLedgerTotalsByInfluencer({
        influencerId,
        code,
        excludeTypes: excludedTypes,
      }),
      this.referralRepository.aggregatePayoutTotalsByInfluencer({
        influencerId,
        statuses: this.getPendingWithdrawalStatuses(),
      }),
      this.referralRepository.aggregateLedgerByDay({
        influencerId,
        code,
        fromDate: query.fromDate || this.addDays(new Date(), -30),
        toDate: query.toDate || new Date(),
        excludeTypes: excludedTypes,
      }),
      this.getBonusProgressReport({ influencerId, page: 1, limit: 20 }),
      this.referralRepository.aggregateOrderStatusByInfluencer({
        influencerId,
        code,
        fromDate: query.fromDate,
        toDate: query.toDate,
      }),
    ]);
    const [recentOrders, codePerformance] = await Promise.all([
      this.listMyReferralOrders(actor, { ...query, page: 1, limit: 5 }),
      this.listMyInfluencerCodes(actor, { ...query, page: 1, limit: 10 }),
    ]);
    const walletSummary = this.formatWallet(
      wallet,
      pendingPayouts.total,
      minimumWithdrawalCoins,
    );
    const orderStatus = await this.summarizeLiveOrderStatuses(orderStatusRows);

    return {
      profile: this.makeInfluencerSnapshot(profile),
      summaryCards: {
        totalReferralOrders: totalPerformance.orderCount,
        totalSalesAmount: this.roundCoins(totalPerformance.orderValue),
        totalLockedCoins: walletSummary.lockedCoins,
        totalAvailableCoins: walletSummary.availableCoins,
        totalWithdrawnCoins: walletSummary.withdrawnCoins,
        totalReversedCoins: walletSummary.reversedCoins,
        todaysEarnings: this.roundCoins(todayLedger.total),
        monthlyEarnings: this.roundCoins(monthLedger.total),
        lifetimeEarnings: this.roundCoins(allLedger.total),
        pendingWithdrawalAmount: walletSummary.pendingWithdrawalAmount,
      },
      wallet: walletSummary,
      charts: {
        dailyEarnings: chart,
        orderStatus,
        referralOrderStatus: this.groupOrderStatusRows(orderStatusRows, "referralStatus"),
      },
      bonusTargets: bonusProgress.items,
      recentOrders: recentOrders.items,
      codePerformance: codePerformance.items,
    };
  }

  async listMyInfluencerCodes(actor = {}, query = {}) {
    const profile = await this.getMyInfluencerProfileOrThrow(actor);
    this.assertInfluencerOperational(profile, "view or share referral codes");
    const influencerId = this.getRecordId(profile);
    const result = await this.listReferralCodes({
      ...query,
      code: query.code ? this.normalizeCode(query.code) : null,
      influencerId,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    });
    const codeStats = await this.referralRepository.aggregateCodeStats(
      influencerId,
      result.items.map((code) => code.code),
    );
    return {
      ...result,
      items: result.items.map((code) =>
        this.formatMobileReferralCode(
          code,
          codeStats.get(String(code.code)) || {},
        ),
      ),
    };
  }

  groupOrderStatusRows(rows, field) {
    const groups = new Map();
    for (const row of rows) {
      const status = row[field] || "unknown";
      const group = groups.get(status) || { status, value: 0, amount: 0 };
      group.value += Number(row.value || 0);
      group.amount = this.roundCoins(group.amount + Number(row.amount || 0));
      groups.set(status, group);
    }
    return [...groups.values()].sort((a, b) => b.value - a.value);
  }

  async summarizeLiveOrderStatuses(rows = []) {
    const ids = [...new Set(rows.map((row) => row.orderId).filter(Boolean).map(String))];
    const orders = ids.length
      ? await knex("orders").whereIn("id", ids).select("id", "status") : [];
    const statuses = new Map(orders.map((order) => [String(order.id), order.status]));
    return this.groupOrderStatusRows(rows.map((row) => ({
      ...row, orderStatus: statuses.get(String(row.orderId)) || row.orderStatus || "unknown",
    })), "orderStatus");
  }

  async enrichCoinOrderContext(items = []) {
    const orderIds = [...new Set(items.map((item) => item.orderId).filter(Boolean).map(String))];
    if (!orderIds.length) return items;
    const [orders, returns] = await Promise.all([
      knex("orders").whereIn("id", orderIds).select(
        "id", "order_number", "status", "payment_status", "return_eligible_until", "fulfillment_eligible_at",
      ),
      ReturnModel.find({ orderId: { $in: orderIds } })
        .select("orderId status qcReview.status createdAt")
        .sort({ createdAt: -1 }).lean(),
    ]);
    const ordersById = new Map(orders.map((order) => [String(order.id), order]));
    const returnsByOrder = new Map();
    for (const entry of returns) {
      const id = String(entry.orderId);
      if (!returnsByOrder.has(id)) returnsByOrder.set(id, []);
      returnsByOrder.get(id).push(entry);
    }
    return items.map((item) => item.orderId ? {
      ...item,
      orderNumber: ordersById.get(String(item.orderId))?.order_number || item.orderNumber || item.metadata?.orderNumber || null,
      coinStatus: item.coinStatus || (["pending", "locked"].includes(item.status) ? "locked" : item.status),
      ...coinOrderContext(ordersById.get(String(item.orderId)), returnsByOrder.get(String(item.orderId)), item.coinStatus || item.status),
    } : item);
  }

  async listMyReferralOrders(actor = {}, query = {}) {
    const profile = await this.getMyInfluencerProfileOrThrow(actor);
    this.assertInfluencerOperational(profile, "view referral orders");
    const influencerId = this.getRecordId(profile);
    const coinStatuses = new Set(["locked", "available", "reversed"]);
    const status = query.status || null;
    const coinStatus =
      query.coinStatus || (coinStatuses.has(status) ? status : null);
    const result = await this.listReferralOrders({
      ...query,
      status: coinStatuses.has(status) ? null : status,
      coinStatus,
      participantInfluencerId: influencerId,
      relationshipScope: query.scope || "all",
      code: query.code ? this.normalizeCode(query.code) : null,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    });
    const customerIds = result.items
      .map((order) => order.customerId)
      .filter(Boolean);
    const orderIds = result.items.map((order) => order.orderId).filter(Boolean);
    const ownerIds = Array.from(
      new Set(
        result.items
          .map((order) => String(order.codeOwnerInfluencerId || ""))
          .filter(Boolean),
      ),
    );
    const [users, ledgerByOrder, participantEarnings, ownerProfiles] =
      await Promise.all([
        this.referralRepository.listUsersByIds(customerIds),
        this.referralRepository.aggregateLedgerByOrderForInfluencer({
          influencerId,
          orderIds,
        }),
        this.referralRepository.aggregateParticipantEarningsByOrder(orderIds),
        Promise.all(
          ownerIds.map(async (ownerId) => {
            const owner =
              await this.referralRepository.getInfluencerProfileById(ownerId);
            return owner ? this.enrichInfluencer(owner) : null;
          }),
        ),
      ]);
    const usersById = new Map(
      users.map((user) => [this.getRecordId(user), this.toPlainObject(user)]),
    );
    const ownerById = new Map(
      ownerProfiles
        .filter(Boolean)
        .map((owner) => [String(owner.id || this.getRecordId(owner)), owner]),
    );
    const items = result.items.map((order) => {
      const ledgerSummary = ledgerByOrder.get(String(order.orderId)) || {};
      const statusForCoins = this.getOrderCoinStatus(order, ledgerSummary);
      const ownerId = String(order.codeOwnerInfluencerId || "");
      const owner = ownerById.get(ownerId) || {};
      const ownerUser = owner.user || {};
      const ownerName =
        [ownerUser.profile?.firstName, ownerUser.profile?.lastName]
          .filter(Boolean)
          .join(" ") ||
        ownerUser.email ||
        "Influencer";
      const codeOwnerEarning =
        participantEarnings.get(
          `${order.orderId}:${ownerId}:code_owner_base`,
        ) || 0;
      const parentEarning =
        participantEarnings.get(
          `${order.orderId}:${influencerId}:direct_parent`,
        ) || 0;
      const relationship =
        ownerId === influencerId ? "own_order" : "child_order";
      return {
        orderId: order.orderId,
        code: order.code,
        influencerName: ownerName,
        relationship,
        customer: this.maskUser(usersById.get(String(order.customerId)) || {}),
        orderAmount: this.roundCoins(order.eligibleAmount),
        customerDiscount: this.roundCoins(order.discountAmount),
        codeOwnerEarning: this.roundCoins(codeOwnerEarning),
        childEarning:
          relationship === "child_order"
            ? this.roundCoins(codeOwnerEarning)
            : 0,
        parentEarning: this.roundCoins(parentEarning),
        yourEarning: this.roundCoins(ledgerSummary.coinsEarned),
        reversedCoins: this.roundCoins(ledgerSummary.reversedCoins),
        status: statusForCoins,
        coinStatus: statusForCoins,
        referralOrderStatus: order.status,
        orderStatus: order.orderStatus || null,
        paymentStatus: order.paymentStatus || null,
        orderDate: order.createdAt || null,
        completedAt: order.completedAt || null,
        expectedReleaseDate: ledgerSummary.expectedReleaseDate || null,
      };
    });
    return {
      ...result,
      items: await this.enrichCoinOrderContext(items),
      pageSummary: {
        displayedOrders: items.length,
        orderAmount: this.roundCoins(
          items.reduce((sum, item) => sum + item.orderAmount, 0),
        ),
        childEarnings: this.roundCoins(
          items.reduce((sum, item) => sum + item.childEarning, 0),
        ),
        parentEarnings: this.roundCoins(
          items.reduce((sum, item) => sum + item.parentEarning, 0),
        ),
        yourEarnings: this.roundCoins(
          items.reduce((sum, item) => sum + item.yourEarning, 0),
        ),
      },
    };
  }

  async listMyCoinLedger(actor = {}, query = {}) {
    const profile = await this.getMyInfluencerProfileOrThrow(actor);
    this.assertInfluencerOperational(profile, "view coin activity");
    const influencerId = this.getRecordId(profile);
    const result = await this.referralRepository.listMobileCoinLedger({
      ...query,
      influencerId,
      code: query.code ? this.normalizeCode(query.code) : null,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    });
    const items = await this.enrichCoinOrderContext(result.items.map((entry) =>
      this.formatMobileLedgerEntry(entry),
    ));
    return {
      items,
      total: result.total,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    };
  }

  async getMyInfluencerWallet(actor = {}) {
    const profile = await this.getMyInfluencerProfileOrThrow(actor);
    this.assertInfluencerOperational(profile, "view the referral wallet");
    const influencerId = this.getRecordId(profile);
    await this.releaseMaturedInfluencerCoins(influencerId);
    const [wallet, rule, pendingPayouts] = await Promise.all([
      this.referralRepository.ensureWallet(influencerId),
      this.referralRepository.getActiveCommissionRule(),
      this.referralRepository.aggregatePayoutTotalsByInfluencer({
        influencerId,
        statuses: this.getPendingWithdrawalStatuses(),
      }),
    ]);
    return {
      ...this.formatWallet(
        wallet,
        pendingPayouts.total,
        Number(rule?.minimumWithdrawalCoins || 0),
      ),
      coinValue: Number(rule?.coinValue || 1),
      currency: "INR",
      allowedPayoutMethods:
        Array.isArray(rule?.withdrawalMethods) && rule.withdrawalMethods.length
          ? rule.withdrawalMethods
          : ["upi", "bank", "manual"],
      maximumWithdrawalCoins: Number(rule?.maximumWithdrawalCoins || 0),
      dailyWithdrawalLimitCoins: Number(rule?.dailyWithdrawalLimitCoins || 0),
      monthlyWithdrawalLimitCoins: Number(
        rule?.monthlyWithdrawalLimitCoins || 0,
      ),
    };
  }

  async listMyWithdrawals(actor = {}, query = {}) {
    const profile = await this.getMyInfluencerProfileOrThrow(actor);
    this.assertInfluencerOperational(profile, "view withdrawals");
    const result = await this.listPayouts({
      ...query,
      influencerId: this.getRecordId(profile),
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    });
    return {
      ...result,
      items: result.items.map((payout) => this.formatWithdrawal(payout)),
    };
  }

  async createMyWithdrawal(actor = {}, payload = {}) {
    const profile = await this.getMyInfluencerProfileOrThrow(actor);
    this.assertInfluencerOperational(profile, "request a withdrawal");
    const influencerId = this.getRecordId(profile);
    await this.releaseMaturedInfluencerCoins(influencerId);
    const amount = Number(payload.amount || 0);
    const rule = await this.referralRepository.getActiveCommissionRule();
    const minimumWithdrawalCoins = Number(rule?.minimumWithdrawalCoins || 0);
    const maximumWithdrawalCoins = Number(rule?.maximumWithdrawalCoins || 0);
    const dailyWithdrawalLimitCoins = Number(
      rule?.dailyWithdrawalLimitCoins || 0,
    );
    const monthlyWithdrawalLimitCoins = Number(
      rule?.monthlyWithdrawalLimitCoins || 0,
    );
    const payoutMethod = payload.payoutMethod || "manual";
    const destinationSource = payload.destinationSource || "legacy";
    const profilePayout =
      this.toPlainObject(profile)?.metadata?.details?.payout || {};
    const coinValue = Math.max(Number(rule?.coinValue || 1), 0.000001);
    const currencyAmount = Number((amount * coinValue).toFixed(2));
    const allowedMethods =
      Array.isArray(rule?.withdrawalMethods) && rule.withdrawalMethods.length
        ? rule.withdrawalMethods
        : ["upi", "bank", "manual"];
    if (amount <= 0)
      throw new AppError("Withdrawal amount must be greater than zero", 400);
    if (amount < minimumWithdrawalCoins) {
      throw new AppError(
        "Withdrawal amount is below the minimum requirement",
        400,
      );
    }
    if (maximumWithdrawalCoins > 0 && amount > maximumWithdrawalCoins) {
      throw new AppError(
        "Withdrawal amount exceeds the maximum allowed per request",
        400,
      );
    }
    if (
      !allowedMethods.includes(payoutMethod) &&
      !(payoutMethod === "upi_qr" && allowedMethods.includes("upi"))
    ) {
      throw new AppError("Selected payout method is not enabled", 400);
    }
    if (rule?.withdrawalKycRequired && profile.kycStatus !== "verified") {
      throw new AppError(
        "Verified KYC is required before requesting a withdrawal",
        403,
      );
    }
    let destinationSnapshot = {};
    let bankAccountId = payload.bankAccountId || null;
    let upiId = String(payload.upiId || "").trim() || null;
    const payoutQrUrl = payload.payoutQrUrl || null;
    if (payoutMethod === "bank") {
      if (destinationSource === "saved_profile") {
        if (!profilePayout.accountNumber || !profilePayout.ifscCode) {
          throw new AppError("Complete saved bank details are required", 400);
        }
        bankAccountId = String(profilePayout.accountNumber);
        destinationSnapshot = {
          method: "bank",
          source: "saved_profile",
          accountHolderName: profilePayout.accountHolderName || null,
          bankName: profilePayout.bankName || null,
          accountNumber: String(profilePayout.accountNumber),
          accountNumberLast4: String(profilePayout.accountNumber).slice(-4),
          ifscCode: profilePayout.ifscCode,
        };
      } else if (!String(bankAccountId || "").trim()) {
        throw new AppError(
          "Bank account reference is required for a bank withdrawal",
          400,
        );
      }
    }
    if (payoutMethod === "upi") {
      if (destinationSource === "saved_profile")
        upiId = String(profilePayout.upiId || "").trim() || null;
      if (!upiId)
        throw new AppError("UPI ID is required for a UPI withdrawal", 400);
      destinationSnapshot = {
        method: "upi",
        source: destinationSource,
        accountHolderName: profilePayout.accountHolderName || null,
        upiId,
      };
    }
    if (payoutMethod === "upi_qr") {
      if (!payoutQrUrl) throw new AppError("UPI QR image is required", 400);
      if (!upiId)
        throw new AppError("UPI ID is required with the QR image", 400);
      destinationSnapshot = {
        method: "upi_qr",
        source: "one_time",
        accountHolderName: profilePayout.accountHolderName || null,
        upiId,
        payoutQrUrl,
      };
    }
    if (!Object.keys(destinationSnapshot).length) {
      destinationSnapshot = {
        method: payoutMethod,
        source: destinationSource,
        bankAccountId,
        upiId,
      };
    }

    const now = new Date();
    const dayStart = this.startOfUtcDay(now);
    const monthStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
    );
    const countedStatuses = ["pending", "approved", "processing", "paid"];
    const [dailyTotal, monthlyTotal] = await Promise.all([
      this.referralRepository.aggregatePayoutTotalsByInfluencer({
        influencerId,
        statuses: countedStatuses,
        fromDate: dayStart,
      }),
      this.referralRepository.aggregatePayoutTotalsByInfluencer({
        influencerId,
        statuses: countedStatuses,
        fromDate: monthStart,
      }),
    ]);
    if (
      dailyWithdrawalLimitCoins > 0 &&
      Number(dailyTotal.total || 0) + amount > dailyWithdrawalLimitCoins
    ) {
      throw new AppError("Daily withdrawal limit exceeded", 400);
    }
    if (
      monthlyWithdrawalLimitCoins > 0 &&
      Number(monthlyTotal.total || 0) + amount > monthlyWithdrawalLimitCoins
    ) {
      throw new AppError("Monthly withdrawal limit exceeded", 400);
    }
    await this.referralRepository.ensureWallet(influencerId);
    const reservedWallet =
      await this.referralRepository.reserveAvailableWalletBalance(
        influencerId,
        amount,
      );
    if (!reservedWallet) {
      throw new AppError(
        "Insufficient available influencer wallet balance",
        400,
      );
    }
    try {
      const payout = await this.referralRepository.createPayoutRequest({
        influencerId,
        amount,
        coinAmount: amount,
        coinValue,
        currencyAmount,
        currency: "INR",
        payoutMethod,
        destinationSource,
        destinationSnapshot,
        bankAccountId,
        upiId,
        payoutQrUrl,
        reservationStatus: "reserved",
        status:
          rule?.withdrawalApprovalMode === "auto" ? "approved" : "pending",
        approvedAt: rule?.withdrawalApprovalMode === "auto" ? new Date() : null,
        approvedBy: rule?.withdrawalApprovalMode === "auto" ? "system" : null,
        metadata: {
          ...(payload.metadata || {}),
          approvalMode: rule?.withdrawalApprovalMode || "manual",
        },
      });
      return this.formatWithdrawal(payout);
    } catch (error) {
      await this.referralRepository.releaseReservedWalletBalance(
        influencerId,
        amount,
      );
      throw error;
    }
  }

  async getMyInfluencerNetwork(actor = {}, query = {}) {
    const profile = await this.getMyInfluencerProfileOrThrow(actor);
    this.assertInfluencerOperational(profile, "view brand associates");
    if (profile.canCreateChildren !== true) {
      throw new AppError(
        "Admin permission to create child accounts is required",
        403,
      );
    }
    const influencerId = this.getRecordId(profile);
    const code = query.code ? this.normalizeCode(query.code) : null;
    const [children, allChildIds, parent] = await Promise.all([
      this.referralRepository.listDirectChildren(influencerId, {
        status: query.status || null,
        code,
        fromDate: query.fromDate || null,
        toDate: query.toDate || null,
        page: Number(query.page || 1),
        limit: Number(query.limit || 50),
      }),
      this.referralRepository.listDirectChildIds(influencerId, {
        status: query.status || null,
        code,
        fromDate: query.fromDate || null,
        toDate: query.toDate || null,
      }),
      profile.parentInfluencerId
        ? this.referralRepository.getInfluencerProfileById(
            profile.parentInfluencerId,
          )
        : null,
    ]);
    const enrichedChildren = await Promise.all(
      children.items.map(async (child) => {
        const childId = this.getRecordId(child);
        const [enriched, performance, ledger] = await Promise.all([
          this.enrichInfluencer(child),
          this.referralRepository.aggregateReferralPerformance({
            influencerIds: [childId],
            code,
            fromDate: query.fromDate || null,
            toDate: query.toDate || null,
          }),
          this.referralRepository.aggregateLedgerTotalsByInfluencer({
            influencerId: childId,
            code,
            fromDate: query.fromDate || null,
            toDate: query.toDate || null,
            excludeTypes: this.getEarningExcludedTypes(),
          }),
        ]);
        return {
          ...this.publicInfluencerNode(enriched),
          performance: {
            totalSalesAmount: this.roundCoins(performance.orderValue),
            totalOrders: performance.orderCount,
            totalCommissionCoins: this.roundCoins(ledger.total),
            customerCount: performance.customerCount,
          },
        };
      }),
    );
    const [childPerformance, childCommissionRows] = await Promise.all([
      this.referralRepository.aggregateReferralPerformance({
        influencerIds: allChildIds,
        code,
        fromDate: query.fromDate || null,
        toDate: query.toDate || null,
      }),
      Promise.all(
        allChildIds.map((childId) =>
          this.referralRepository.aggregateLedgerTotalsByInfluencer({
            influencerId: childId,
            code,
            fromDate: query.fromDate || null,
            toDate: query.toDate || null,
            excludeTypes: this.getEarningExcludedTypes(),
          }),
        ),
      ),
    ]);
    const totalChildCommission = childCommissionRows.reduce(
      (sum, row) => sum + Number(row.total || 0),
      0,
    );
    return {
      parent: parent
        ? this.publicInfluencerNode(await this.enrichInfluencer(parent))
        : null,
      summary: {
        directChildren: allChildIds.length,
        totalChildSales: this.roundCoins(childPerformance.orderValue),
        totalChildOrders: childPerformance.orderCount,
        totalChildCommission: this.roundCoins(totalChildCommission),
        customerCount: childPerformance.customerCount,
      },
      children: enrichedChildren,
      total: children.total,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    };
  }

  async getMyChildInfluencerDetail(actor = {}, childId, query = {}) {
    const parent = await this.getMyInfluencerProfileOrThrow(actor);
    this.assertInfluencerOperational(parent, "view brand associates");
    if (parent.canCreateChildren !== true) {
      throw new AppError(
        "Admin permission to view child accounts is required",
        403,
      );
    }
    const child =
      await this.referralRepository.getInfluencerProfileById(childId);
    if (
      !child ||
      String(child.parentInfluencerId || "") !== this.getRecordId(parent)
    ) {
      throw new AppError("Associate not found in your network", 404);
    }
    const influencerId = this.getRecordId(child);
    await this.releaseMaturedInfluencerCoins(influencerId);
    const enriched = await this.enrichInfluencer(child);
    const code = enriched.primaryCode?.code || null;
    const [performance, ledgerTotals, orders, ledger, bonusProgress] =
      await Promise.all([
        this.referralRepository.aggregateReferralPerformance({
          influencerIds: [influencerId],
          code,
          fromDate: query.fromDate,
          toDate: query.toDate,
        }),
        this.referralRepository.aggregateLedgerTotalsByInfluencer({
          influencerId,
          code,
          fromDate: query.fromDate,
          toDate: query.toDate,
          excludeTypes: this.getEarningExcludedTypes(),
        }),
        this.referralRepository.listReferralOrders({
          influencerId,
          code,
          fromDate: query.fromDate,
          toDate: query.toDate,
          page: 1,
          limit: 10,
        }),
        this.referralRepository.listMobileCoinLedger({
          influencerId,
          code,
          fromDate: query.fromDate,
          toDate: query.toDate,
          page: 1,
          limit: 10,
        }),
        this.getBonusProgressReport({ influencerId, page: 1, limit: 20 }),
      ]);
    const ledgerByOrder = await this.referralRepository.aggregateLedgerByOrderForInfluencer({
      influencerId, orderIds: orders.items.map((order) => order.orderId),
    });
    return {
      associate: {
        ...this.publicInfluencerNode(enriched),
        kycStatus: enriched.kycStatus || "not_submitted",
        payoutProfileStatus: enriched.payoutProfileStatus || "not_submitted",
        onboardingStatus: enriched.onboardingStatus || "pending_kyc",
      },
      dateRange: {
        fromDate: query.fromDate || null,
        toDate: query.toDate || null,
      },
      performance: {
        totalOrders: Number(performance.orderCount || 0),
        totalSalesAmount: this.roundCoins(performance.orderValue),
        customerCount: Number(performance.customerCount || 0),
        totalCommissionCoins: this.roundCoins(ledgerTotals.total),
      },
      wallet: this.formatWallet(
        enriched.wallet,
        0,
        await this.getMinimumWithdrawalCoins(),
      ),
      recentOrders: await this.enrichCoinOrderContext(orders.items.map((order) => ({
        orderId: order.orderId,
        code: order.code,
        orderAmount: this.roundCoins(order.eligibleAmount),
        customerDiscount: this.roundCoins(order.discountAmount),
        status: order.status,
        referralOrderStatus: order.status,
        coinStatus: this.getOrderCoinStatus(order, ledgerByOrder.get(String(order.orderId)) || {}),
        orderStatus: order.orderStatus || null,
        paymentStatus: order.paymentStatus || null,
        orderDate: order.createdAt || null,
      }))),
      recentCoinActivity: await this.enrichCoinOrderContext(ledger.items.map((entry) =>
        this.formatMobileLedgerEntry(entry),
      )),
      bonusTargets: bonusProgress.items,
    };
  }

  async getMyInfluencerProfile(actor = {}) {
    const profile = await this.getMyInfluencerProfileOrThrow(actor);
    const enriched = await this.enrichInfluencer(profile);
    const user = enriched.user || {};
    const userProfile = user.profile || {};
    const displayName = [userProfile.firstName, userProfile.lastName]
      .filter(Boolean)
      .join(" ");
    return {
      profile: {
        ...this.makeInfluencerSnapshot(profile),
        id: this.getRecordId(profile),
        createdAt: enriched.createdAt || null,
        updatedAt: enriched.updatedAt || null,
      },
      user: {
        id: user._id ? String(user._id) : enriched.userId,
        displayName: displayName || "Influencer",
        email: user.email || null,
        mobile: user.phone || null,
        accountStatus: user.accountStatus || null,
        profile: userProfile,
      },
      kyc: {
        status: enriched.kycStatus || "not_submitted",
        onboardingStatus: enriched.onboardingStatus || "pending_kyc",
        review: enriched.metadata?.kycReview || null,
      },
      payoutProfile: {
        status: enriched.payoutProfileStatus || "not_submitted",
        review: enriched.metadata?.bankReview || null,
        bankOrUpiConfigured: Boolean(
          enriched.metadata?.details?.payout?.accountNumber ||
          enriched.metadata?.details?.payout?.upiId,
        ),
      },
      details: enriched.metadata?.details || {},
      primaryCode: enriched.primaryCode
        ? this.formatMobileReferralCode(enriched.primaryCode, {})
        : null,
      wallet: this.formatWallet(
        enriched.wallet,
        0,
        await this.getMinimumWithdrawalCoins(),
      ),
    };
  }

  async updateMyInfluencerProfile(actor = {}, payload = {}) {
    const profile = await this.getMyInfluencerProfileOrThrow(actor);
    const accountId = profile.accountId || actor.userId;
    const account =
      await this.referralRepository.getInfluencerAccountById(accountId);
    if (!account) throw new AppError("Influencer account not found", 404);

    const currentAccount = this.toPlainObject(account);
    const currentAccountProfile = currentAccount.profile || {};
    const accountProfile = {
      ...currentAccountProfile,
      ...(payload.firstName !== undefined
        ? { firstName: payload.firstName }
        : {}),
      ...(payload.lastName !== undefined ? { lastName: payload.lastName } : {}),
      ...(payload.avatarUrl !== undefined
        ? { avatarUrl: payload.avatarUrl }
        : {}),
    };
    const accountProfileChanged = !valuesEqual(
      accountProfile,
      currentAccountProfile,
    );
    const phoneChanged =
      payload.phone !== undefined &&
      String(payload.phone || "") !== String(currentAccount.phone || "");

    const currentMetadata = this.toPlainObject(profile).metadata || {};
    const details = currentMetadata.details || {};
    const nextDetails = {
      ...details,
      ...(payload.dateOfBirth !== undefined
        ? { dateOfBirth: payload.dateOfBirth }
        : {}),
      ...(payload.gender !== undefined ? { gender: payload.gender } : {}),
      ...(payload.address
        ? { address: { ...(details.address || {}), ...payload.address } }
        : {}),
      ...(payload.documents
        ? { documents: { ...(details.documents || {}), ...payload.documents } }
        : {}),
      ...(payload.payout
        ? { payout: { ...(details.payout || {}), ...payload.payout } }
        : {}),
    };
    const documents = nextDetails.documents || {};
    const payout = nextDetails.payout || {};
    const documentsChanged =
      payload.documents !== undefined &&
      !valuesEqual(documents, details.documents || {});
    const payoutChanged =
      payload.payout !== undefined &&
      !valuesEqual(payout, details.payout || {});
    const dateKey = (value) => value ? new Date(value).toISOString().slice(0, 10) : null;
    const personalDetailsChanged = phoneChanged ||
      (payload.dateOfBirth !== undefined && dateKey(payload.dateOfBirth) !== dateKey(details.dateOfBirth)) ||
      (payload.gender !== undefined && (payload.gender || null) !== (details.gender || null)) ||
      (payload.address !== undefined && !valuesEqual(nextDetails.address || {}, details.address || {}));
    const kycChanged = documentsChanged || personalDetailsChanged;
    const detailsChanged = !valuesEqual(nextDetails, details);

    if (!accountProfileChanged && !phoneChanged && !detailsChanged) {
      return this.getMyInfluencerProfile(actor);
    }

    const kycComplete = [
      documents.panCardUrl,
      documents.aadhaarCardUrl,
      documents.cancelledChequeUrl,
    ].every(Boolean);
    const bankComplete =
      payout.method === "upi"
        ? Boolean(payout.accountHolderName && payout.upiId)
        : Boolean(
            payout.accountHolderName &&
            payout.bankName &&
            payout.accountNumber &&
            payout.ifscCode,
          );
    const nextKycStatus = kycChanged
      ? kycComplete
        ? "submitted"
        : "not_submitted"
      : profile.kycStatus;
    const nextBankStatus = payoutChanged
      ? bankComplete
        ? "submitted"
        : "not_submitted"
      : profile.payoutProfileStatus;
    const hasSubmission =
      ["submitted", "verified"].includes(nextKycStatus) &&
      ["submitted", "verified"].includes(nextBankStatus);
    const verificationChanged = kycChanged || payoutChanged;
    await this.referralRepository.updateInfluencerProfile(
      this.getRecordId(profile),
      {
        metadata: {
          ...currentMetadata,
          details: nextDetails,
          ...(verificationChanged ? {
            verificationResubmission: {
              submittedAt: new Date().toISOString(),
              kycChanged,
              payoutChanged,
              reason: "Partner updated verification details; referral codes blocked pending approval",
            },
          } : {}),
        },
        ...(verificationChanged
          ? {
              onboardingStatus: hasSubmission
                ? "pending_admin_approval"
                : "pending_kyc",
              status: "pending",
              canCreateChildren: false,
            }
          : {}),
        ...(payoutChanged ? { payoutProfileStatus: nextBankStatus } : {}),
        ...(kycChanged ? { kycStatus: nextKycStatus } : {}),
      },
    );
    if (verificationChanged) {
      await this.referralRepository.updateReferralCodesByInfluencer(
        this.getRecordId(profile),
        { status: "suspended" },
      );
    }
    if (accountProfileChanged || phoneChanged) {
      await this.referralRepository.updateInfluencerAccount(accountId, {
        $set: {
          ...(accountProfileChanged ? { profile: accountProfile } : {}),
          ...(phoneChanged ? { phone: payload.phone } : {}),
        },
      });
    }
    return this.getMyInfluencerProfile(actor);
  }

  async getMyInfluencerAnalytics(actor = {}, query = {}) {
    const profile = await this.getMyInfluencerProfileOrThrow(actor);
    this.assertInfluencerOperational(profile, "view analytics");
    const dashboard = await this.getInfluencerDashboard(actor, query);
    let network = null;
    if (profile.influencerType === "parent" && profile.canCreateChildren) {
      network = await this.getMyInfluencerNetwork(actor, {
        ...query,
        page: 1,
        limit: 10,
      });
    }
    return {
      summary: dashboard.summaryCards,
      dailyEarnings: dashboard.charts?.dailyEarnings || [],
      orderStatus: dashboard.charts?.orderStatus || [],
      referralOrderStatus: dashboard.charts?.referralOrderStatus || [],
      codePerformance: dashboard.codePerformance || [],
      recentOrders: dashboard.recentOrders || [],
      bonusTargets: dashboard.bonusTargets || [],
      networkSummary: network?.summary || null,
      topChildren: network?.children || [],
    };
  }

  async getMyBonusProgress(actor = {}, query = {}) {
    const profile = await this.getMyInfluencerProfileOrThrow(actor);
    this.assertInfluencerOperational(profile, "view bonus progress");
    return this.getBonusProgressReport({
      ...query,
      influencerId: this.getRecordId(profile),
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    });
  }

  async getSummaryReport() {
    // Keep the admin overview consistent with the influencer dashboard even
    // when the periodic worker has not run yet (for example after a restart).
    await this.reconcileInfluencerReferralOrderStatuses();
    await this.releaseAllMaturedInfluencerCoins();

    const [
      totalInfluencers,
      activeInfluencers,
      parentInfluencers,
      totalCodes,
      activeCodes,
      orderTotals,
      ledgerTotals,
      walletTotals,
      pendingPayouts,
      bonusTotals,
    ] = await Promise.all([
      this.referralRepository.countInfluencers(),
      this.referralRepository.countInfluencers({ status: "active" }),
      this.referralRepository.countInfluencers({ influencerType: "parent" }),
      this.referralRepository.countCodes(),
      this.referralRepository.countCodes({ status: "active" }),
      this.referralRepository.aggregateOrderTotals(),
      this.referralRepository.aggregateLedgerTotals(),
      this.referralRepository.aggregateWalletTotals(),
      this.referralRepository.listPayoutRequests({
        status: "pending",
        limit: 1,
      }),
      this.referralRepository.aggregateBonusAchievementTotals(),
    ]);

    return {
      influencers: {
        total: totalInfluencers,
        active: activeInfluencers,
        parents: parentInfluencers,
        children: Math.max(totalInfluencers - parentInfluencers, 0),
      },
      codes: {
        total: totalCodes,
        active: activeCodes,
      },
      orders: {
        total: Number(orderTotals.orderCount || 0),
        eligibleAmount: Number(orderTotals.eligibleAmount || 0),
        discountAmount: Number(orderTotals.discountAmount || 0),
      },
      commissions: {
        totalEntries: Number(ledgerTotals.ledgerCount || 0),
        amount: Number(ledgerTotals.commissionAmount || 0),
      },
      wallets: {
        lockedBalance: Number(walletTotals.pendingBalance || 0),
        pendingBalance: Number(walletTotals.pendingBalance || 0),
        availableBalance: Number(walletTotals.availableBalance || 0),
        reservedBalance: Number(walletTotals.reservedBalance || 0),
        withdrawnBalance: Number(walletTotals.paidBalance || 0),
        paidBalance: Number(walletTotals.paidBalance || 0),
        reversedBalance: Number(walletTotals.reversedBalance || 0),
      },
      payouts: {
        pending: pendingPayouts.total || 0,
      },
      bonuses: {
        achievements: Number(bonusTotals.achievementCount || 0),
        totalCoins: Number(bonusTotals.bonusCoins || 0),
        lockedCoins: Number(bonusTotals.lockedCoins || 0),
        releasedCoins: Number(bonusTotals.releasedCoins || 0),
      },
    };
  }

  async getHierarchyReport() {
    const profiles = await this.referralRepository.listAllInfluencerProfiles();
    const enriched = await Promise.all(
      profiles.map((profile) => this.enrichInfluencer(profile)),
    );
    const byId = new Map(
      enriched.map((profile) => [
        profile.id,
        {
          ...profile,
          children: [],
        },
      ]),
    );

    const roots = [];
    byId.forEach((node) => {
      const parentId = node.parentInfluencerId;
      if (parentId && byId.has(parentId)) {
        byId.get(parentId).children.push(node);
      } else {
        roots.push(node);
      }
    });

    return {
      roots,
      total: enriched.length,
      maxLevel: enriched.reduce(
        (max, item) => Math.max(max, Number(item.level || 1)),
        1,
      ),
    };
  }

  async listFraudReviews(query = {}) {
    const result = await this.referralRepository.listFraudReviews({
      ...query,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    });
    return {
      items: result.items.map((item) => this.toPlainObject(item)),
      total: result.total,
      page: Number(query.page || 1),
      limit: Number(query.limit || 50),
    };
  }
}

module.exports = { ReferralService };
