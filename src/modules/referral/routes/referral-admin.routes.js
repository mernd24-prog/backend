const express = require("express");
const {
  ReferralAdminController,
} = require("../controllers/referral-admin.controller");
const { catchErrors } = require("../../../shared/middleware/catch-errors");
const { checkInput } = require("../../../shared/middleware/check-input");
const { allowPermissions } = require("../../../shared/middleware/access");
const {
  listInfluencersSchema,
  deleteInfluencerSchema,
  listBrandAssociatesByParentSchema,
  listProductAmountsSchema,
  upsertProductAmountSchema,
  productAmountIdSchema,
  createParentInfluencerSchema,
  createChildInfluencerSchema,
  updateInfluencerStatusSchema,
  updateInfluencerProfileSchema,
  updateInfluencerChildPermissionSchema,
  reviewInfluencerVerificationSchema,
  promoteInfluencerSchema,
  listCodesSchema,
  createCodeSchema,
  updateCodeSchema,
  listOrdersSchema,
  listCommissionsSchema,
  listPayoutsSchema,
  payoutActionSchema,
  listRulesSchema,
  upsertRulesSchema,
  listBonusRulesSchema,
  createBonusRuleSchema,
  updateBonusRuleSchema,
  listBonusAchievementsSchema,
  bonusProgressSchema,
  evaluateBonusRulesSchema,
  emptySchema,
  listFraudReviewsSchema,
} = require("../validation/referral-admin.validation");

const referralAdminRoutes = express.Router();
const referralAdminController = new ReferralAdminController();
referralAdminRoutes.delete("/influencers/:influencerId", allowPermissions("referral:delete"),
  checkInput(deleteInfluencerSchema), catchErrors(referralAdminController.deleteInfluencer));

referralAdminRoutes.get(
  "/product-amounts",
  checkInput(listProductAmountsSchema),
  catchErrors(referralAdminController.listProductAmounts),
);
referralAdminRoutes.put(
  "/product-amounts",
  checkInput(upsertProductAmountSchema),
  catchErrors(referralAdminController.upsertProductAmount),
);
referralAdminRoutes.delete(
  "/product-amounts/:configId",
  checkInput(productAmountIdSchema),
  catchErrors(referralAdminController.deleteProductAmount),
);

referralAdminRoutes.get(
  "/influencers",
  checkInput(listInfluencersSchema),
  catchErrors(referralAdminController.listInfluencers),
);
referralAdminRoutes.post(
  "/influencers/parents",
  checkInput(createParentInfluencerSchema),
  catchErrors(referralAdminController.createParentInfluencer),
);
referralAdminRoutes.get(
  "/influencers/:parentId/brand-associates",
  checkInput(listBrandAssociatesByParentSchema),
  catchErrors(referralAdminController.listBrandAssociatesByParent),
);
referralAdminRoutes.post(
  "/influencers/:parentId/children",
  checkInput(createChildInfluencerSchema),
  catchErrors(referralAdminController.createChildInfluencer),
);
referralAdminRoutes.patch(
  "/influencers/:influencerId/profile",
  checkInput(updateInfluencerProfileSchema),
  catchErrors(referralAdminController.updateInfluencerProfile),
);
referralAdminRoutes.patch(
  "/influencers/:influencerId/status",
  checkInput(updateInfluencerStatusSchema),
  catchErrors(referralAdminController.updateInfluencerStatus),
);
referralAdminRoutes.patch(
  "/influencers/:influencerId/child-permission",
  checkInput(updateInfluencerChildPermissionSchema),
  catchErrors(referralAdminController.updateInfluencerChildPermission),
);
referralAdminRoutes.patch(
  "/influencers/:influencerId/verification",
  checkInput(reviewInfluencerVerificationSchema),
  catchErrors(referralAdminController.reviewInfluencerVerification),
);
referralAdminRoutes.patch(
  "/influencers/:influencerId/promote",
  checkInput(promoteInfluencerSchema),
  catchErrors(referralAdminController.promoteInfluencer),
);

referralAdminRoutes.get(
  "/codes",
  checkInput(listCodesSchema),
  catchErrors(referralAdminController.listCodes),
);
referralAdminRoutes.post(
  "/codes",
  checkInput(createCodeSchema),
  catchErrors(referralAdminController.createCode),
);
referralAdminRoutes.patch(
  "/codes/:codeId",
  checkInput(updateCodeSchema),
  catchErrors(referralAdminController.updateCode),
);

referralAdminRoutes.get(
  "/orders",
  checkInput(listOrdersSchema),
  catchErrors(referralAdminController.listOrders),
);
referralAdminRoutes.get(
  "/commissions",
  checkInput(listCommissionsSchema),
  catchErrors(referralAdminController.listCommissions),
);
referralAdminRoutes.get(
  "/payouts",
  checkInput(listPayoutsSchema),
  catchErrors(referralAdminController.listPayouts),
);
referralAdminRoutes.patch(
  "/payouts/:payoutId/approve",
  checkInput(payoutActionSchema),
  catchErrors(referralAdminController.approvePayout),
);
referralAdminRoutes.patch(
  "/payouts/:payoutId/reject",
  checkInput(payoutActionSchema),
  catchErrors(referralAdminController.rejectPayout),
);
referralAdminRoutes.patch(
  "/payouts/:payoutId/paid",
  checkInput(payoutActionSchema),
  catchErrors(referralAdminController.markPayoutPaid),
);

referralAdminRoutes.get(
  "/rules",
  checkInput(listRulesSchema),
  catchErrors(referralAdminController.getRules),
);
referralAdminRoutes.put(
  "/rules",
  checkInput(upsertRulesSchema),
  catchErrors(referralAdminController.upsertRules),
);

referralAdminRoutes.get(
  "/bonus-rules",
  checkInput(listBonusRulesSchema),
  catchErrors(referralAdminController.listBonusRules),
);
referralAdminRoutes.post(
  "/bonus-rules",
  checkInput(createBonusRuleSchema),
  catchErrors(referralAdminController.createBonusRule),
);
referralAdminRoutes.patch(
  "/bonus-rules/:ruleId",
  checkInput(updateBonusRuleSchema),
  catchErrors(referralAdminController.updateBonusRule),
);
referralAdminRoutes.post(
  "/bonus-rules/evaluate",
  checkInput(evaluateBonusRulesSchema),
  catchErrors(referralAdminController.evaluateBonusRules),
);
referralAdminRoutes.get(
  "/bonus-achievements",
  checkInput(listBonusAchievementsSchema),
  catchErrors(referralAdminController.listBonusAchievements),
);
referralAdminRoutes.get(
  "/reports/bonus-progress",
  checkInput(bonusProgressSchema),
  catchErrors(referralAdminController.bonusProgressReport),
);

referralAdminRoutes.get(
  "/reports/summary",
  checkInput(emptySchema),
  catchErrors(referralAdminController.summaryReport),
);
referralAdminRoutes.get(
  "/reports/hierarchy",
  checkInput(emptySchema),
  catchErrors(referralAdminController.hierarchyReport),
);
referralAdminRoutes.get(
  "/fraud",
  checkInput(listFraudReviewsSchema),
  catchErrors(referralAdminController.listFraudReviews),
);

module.exports = { referralAdminRoutes };
