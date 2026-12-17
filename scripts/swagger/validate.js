const assert = require("node:assert/strict");
const path = require("node:path");
const SwaggerParser = require("@apidevtools/swagger-parser");
const spec = require("../../docs/swagger/openapi.json");
const coverage = require("../../docs/swagger/coverage.json");
async function main() {
  await SwaggerParser.validate(
    path.resolve(__dirname, "../../docs/swagger/openapi.json"),
  );
  assert.equal(
    coverage.unmountedRouteFiles.length,
    0,
    "Some route files were omitted",
  );
  const operations = Object.entries(spec.paths).flatMap(([url, methods]) =>
    Object.entries(methods).map(([method, op]) => ({ url, method, op })),
  );
  assert.equal(operations.length, coverage.documentedOperations);
  assert.equal(
    new Set(operations.map(({ op }) => op.operationId)).size,
    operations.length,
    "Operation IDs must be unique",
  );
  assert.equal(
    coverage.registrations + 7 - coverage.collisions.length,
    operations.length,
  );
  for (const { url, op } of operations) {
    for (const [, name] of url.matchAll(/\{([^}]+)\}/g))
      assert(
        op.parameters?.some(
          (p) => p.in === "path" && p.name === name && p.required,
        ),
        `Missing path parameter ${url}: ${name}`,
      );
  }
  assert(spec.paths["/api/v1/auth/seller/reset-password"].post.requestBody);
  assert(spec.paths["/api/v1/admin/carts/{cartId}"].delete.requestBody);
  assert(
    spec.paths["/api/v1/sellers/me/ca-analytics/summary"].get.security.length,
  );
  assert(spec.paths["/api/v1/loyalty/points"].post.requestBody);
  assert(
    spec.paths["/api/v1/file-uploader/upload-multi"].post.requestBody.content[
      "multipart/form-data"
    ].schema.properties.file.type === "array",
  );
  assert(
    spec.paths["/ops-live/recording/{action}"].post.parameters.some(
      (p) => p.name === "X-Monitor-Control",
    ),
  );
  console.log(
    `OpenAPI validation and coverage checks passed: ${operations.length} operations.`,
  );
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
