const { logger } = require("../shared/logger/logger");
const { createWorker } = require("../shared/queues/queue-factory");
const { sendMail } = require("../infrastructure/mail/mailer");
const { notificationMailService } = require("../modules/notification/services/notification-mail.service");
const { renderEmailTemplate } = require("../modules/notification/services/email-template-catalog");
const { env } = require("../config/env");
const { TaxService } = require("../modules/tax/services/tax.service");
const { NotificationQueueModel } = require("../modules/notification/models/notification-preference.model");
const { StockNotificationRepository } = require("../modules/stock-notification/repositories/stock-notification.repository");
const { smsService } = require("../infrastructure/msg/sms");

let registered = false;
let workers = [];

function registerWorkers() {
  if (registered) {
    return;
  }

  registered = true;
  const { campaignService } = require("../modules/notification/services/notification-campaign.service");
  const { NotificationDeliveryModel, NotificationCampaignModel } = require("../modules/notification/models/notification-campaign.model");
  const campaignWorker = createWorker("notification-campaigns", job =>
    job.name === "retry-failed" ? campaignService.retryFailed(job.data) : campaignService.expand(job.data),
    { concurrency: 1, limiter: { max: 1, duration: 1000 } });
  const bulkWorker = createWorker("notification-bulk-delivery", job => campaignService.deliver(job.data),
    { concurrency: 2, limiter: { max: 5, duration: 1000 } });
  bulkWorker.on("failed", (job, error) => {
    if (job && job.attemptsMade >= (job.opts.attempts || 1)) {
      NotificationDeliveryModel.updateOne({ _id: job.data.deliveryId },
        { status: "failed", lastError: String(error.message).slice(0, 1000) })
        .catch(err => logger.error({ err }, "Failed to persist bulk delivery failure"));
    }
  });
  campaignWorker.on("failed", (job, error) => {
    if (job && job.attemptsMade >= (job.opts.attempts || 1)) {
      NotificationCampaignModel.updateOne({ _id: job.data.campaignId },
        { status: "failed", lastError: String(error.message).slice(0, 1000) })
        .catch(err => logger.error({ err }, "Failed to persist campaign failure"));
    }
  });
  workers = [
    createWorker("kyc-documents", job => require("../modules/seller/services/kyc-document.service").kycDocumentService.process(job), { concurrency: 2 }),
    createWorker("seller-profile-sync", job => require("../modules/seller/services/seller.service").sellerService.processProfileSync(job), { concurrency: 2 }),
    campaignWorker,
    bulkWorker,
    createWorker(
      "notifications",
      async (job) => {
        if (job.name === "business-event") return require("../modules/notification/services/publish-use-case").deliverUseCaseEvent(job.data);
        if (job.name === "mobile-push") return require("../modules/notification/services/mobile-push.service").sendPush(job.data);
        if (job.name === "welcome-email") {
          const template = renderEmailTemplate({
            templateKey: "account_welcome",
            recipientType: "customer",
            payload: { email: job.data.email, customerName: job.data.customerName, action: "account_created" },
          });
          await sendMail({
            to: job.data.email,
            subject: template.subject,
            text: template.text,
            html: template.html,
          });
        }
        if (job.name === "templated-email") {
          const { deliverNotificationEmail } = require("../modules/notification/services/notification-email-delivery");
          const { NotificationPreferenceModel } = require("../modules/notification/models/notification-preference.model");
          const { notificationQueue } = require("../modules/notification/services/notification.service");
          return deliverNotificationEmail(job.data, {
            lookupPreference: userId => NotificationPreferenceModel.findOne({ userId }).lean(),
            lookupDispatch: id => NotificationQueueModel.findById(id).lean(),
            updateDispatch: (id, patch) => NotificationQueueModel.updateOne({ _id: id }, { $set: patch, $inc: { attempts: patch.status === "sending" ? 1 : 0 } }),
            send: data => notificationMailService.sendTemplatedMail(data),
            defer: (data, delay) => notificationQueue.add("templated-email", data, { jobId: `deferred-${data.dispatchId || job.id}-${Date.now()}`, delay }),
          });
        }
        if (job.name === "direct-email") {
          return sendMail(job.data);
        }
        if (job.name === "templated-sms") {
          return smsService.sendTemplate(job.data);
        }
        if (job.name === "stock-notification-email") {
          const repository = new StockNotificationRepository();
          try {
            const result = await sendMail(job.data);
            if (job.data.notificationId) {
              await repository.markNotified(job.data.notificationId);
            }
            return result;
          } catch (error) {
            if (job.data.notificationId) {
              await repository.markFailed(job.data.notificationId, error.message);
            }
            throw error;
          }
        }
        if (job.name === "tax-document-email") {
          const queueItem = await NotificationQueueModel.findById(job.data.dispatchId);
          if (!queueItem) return null;
          return new TaxService().sendQueuedTaxDocument(queueItem, job.data.rendered || {});
        }
        return null;
      },
      {
        concurrency: env.smtp.queue.concurrency,
        limiter: {
          max: env.smtp.queue.maxPerInterval,
          duration: env.smtp.queue.intervalMs,
        },
      },
    ),
  ];
  workers.forEach((worker) => {
    worker.on("error", (error) => {
      logger.error({ err: error, queue: worker.name }, "BullMQ worker error");
    });
    worker.on("failed", (job, error) => {
      logger.error(
        { err: error, queue: worker.name, jobId: job?.id, jobName: job?.name },
        "BullMQ job failed",
      );
    });
  });
  logger.info({ mailQueue: env.smtp.queue }, "BullMQ workers registered");
}

async function closeWorkers() {
  const activeWorkers = [...workers];
  workers = [];
  registered = false;
  await Promise.allSettled(activeWorkers.map((worker) => worker.close()));
  await require('../modules/seller/services/document-ocr.service').closeDocumentOcr();
}

module.exports = { registerWorkers, closeWorkers };
