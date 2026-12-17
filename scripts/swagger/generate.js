/* Build documentation without starting databases, workers, or the HTTP server. */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const acorn = require("acorn");
const {
  getRoutePermission,
} = require("../../src/shared/auth/request-route-policy");
const { createRequire } = require("node:module");
const root = path.resolve(__dirname, "../..");
const cache = new Map();
const routes = [];
const loadedRoutes = new Set();
const marker = (kind, value) =>
  Object.assign(function documentationMiddleware() {}, {
    doc: { kind, value },
  });
function stub(label = "") {
  return new Proxy(function () {}, {
    get: (_, key) =>
      key === "doc"
        ? undefined
        : key === "name"
          ? label
          : key === "then"
            ? undefined
            : stub(`${label}.${String(key)}`),
    apply: () => stub(label),
    construct: () => stub(label),
  });
}
function controllerExports(file) {
  const source = fs.readFileSync(file, "utf8");
  const ast = acorn.parse(source, {
    ecmaVersion: "latest",
    sourceType: "script",
    locations: true,
  });
  const exports = {};
  for (const node of ast.body) {
    if (node.type !== "ClassDeclaration") continue;
    const methods = Object.fromEntries(
      node.body.body
        .filter((n) => n.key?.name !== "constructor")
        .map((n) => [
          n.key.name,
          marker("handler", {
            source: path.relative(root, file),
            line: n.loc.start.line,
            name: `${node.id.name}.${n.key.name}`,
            code: source.slice(n.value.start, n.value.end),
          }),
        ]),
    );
    exports[node.id.name] = function DocumentationController() {
      return methods;
    };
  }
  return exports;
}
function router(file) {
  const entries = [];
  const result = { entries, file };
  for (const method of [
    "use",
    "get",
    "post",
    "put",
    "patch",
    "delete",
    "options",
    "head",
    "all",
  ]) {
    result[method] = (...args) => {
      const url =
        typeof args[0] === "string" ||
        (Array.isArray(args[0]) && args[0].every((x) => typeof x === "string"))
          ? args.shift()
          : "/";
      entries.push({ method, url, handlers: args.flat(Infinity), file });
      return result;
    };
  }
  return result;
}
function load(file) {
  if (cache.has(file)) return cache.get(file).exports;
  const module = { exports: {} };
  cache.set(file, module);
  const native = createRequire(file);
  const imports = {};
  function requireDoc(id) {
    let value;
    if (id === "express") value = { Router: () => router(file) };
    else if (id === "multer") {
      value = Object.assign(
        (options) => ({
          single: (name) =>
            marker("upload", { name, multiple: false, limits: options.limits }),
          array: (name, maxCount) =>
            marker("upload", {
              name,
              multiple: true,
              maxCount,
              limits: options.limits,
            }),
          fields: (fields) => marker("uploadFields", fields),
        }),
        { diskStorage: () => ({}), memoryStorage: () => ({}) },
      );
    } else if (id.includes("/config/env"))
      value = {
        env: {
          apiPrefix: "/api/v1",
          upload: { maxDocumentBytes: 10485760 },
          jwt: {},
        },
      };
    else if (id.endsWith("/check-input"))
      value = { checkInput: (schema) => marker("validation", schema) };
    else if (id.endsWith("/catch-errors")) value = { catchErrors: (fn) => fn };
    else if (id.endsWith("/authenticate"))
      value = Object.fromEntries(
        [
          "authenticate",
          "authenticateForStatus",
          "authenticatePendingSeller",
          "authenticateOptional",
        ].map((name) => [
          name,
          marker(
            name === "authenticateOptional" ? "optionalAuth" : "auth",
            name,
          ),
        ]),
      );
    else if (id.endsWith("/access"))
      value = Object.fromEntries(
        [
          "allowPermissions",
          "allowRoles",
          "allowActions",
          "allowPlatformModule",
        ].map((name) => [name, (...values) => marker(name, values)]),
      );
    else if (/controllers?\//.test(id))
      value = controllerExports(native.resolve(id));
    else if (
      /controllers?\/|services?\/|infrastructure\/|logger\/|mail\/|\/upload\/|\/auth\/current-user|express-rate-limit|auth-rate-limit|redis-rate-limit-store/.test(
        id,
      )
    )
      value = stub(id);
    else if (id.startsWith(".")) {
      const resolved = native.resolve(id);
      value = resolved.endsWith(".json") ? native(id) : load(resolved);
    } else value = native(id);
    if (value && typeof value === "object") Object.assign(imports, value);
    return value;
  }
  if (file.includes("/routes/")) loadedRoutes.add(path.relative(root, file));
  const source = fs.readFileSync(file, "utf8");
  const wrapped = vm.runInThisContext(
    `(function(require,module,exports,__filename,__dirname){${source}\n})`,
    { filename: file },
  );
  wrapped(requireDoc, module, module.exports, file, path.dirname(file));
  module.imports = imports;
  return module.exports;
}
function describe(schema) {
  if (!schema) return {};
  if (schema.describe) return schema.describe();
  return {
    type: "object",
    keys: Object.fromEntries(
      Object.entries(schema).map(([k, v]) => [k, describe(v)]),
    ),
  };
}
function convert(d = {}) {
  if (d.flags?.presence === "forbidden") return undefined;
  const s = {};
  const types = {
    string: "string",
    number: "number",
    boolean: "boolean",
    object: "object",
    array: "array",
    date: "string",
    binary: "string",
  };
  if (types[d.type]) s.type = types[d.type];
  if (d.type === "date") s.format = "date-time";
  if (d.type === "binary") s.format = "binary";
  if (d.flags?.description) s.description = d.flags.description;
  if (d.flags?.default !== undefined && typeof d.flags.default !== "function")
    s.default = d.flags.default;
  if (d.allow?.includes(null)) s.nullable = true;
  if (d.flags?.only && d.allow)
    s.enum = d.allow.filter((v) => v !== null && typeof v !== "object");
  if (d.keys) {
    s.properties = {};
    const required = [];
    for (const [key, val] of Object.entries(d.keys)) {
      const converted = convert(val);
      if (converted) s.properties[key] = converted;
      if (converted && val.flags?.presence === "required") required.push(key);
    }
    if (required.length) s.required = required;
    s.additionalProperties =
      d.flags?.unknown === true || !Object.keys(d.keys).length;
  }
  if (d.type === "array")
    s.items =
      d.items?.length === 1
        ? convert(d.items[0])
        : d.items?.length
          ? { anyOf: d.items.map(convert).filter(Boolean) }
          : {};
  if (d.type === "alternatives") {
    const alternatives = (d.matches || [])
      .flatMap((m) => [m.schema, m.then, m.otherwise].filter(Boolean))
      .map(convert)
      .filter(Boolean);
    if (alternatives.length) s.anyOf = alternatives;
  }
  for (const rule of d.rules || []) {
    const n = rule.args?.limit;
    const suffix =
      d.type === "string"
        ? "Length"
        : d.type === "array"
          ? "Items"
          : d.type === "object"
            ? "Properties"
            : "imum";
    if (rule.name === "min") s[`min${suffix}`] = n;
    if (rule.name === "max") s[`max${suffix}`] = n;
    if (rule.name === "length") {
      s[`min${suffix}`] = n;
      s[`max${suffix}`] = n;
    }
    if (rule.name === "integer") s.type = "integer";
    if (rule.name === "email") s.format = "email";
    if (rule.name === "uri") s.format = "uri";
    if (rule.name === "guid") s.format = "uuid";
    if (rule.name === "pattern" && !rule.args?.options?.invert) {
      const regex = rule.args?.regex;
      if (typeof regex === "string" && regex.startsWith("/"))
        s.pattern = regex.slice(1, regex.lastIndexOf("/"));
    }
  }

  return s;
}
function walk(r, base = "", inherited = []) {
  const middleware = [...inherited];
  for (const entry of r.entries) {
    for (const url of Array.isArray(entry.url) ? entry.url : [entry.url]) {
      const full =
        `${base}/${url}`.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
      if (entry.method === "use") {
        const local = [...middleware];
        for (const h of entry.handlers) {
          if (h?.entries) walk(h, full, local);
          else local.push(h);
        }
        if (url === "/")
          middleware.push(...entry.handlers.filter((h) => !h?.entries));
      } else
        routes.push({
          ...entry,
          url: full,
          handlers: [...middleware, ...entry.handlers],
        });
    }
  }
}
function build() {
  cache.clear();
  routes.length = 0;
  loadedRoutes.clear();
  const definitions = {};
  const handlers = {};
  const recordHandler = (h) => {
    const id = crypto
      .createHash("sha256")
      .update(JSON.stringify(h))
      .digest("hex")
      .slice(0, 16);
    handlers[id] ||= h;
    return { $ref: `#/x-handlers/${id}` };
  };
  const registerSchema = (d) => {
    const name = `Schema_${crypto.createHash("sha256").update(JSON.stringify(d)).digest("hex").slice(0, 16)}`;
    definitions[name] ||= { ...convert(d), "x-joi": d };
    return { $ref: `#/components/schemas/${name}` };
  };
  const app = router(path.join(root, "src/api/register-routes.js"));
  load(path.join(root, "src/api/register-routes.js")).registerRoutes(app);
  const monitor = router(
    path.join(root, "src/infrastructure/observability/public-monitor/index.js"),
  );
  load(
    path.join(root, "src/infrastructure/observability/public-monitor/index.js"),
  ).registerPublicMonitor(monitor, {
    postgresPool: {},
    mongoose: {},
    redis: {},
  });
  walk(monitor);
  walk(app);
  const paths = {};
  const collisions = [];
  let validated = 0;
  for (const route of routes) {
    const url = route.url.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
    const source = path.relative(root, route.file);
    const handlerDetails = route.handlers
      .filter(
        (h) => typeof h === "function" && (!h.doc || h.doc.kind === "handler"),
      )
      .map(
        (h) =>
          h.doc?.value || {
            source,
            name: h.name || "inline",
            code: Function.prototype.toString.call(h),
          },
      )
      .filter((h) => !h.code.includes("[native code]"));
    const handlerSources = handlerDetails.map((h) => h.code).join("\n");
    const schemas = route.handlers
      .filter((h) => h?.doc?.kind === "validation")
      .map((h) => describe(h.doc.value));
    const imported = cache.get(route.file)?.imports || {};
    const inline = [
      ...handlerSources.matchAll(
        /(\w+Validation)\.(\w+)\.validate\(req\.(body|query|params)/g,
      ),
      ...handlerSources.matchAll(
        /validate\((\w+Validation)\.(\w+),\s*req\.(body|query|params)/g,
      ),
    ];
    for (const [, group, name, location] of inline) {
      if (!imported[group]?.[name])
        throw new Error(`Missing inline schema ${group}.${name} in ${source}`);
      schemas.push({
        type: "object",
        keys: { [location]: describe(imported[group][name]) },
      });
    }
    for (const [, group, name, expression] of handlerSources.matchAll(
      /validate\((\w+Validation)\.(\w+),\s*\{([^}]+)\}\)/g,
    )) {
      if (!imported[group]?.[name])
        throw new Error(
          `Missing merged-input schema ${group}.${name} in ${source}`,
        );
      const original = describe(imported[group][name]);
      const bodyKeys = { ...(original.keys || {}) };
      const params = {};
      for (const [, inputKey, routeKey] of expression.matchAll(
        /(\w+):\s*req\.params\.(\w+)/g,
      )) {
        if (bodyKeys[inputKey]) {
          params[routeKey] = bodyKeys[inputKey];
          delete bodyKeys[inputKey];
        }
      }
      const location = expression.includes("...req.query") ? "query" : "body";
      const parts = {};
      if (Object.keys(params).length)
        parts.params = { type: "object", keys: params };
      if (/\.\.\.req\.(body|query)/.test(expression))
        parts[location] = { ...original, keys: bodyKeys };
      schemas.push({ type: "object", keys: parts });
    }
    const keys = Object.assign({}, ...schemas.map((s) => s.keys || {}));
    if (schemas.length) validated++;
    const parameters = [];
    for (const name of [...url.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]))
      parameters.push({
        name,
        in: "path",
        required: true,
        schema: keys.params?.keys?.[name]
          ? registerSchema(keys.params.keys[name])
          : { type: "string" },
      });
    for (const [name, d] of Object.entries(keys.query?.keys || {})) {
      const schema = convert(d);
      if (schema)
        parameters.push({
          name,
          in: "query",
          required: d.flags?.presence === "required",
          schema: registerSchema(d),
        });
    }
    const auth = route.handlers.some((h) => h?.doc?.kind === "auth");
    const access = route.handlers
      .filter((h) => /^allow/.test(h?.doc?.kind || ""))
      .map((h) => h.doc);
    const op = {
      tags: [route.url.split("/")[3] || "Operations"],
      summary:
        handlerDetails
          .find((h) => h.name.includes("Controller."))
          ?.name.split(".")
          .pop()
          .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
          .replace(/^./, (c) => c.toUpperCase()) ||
        `${route.method.toUpperCase()} ${route.url}`,
      operationId: `${route.method}_${url.replace(/[^a-zA-Z0-9]+/g, "_")}`,
      description:
        `Registered in ${source}.` +
        (access.length
          ? ` Access checks: ${access.map((a) => `${a.kind}(${a.value.join(", ")})`).join("; ")}.`
          : ""),
      security: auth ? [{ bearerAuth: [] }] : [],
      parameters,
      responses: {
        default: {
          description:
            "Response depends on the controller and business state. See source handler; endpoint-specific payloads are not inferred.",
          content: { "application/json": { schema: {} } },
        },
      },
      "x-source": source,
      "x-handlers": handlerDetails.map(recordHandler),
      "x-access-checks": access,
      "x-route-permission": (() => {
        const policy = getRoutePermission({
          method: route.method.toUpperCase(),
          originalUrl: route.url,
        });
        return policy
          ? {
              module: policy.module,
              action: policy.action,
              pattern: policy.path,
            }
          : null;
      })(),
      "x-validation": schemas.map(registerSchema),
    };
    if (
      keys.body &&
      ((keys.body.keys && Object.keys(keys.body.keys).length) ||
        keys.body.type !== "object")
    )
      op.requestBody = {
        required: keys.body.flags?.presence === "required",
        content: { "application/json": { schema: registerSchema(keys.body) } },
      };
    const uploads = route.handlers
      .filter((h) => h?.doc?.kind === "upload")
      .map((h) => h.doc.value);
    // runUpload wraps multer; its source still contains the actual upload field.
    if (source.endsWith("file-uploader.routes.js")) {
      const multiple = route.url.endsWith("/upload-multi");
      uploads.push({
        name: "file",
        multiple,
        maxCount: multiple ? 10 : undefined,
        limits: {
          fileSize: route.url.endsWith("/upload-video") ? 104857600 : 10485760,
        },
      });
    }
    if (uploads.length) {
      op.requestBody = {
        required: true,
        content: {
          "multipart/form-data": {
            schema: {
              type: "object",
              properties: Object.fromEntries(
                uploads.map((u) => [
                  u.name,
                  u.multiple
                    ? {
                        type: "array",
                        items: { type: "string", format: "binary" },
                        ...(u.maxCount ? { maxItems: u.maxCount } : {}),
                      }
                    : { type: "string", format: "binary" },
                ]),
              ),
              required: uploads.map((u) => u.name),
            },
          },
        },
      };
      op["x-upload"] = uploads;
      const form = op.requestBody.content["multipart/form-data"].schema;
      for (const [, name] of handlerSources.matchAll(
        /req\.body(?:\?\.|\.)([a-zA-Z0-9_]+)/g,
      ))
        form.properties[name] ||= {
          type: "string",
          description: "Text field read by the upload handler.",
        };
      form.additionalProperties = true;
    }
    if (auth)
      parameters.push({
        name: "X-Organization-Id",
        in: "header",
        required: false,
        description:
          "Organization context, checked by authentication middleware.",
        schema: { type: "string" },
      });
    if (
      handlerSources.includes("optionalAuthenticate") ||
      route.handlers.some((h) => h?.doc?.kind === "optionalAuth")
    )
      op.security = [{}, { bearerAuth: [] }];
    if (route.url.includes("/ops-live/recording/")) {
      parameters.find((p) => p.name === "action").schema = {
        type: "string",
        enum: ["start", "stop", "resume"],
      };
      parameters.push(
        {
          name: "X-Monitor-Control",
          in: "header",
          required: true,
          schema: { type: "string", enum: ["1"] },
        },
        {
          name: "Origin",
          in: "header",
          description:
            "Must match Host; otherwise Sec-Fetch-Site must be same-origin.",
          schema: { type: "string" },
        },
      );
    }
    for (const [, status] of handlerSources.matchAll(/\.status\((\d{3})\)/g))
      op.responses[status] = {
        description:
          "Status explicitly returned by the source handler. Payload depends on runtime data.",
        content: { "application/json": { schema: {} } },
      };
    for (const [, name] of handlerSources.matchAll(
      /req\.headers(?:\?\.)?\[?[\"']([a-zA-Z0-9-]+)[\"']\]?/g,
    ))
      if (
        !parameters.some(
          (p) =>
            p.in === "header" && p.name.toLowerCase() === name.toLowerCase(),
        )
      )
        parameters.push({
          name,
          in: "header",
          required: false,
          description:
            "Read by source handler; see x-handlers for verification requirements.",
          schema: { type: "string" },
        });
    for (const [, name] of handlerSources.matchAll(
      /req\.get\([\"']([a-zA-Z0-9-]+)[\"']\)/g,
    ))
      if (
        !parameters.some(
          (p) =>
            p.in === "header" && p.name.toLowerCase() === name.toLowerCase(),
        )
      )
        parameters.push({
          name,
          in: "header",
          required: false,
          schema: { type: "string" },
        });
    if (auth)
      op.responses[401] ||= {
        description:
          "Authentication missing, invalid, expired, or invalidated by user/session state.",
      };
    if (access.length)
      op.responses[403] ||= {
        description: "Role, permission, module, or organization access denied.",
      };
    if (schemas.length)
      op.responses[400] ||= { description: "Request validation failed." };
    op.responses[429] ||= { description: "API or route rate limit exceeded." };
    if (route.url.endsWith("/whatsapp-support/webhook")) {
      for (const name of [
        "x-apitxt-signature",
        "x-signature",
        "x-hub-signature-256",
      ])
        parameters.push({
          name,
          in: "header",
          required: false,
          schema: { type: "string" },
          description:
            "Provider signature accepted by the webhook service; verification depends on configured webhook secret.",
        });
    }
    if (!schemas.length) {
      for (const [, name] of handlerSources.matchAll(
        /req\.query(?:\?\.|\.)([a-zA-Z0-9_]+)/g,
      ))
        if (!parameters.some((p) => p.in === "query" && p.name === name))
          parameters.push({
            name,
            in: "query",
            required: false,
            schema: {},
            description:
              "Read by handler; type is not declared in route validation.",
          });
      if (/req\.body/.test(handlerSources) && !op.requestBody)
        op.requestBody = {
          required: false,
          content: {
            "application/json": {
              schema: {
                type: "object",
                additionalProperties: true,
                description:
                  "No route-level schema. Inspect linked handler source for accepted fields.",
              },
            },
          },
        };
    }
    if (!schemas.length)
      op["x-request-contract"] =
        "No machine-readable route validation captured; inspect source handlers and services for checks and business rules.";
    paths[url] ||= {};
    if (paths[url][route.method]) {
      collisions.push({
        method: route.method,
        path: url,
        first: paths[url][route.method]["x-source"],
        later: source,
      });
      (paths[url][route.method]["x-additional-registrations"] ||= []).push(op);
    } else paths[url][route.method] = op;
  }
  // Infrastructure endpoints are registered directly by createApp.
  for (const url of ["/", "/health", "/live", "/ready"])
    paths[url] = {
      get: {
        tags: ["Operations"],
        summary:
          url === "/ready"
            ? "Dependency readiness (PostgreSQL, MongoDB, Redis)"
            : `Service ${url}`,
        operationId: `get_${url === "/" ? "root" : url.slice(1)}`,
        security: [],
        responses: {
          200: {
            description: "Service status",
            content: {
              "application/json": {
                schema: { type: "object", additionalProperties: true },
              },
            },
          },
          ...(url === "/ready"
            ? {
                503: {
                  description: "One or more dependencies are unavailable",
                },
              }
            : {}),
        },
        "x-source": "src/app/create-app.js",
      },
    };
  for (const [url, mediaType, summary] of [
    ["/api/v1/docs/", "text/html", "Interactive Swagger UI"],
    ["/api/v1/openapi.json", "application/json", "OpenAPI specification"],
    [
      "/uploads/{filePath}",
      "application/octet-stream",
      "Development-only uploaded file (not mounted in production)",
    ],
  ])
    paths[url] = {
      get: {
        tags: ["Operations"],
        operationId: `get_${url.replace(/[^a-zA-Z0-9]+/g, "_")}`,
        summary,
        security: [],
        ...(url.includes("{filePath}")
          ? {
              parameters: [
                {
                  name: "filePath",
                  in: "path",
                  required: true,
                  schema: { type: "string" },
                },
              ],
            }
          : {}),
        responses: {
          200: {
            description: summary,
            content: {
              [mediaType]: {
                schema:
                  mediaType === "application/json"
                    ? {}
                    : {
                        type: "string",
                        ...(mediaType === "application/octet-stream"
                          ? { format: "binary" }
                          : {}),
                      },
              },
            },
          },
        },
      },
    };
  const appSource = fs.readFileSync(
    path.join(root, "src/app/create-app.js"),
    "utf8",
  );
  for (const [, method, url] of appSource.matchAll(
    /app\.(get|post|put|patch|delete|head|options)\([\"']([^\"']+)[\"']/g,
  ))
    if (!paths[url]?.[method])
      throw new Error(`Uninventoried application endpoint: ${method} ${url}`);
  const realtimeSource = fs.readFileSync(
    path.join(root, "src/infrastructure/realtime/register-realtime.js"),
    "utf8",
  );
  const realtime = {
    transport: "Socket.IO",
    path: "/socket.io/",
    authentication:
      "JWT in handshake.auth.token or Authorization header; active user and session versions are checked.",
    clientEvents: {
      "join:order": {
        payload: "Order ID string",
        acknowledgement:
          "{ success: true } or { success: false, message: Forbidden }",
        authorization: "Admin role, buyer, or seller on the order",
      },
    },
    serverEvents: [
      ...new Set(
        [
          ...realtimeSource.matchAll(
            /emitTo\w+\([^\n]+?,\s*[\"']([^\"']+)[\"']/g,
          ),
        ].map((m) => m[1]),
      ),
    ].sort(),
    source: [
      "src/infrastructure/realtime/socket-server.js",
      "src/infrastructure/realtime/register-realtime.js",
    ],
  };
  const routeFiles = fs
    .readdirSync(path.join(root, "src"), { recursive: true })
    .filter((f) => f.endsWith(".routes.js"))
    .map((f) => `src/${f}`);
  const report = {
    registrations: routes.length,
    documentedOperations: Object.values(paths).reduce(
      (n, p) => n + Object.keys(p).length,
      0,
    ),
    validatedRegistrations: validated,
    routeFiles: [...loadedRoutes].sort(),
    unmountedRouteFiles: routeFiles.filter((f) => !loadedRoutes.has(f)),
    collisions,
    limitations: [
      "Responses are intentionally unconstrained where no machine-readable response contract exists.",
      "Serializable Joi rules are retained in x-joi and x-validation; executable custom validators require source review.",
      "Inline controller/service validation and business rules require manual review.",
    ],
  };
  return {
    spec: {
      openapi: "3.0.3",
      info: {
        title: "Ecommerce Project API",
        version: "1.0.0",
        description:
          "Source-generated inventory of mounted HTTP routes, aliases, request validation and access middleware. See docs/swagger/coverage.json for coverage and limitations. Server URL is the backend origin; paths include /api/v1. The HTTP documentation endpoint adapts paths to the configured API_PREFIX.",
      },
      servers: [
        { url: "/", description: "Current backend origin" },
        {
          url: "http://localhost:4000",
          description:
            "Local API (select when using the standalone docs server)",
        },
      ],
      "x-handlers": handlers,
      "x-realtime": realtime,
      paths,
      components: {
        schemas: definitions,
        securitySchemes: {
          bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
        },
      },
    },
    report,
  };
}
if (require.main === module) {
  const { spec, report } = build();
  const dir = path.join(root, "docs/swagger");
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, value] of [
    ["openapi.json", spec],
    ["coverage.json", report],
  ]) {
    const target = path.join(dir, name);
    const text = `${JSON.stringify(value, null, 2)}\n`;
    if (process.argv.includes("--check")) {
      if (!fs.existsSync(target) || fs.readFileSync(target, "utf8") !== text)
        throw new Error(`${name} is stale; run npm run swagger:generate`);
    } else fs.writeFileSync(target, text);
  }
  console.log(
    `${report.registrations} route registrations; ${report.documentedOperations} operations; ${report.routeFiles.length} route files; ${report.unmountedRouteFiles.length} unmounted files; ${report.collisions.length} duplicates.`,
  );
}
module.exports = { build, convert };
