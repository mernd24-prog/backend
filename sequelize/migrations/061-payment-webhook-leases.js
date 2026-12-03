module.exports = {
  id: "061-payment-webhook-leases",
  async up({ queryInterface, transaction }) {
    await queryInterface.sequelize.query(`
      ALTER TABLE payment_webhook_events ADD COLUMN IF NOT EXISTS processing_started_at TIMESTAMPTZ;
      ALTER TABLE payment_webhook_events ADD COLUMN IF NOT EXISTS processing_token UUID;
      ALTER TABLE payment_webhook_events ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
      CREATE INDEX IF NOT EXISTS idx_payment_webhook_recovery ON payment_webhook_events(status, updated_at);
    `, { transaction });
  },
  async down({ queryInterface, transaction }) {
    await queryInterface.sequelize.query(`
      DROP INDEX IF EXISTS idx_payment_webhook_recovery;
      ALTER TABLE payment_webhook_events DROP COLUMN IF EXISTS processing_started_at;
      ALTER TABLE payment_webhook_events DROP COLUMN IF EXISTS processing_token;
      ALTER TABLE payment_webhook_events DROP COLUMN IF EXISTS updated_at;
    `, { transaction });
  },
};
