const express = require("express");
const { authenticateForStatus, authenticateOptional } = require("../../../shared/middleware/authenticate");
const { catchErrors } = require("../../../shared/middleware/catch-errors");
const { checkInput } = require("../../../shared/middleware/check-input");
const { SupportController } = require("../controllers/support.controller");
const { SupportAiController } = require("../controllers/support-ai.controller");
const {
  createSupportQuerySchema,
  createPublicSupportQuerySchema,
  listMySupportQueriesSchema,
  replySupportQuerySchema,
  supportQueryParamSchema,
  aiSupportChatSchema,
} = require("../validation/support.validation");

const supportRoutes = express.Router();
const supportController = new SupportController();
const supportAiController = new SupportAiController();

supportRoutes.post(
  "/ai-chat",
  authenticateOptional,
  checkInput(aiSupportChatSchema),
  catchErrors(supportAiController.chat),
);

supportRoutes.get(
  "/queries",
  authenticateForStatus,
  checkInput(listMySupportQueriesSchema),
  catchErrors(supportController.listMine),
);

supportRoutes.post(
  "/queries",
  authenticateForStatus,
  checkInput(createSupportQuerySchema),
  catchErrors(supportController.createQuery),
);

supportRoutes.post(
  "/public-queries",
  checkInput(createPublicSupportQuerySchema),
  catchErrors(supportController.createPublicQuery),
);

supportRoutes.get(
  "/queries/:queryId",
  authenticateForStatus,
  checkInput(supportQueryParamSchema),
  catchErrors(supportController.getMine),
);

supportRoutes.post(
  "/queries/:queryId/replies",
  authenticateForStatus,
  checkInput(replySupportQuerySchema),
  catchErrors(supportController.replyMine),
);

module.exports = { supportRoutes };
