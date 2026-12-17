// Standalone documentation server; no database, queue or application boot required.
const express = require("express");
const helmet = require("helmet");
const { registerSwagger } = require("../../src/api/swagger/register-swagger");
const { env } = require("../../src/config/env");
const app = express();
app.use(helmet());
registerSwagger(app);
const port = Number(process.env.SWAGGER_PORT || 4001);
app.listen(port, "127.0.0.1", () =>
  console.log(`Swagger UI: http://127.0.0.1:${port}${env.apiPrefix}/docs/`),
);
