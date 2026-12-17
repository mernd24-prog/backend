const path = require("node:path");
const swaggerUi = require("swagger-ui-express");
const { env } = require("../../config/env");

const specificationPath = path.resolve(
  __dirname,
  "../../../docs/swagger/openapi.json",
);

function registerSwagger(app) {
  const prefix = env.apiPrefix.replace(/\/$/, "");
  const documentUrl = `${prefix}/openapi.json`;
  const specification = require(specificationPath);
  const document = {
    ...specification,
    paths: Object.fromEntries(
      Object.entries(specification.paths).map(([url, operations]) => [
        url.replace(/^\/api\/v1(?=\/|$)/, prefix),
        operations,
      ]),
    ),
  };
  app.get(documentUrl, (_req, res) => res.json(document));
  // Assets and initializer are local, so Helmet's default CSP remains effective.
  app.use(
    `${prefix}/docs`,
    swaggerUi.serve,
    swaggerUi.setup(null, {
      swaggerOptions: {
        url: documentUrl,
        validatorUrl: null,
        persistAuthorization: false,
        displayRequestDuration: true,
        docExpansion: "none",
        filter: true,
        defaultModelsExpandDepth: -1,
      },
      customSiteTitle: "Ecommerce API Swagger",
    }),
  );
}

module.exports = { registerSwagger };
