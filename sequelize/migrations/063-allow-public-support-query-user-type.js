"use strict";

module.exports = {
  id: "063-allow-public-support-query-user-type",

  async up({ queryInterface, transaction }) {
    await queryInterface.sequelize.query(
      "ALTER TABLE support_queries DROP CONSTRAINT IF EXISTS support_queries_user_type_chk",
      { transaction },
    );
    await queryInterface.sequelize.query(
      "ALTER TABLE support_queries ADD CONSTRAINT support_queries_user_type_chk CHECK (user_type IN ('customer', 'seller', 'public'))",
      { transaction },
    );
  },

  async down({ queryInterface, transaction }) {
    await queryInterface.sequelize.query(
      "ALTER TABLE support_queries DROP CONSTRAINT IF EXISTS support_queries_user_type_chk",
      { transaction },
    );
    await queryInterface.sequelize.query(
      "ALTER TABLE support_queries ADD CONSTRAINT support_queries_user_type_chk CHECK (user_type IN ('customer', 'seller'))",
      { transaction },
    );
  },
};
