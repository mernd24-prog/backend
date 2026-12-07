"use strict";

module.exports = {
  id: "062-allow-public-support-queries",

  async up({ queryInterface, transaction }) {
    await queryInterface.sequelize.query(
      "ALTER TABLE support_queries ALTER COLUMN user_id DROP NOT NULL",
      { transaction },
    );
  },

  async down({ queryInterface, transaction }) {
    await queryInterface.sequelize.query(
      "ALTER TABLE support_queries ALTER COLUMN user_id SET NOT NULL",
      { transaction },
    );
  },
};
