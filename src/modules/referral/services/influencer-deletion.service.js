const { mongoose } = require("../../../infrastructure/mongo/mongo-client");
const models = require("../models/referral.model");
const { UserModel } = require("../../user/models/user.model");
const { AuditLogModel } = require("../../../shared/logger/audit-log.model");
const { AppError } = require("../../../shared/errors/app-error");

class InfluencerDeletionService {
  constructor({ database = mongoose, collections = models, users = UserModel, audit = AuditLogModel } = {}) {
    Object.assign(this, { database, collections, users, audit });
  }

  async transaction(callback) {
    const session = await this.database.startSession();
    try {
      let result;
      await session.withTransaction(async () => { result = await callback(session); });
      return result;
    } catch (error) {
      if (error.code === 20 || /Transaction numbers are only allowed|replica set/i.test(error.message || "")) {
        throw new AppError("Account deletion requires MongoDB transaction support. No partial deletion was applied.", 503);
      }
      throw error;
    } finally { await session.endSession(); }
  }

  async identity(profile, session) {
    const ids = [profile.accountId, profile.userId].filter(Boolean).map(String);
    let account = profile.accountId ? await this.collections.InfluencerAccountModel.findById(profile.accountId).session(session) : null;
    if (!account && profile.userId) account = await this.collections.InfluencerAccountModel.findById(profile.userId).session(session);
    return { account, ids };
  }

  async softDelete(actor, payload = {}) {
    if (actor.role !== "influencer") throw new AppError("Only an influencer can delete their own influencer account", 403);
    if (payload.confirmDeletion !== true) throw new AppError("Confirm account deletion before continuing", 400);
    return this.transaction(async session => {
      const actorId = String(actor.userId || actor.sub || "");
      if (!actorId) throw new AppError("Authentication required", 401);
      const profile = await this.collections.InfluencerProfileModel.findOne({ $or: [{ accountId: actorId }, { userId: actorId }] }).session(session);
      if (!profile) throw new AppError("Influencer profile not found", 404);
      const influencerId = String(profile._id);
      if (profile.deletedAt || profile.status === "deleted") return { influencerId, deleted: true, deletionType: "soft", alreadyDeleted: true };
      const { account } = await this.identity(profile, session);
      if (account && String(account._id) !== actorId) throw new AppError("Use the influencer account session to delete this account", 403);
      const now = new Date();
      const deletion = { deletedAt: now, deletedBy: actorId, deletionReason: payload.reason || null };
      await this.collections.InfluencerProfileModel.updateOne({ _id: profile._id }, {
        $set: { ...deletion, status: "deleted", canCreateChildren: false },
        $unset: { childRegistrationCode: 1 },
      }, { session });
      if (account) await this.collections.InfluencerAccountModel.updateOne({ _id: account._id }, {
        $set: { ...deletion, accountStatus: "deleted", refreshSessions: [] }, $inc: { sessionVersion: 1, tokenVersion: 1 },
      }, { session });
      else await this.users.updateOne({ _id: actorId }, { $set: { refreshSessions: [] }, $inc: { sessionVersion: 1, tokenVersion: 1 } }, { session });
      await this.collections.InfluencerCodeModel.updateMany({ influencerId }, { $set: { status: "inactive" } }, { session });
      await this.audit.create([{ actorId, method: "DELETE", path: "/influencer/referral/account", statusCode: 200,
        eventName: "influencer.account_soft_deleted", targetType: "influencer", targetId: influencerId,
        beforeStatus: profile.status, afterStatus: "deleted", reason: payload.reason || null,
      }], { session });
      return { influencerId, deleted: true, deletionType: "soft", deletedAt: now, sessionsRevoked: true };
    });
  }

  async permanentDelete(influencerId, actor, payload = {}) {
    if (!["admin", "sub-admin", "super-admin"].includes(actor.role)) throw new AppError("Only platform admins can permanently delete an influencer", 403);
    if (!/^[a-f\d]{24}$/i.test(influencerId || "")) throw new AppError("Invalid influencer profile ID", 400);
    if (payload.confirmPermanentDelete !== true || !String(payload.reason || "").trim()) throw new AppError("Permanent deletion confirmation and reason are required", 400);
    return this.transaction(async session => {
      const m = this.collections;
      const profile = await m.InfluencerProfileModel.findById(influencerId).session(session);
      if (!profile) return { influencerId, deleted: true, deletionType: "permanent", alreadyDeleted: true };
      // Never cascade into someone else's account or hierarchy implicitly.
      const dependants = await m.InfluencerProfileModel.countDocuments({ _id: { $ne: profile._id }, $or: [
        { parentInfluencerId: influencerId }, { rootInfluencerId: influencerId }, { originalParentInfluencerId: influencerId }, { path: influencerId },
      ] }).session(session);
      if (dependants) throw new AppError("Reassign or delete linked referral partners before permanently deleting this account", 409,
        { dependentPartners: dependants }, "INFLUENCER_HAS_DEPENDANTS");
      const pending = await m.InfluencerPayoutRequestModel.countDocuments({ influencerId, status: { $in: ["pending", "approved", "processing"] } }).session(session);
      if (pending) throw new AppError("Resolve pending or processing withdrawals before permanent deletion", 409,
        { pendingWithdrawals: pending }, "INFLUENCER_PAYOUT_UNRESOLVED");
      const wallet = await m.InfluencerWalletModel.findOne({ influencerId }).session(session);
      if (Number(wallet?.reservedBalance || 0) !== 0) throw new AppError("Resolve the reserved withdrawal balance before permanent deletion", 409,
        { reservedCoins: wallet.reservedBalance }, "INFLUENCER_PAYOUT_UNRESOLVED");
      const orders = await m.ReferralOrderModel.find({ codeOwnerInfluencerId: influencerId }).select("_id").session(session);
      const orderIds = orders.map(order => String(order._id));
      const foreignLedger = orderIds.length ? await m.ReferralCommissionLedgerModel.countDocuments({ referralOrderId: { $in: orderIds }, influencerId: { $ne: influencerId } }).session(session) : 0;
      if (foreignLedger) throw new AppError("These referral orders contain another partner's commissions. Resolve their shared records before permanent deletion", 409,
        { sharedCommissionEntries: foreignLedger }, "INFLUENCER_SHARED_FINANCIAL_RECORDS");
      const { account, ids } = await this.identity(profile, session);
      if (account) {
        const otherProfiles = await m.InfluencerProfileModel.countDocuments({ _id: { $ne: profile._id }, $or: [{ accountId: String(account._id) }, { userId: String(account._id) }] }).session(session);
        if (otherProfiles) throw new AppError("This login is shared with another influencer profile", 409);
      }
      const counts = {};
      const remove = async (name, filter) => {
        const result = await m[name].deleteMany(filter, { session });
        counts[name] = result.deletedCount;
      };
      await remove("InfluencerCodeModel", { influencerId });
      await remove("ReferralCommissionLedgerModel", { influencerId });
      await remove("InfluencerPayoutRequestModel", { influencerId });
      await remove("InfluencerWalletModel", { influencerId });
      await remove("InfluencerBonusAchievementModel", { influencerId });
      await remove("ReferralFraudReviewModel", { $or: [{ influencerId }, { referralOrderId: { $in: orderIds } }] });
      await remove("ReferralOrderModel", { codeOwnerInfluencerId: influencerId });
      await m.ReferralOrderModel.updateMany({ directParentInfluencerId: influencerId }, { $set: { directParentInfluencerId: null } }, { session });
      await m.ReferralOrderModel.updateMany({ overrideInfluencerId: influencerId }, { $set: { overrideInfluencerId: null } }, { session });
      await m.InfluencerProfileModel.deleteOne({ _id: profile._id }, { session });
      if (account) await m.InfluencerAccountModel.deleteOne({ _id: account._id }, { session });
      // Legacy User records can also own customer orders. They are not deleted.
      if (!account && ids.length) await this.users.updateMany({ _id: { $in: ids } }, {
        $set: { refreshSessions: [] }, $inc: { sessionVersion: 1, tokenVersion: 1 },
      }, { session });
      await this.audit.create([{ actorId: actor.userId || actor.sub, method: "DELETE", path: `/admin/referral/influencers/${influencerId}`,
        statusCode: 200, eventName: "influencer.account_permanently_deleted", targetType: "influencer", targetId: influencerId,
        beforeStatus: profile.status, afterStatus: "permanently_deleted", reason: payload.reason,
        metadata: { counts, dedicatedAccountDeleted: Boolean(account), legacyCustomerPreserved: !account },
      }], { session });
      return { influencerId, deleted: true, deletionType: "permanent", relatedRecordsDeleted: counts,
        dedicatedAccountDeleted: Boolean(account), legacyCustomerPreserved: !account };
    });
  }
}

module.exports = { InfluencerDeletionService };
