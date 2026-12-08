const assert = require("node:assert/strict");
const { test } = require("node:test");
// Exercise subscribers without opening Redis connections or sending real mail.
const queueFactoryPath = require.resolve("../src/shared/queues/queue-factory");
require.cache[queueFactoryPath] = {
  id: queueFactoryPath,
  filename: queueFactoryPath,
  loaded: true,
  exports: { createQueue: () => ({ add: async () => {} }) },
};
const { SupportService } = require("../src/modules/support/services/support.service");
const { NotificationService } = require("../src/modules/notification/services/notification.service");
const { eventPublisher } = require("../src/infrastructure/events/event-publisher");
const { resolveNotificationContent } = require("../src/modules/notification/services/notification-content");
const { renderEmailTemplate } = require("../src/modules/notification/services/email-template-catalog");

test("customer and seller status changes and admin replies queue emails with the admin message", async () => {
  const notifications = Object.create(NotificationService.prototype);
  const emails = [];
  notifications.createNotification = async () => {};
  notifications.queueCommerceSmsForUser = async () => {};
  notifications.extractSellerRecipientIds = () => [];
  notifications.queueEmailForUser = async (userId, email) => emails.push({ userId, ...email });
  const originalPublish = eventPublisher.publish;
  eventPublisher.publish = async (event) => {
    const recipientType = event.payload.recipientType;
    assert.ok(notifications.shouldQueueEmail(event.eventName, recipientType, event.payload));
    await notifications.queueEmailForUser(event.payload.buyerId, {
      eventName: event.eventName, recipientType, payload: event.payload,
    });
  };
  try {
    for (const userType of ["customer", "seller"]) {
      let query = {
        queryId: `${userType}-ticket`, userId: `${userType}-owner`, userType,
        userEmail: `${userType}@example.com`, subject: "Order question",
        category: "ORDER_ISSUE", status: "pending",
      };
      const service = new SupportService({
        supportRepository: {
          findByQueryId: async () => ({ ...query }),
          updateStatus: async (id, patch) => (query = { ...query, ...patch }),
        },
        sellerOrganizationRepository: {}, notificationService: notifications,
      });
      for (const status of ["in_progress", "resolved", "closed", "pending"]) {
        const before = emails.length;
        await service.updateStatus(query.queryId, { status, adminNotes: `Update <${status}> & details` });
        assert.equal(emails.length, before + 1);
        const email = emails.at(-1);
        assert.equal(email.userId, query.userId);
        assert.equal(email.recipientType, userType === "seller" ? "seller" : "buyer");
        assert.equal(email.payload.recipientEmail, query.userEmail);
        const content = resolveNotificationContent(email.eventName, email.payload, email.recipientType);
        const rendered = renderEmailTemplate({ ...email, templateKey: content.templateKey });
        assert.ok(rendered.html.includes(query.queryId));
        assert.ok(rendered.html.includes(`Update &lt;${status}&gt; &amp; details`));
        await service.updateStatus(query.queryId, { status, adminNotes: query.adminNotes });
        assert.equal(emails.length, before + 1);
      }
      const before = emails.length;
      await service.updateStatus(query.queryId, { status: query.status, adminNotes: "Additional reply" });
      assert.equal(emails.length, before + 1);
      assert.equal(emails.at(-1).payload.adminMessage, "Additional reply");
    }
  } finally {
    eventPublisher.publish = originalPublish;
  }
});
