module.exports = {
  id: "060-seller-bank-verifications",
  async up({ queryInterface, transaction }) {
    await queryInterface.sequelize.query(`
      CREATE TABLE IF NOT EXISTS seller_bank_verifications (
        id UUID PRIMARY KEY,
        seller_id VARCHAR(64) NOT NULL,
        organization_id UUID NOT NULL REFERENCES seller_organizations(id),
        bank_fingerprint VARCHAR(64) NOT NULL,
        mode VARCHAR(16) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'not_submitted',
        stage VARCHAR(32),
        contact_id VARCHAR(128),
        fund_account_id VARCHAR(128),
        validation_id VARCHAR(128),
        beneficiary_name VARCHAR(256),
        message TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        verified_at TIMESTAMPTZ,
        reviewed_by VARCHAR(64),
        review_note TEXT,
        history JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (organization_id, bank_fingerprint, mode)
      );
      CREATE INDEX IF NOT EXISTS idx_seller_bank_verifications_pending
        ON seller_bank_verifications(status, updated_at);
    `, { transaction });
  },
  async down({ queryInterface, transaction }) {
    await queryInterface.dropTable("seller_bank_verifications", { transaction });
  },
};
