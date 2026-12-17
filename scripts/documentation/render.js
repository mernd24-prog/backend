const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const root = path.resolve(__dirname, "../../..");
const dir = path.join(root, "docs/requirements");
const inventory = JSON.parse(
  fs.readFileSync(path.join(dir, "source-inventory.json")),
);
const spec = JSON.parse(
  fs.readFileSync(path.join(root, "backend/docs/swagger/openapi.json")),
);
const swaggerCoverage = JSON.parse(
  fs.readFileSync(path.join(root, "backend/docs/swagger/coverage.json")),
);
const domainCodes = {
  auth: "AUT",
  user: "USR",
  rbac: "RBC",
  seller: "SEL",
  product: "PRD",
  platform: "PLT",
  inventory: "INV",
  home: "HOM",
  cart: "CRT",
  pricing: "PRI",
  marketing: "MKT",
  deal: "DEA",
  order: "ORD",
  payment: "PAY",
  cancellation: "CAN",
  returns: "RET",
  delivery: "DEL",
  wallet: "WAL",
  tax: "TAX",
  referral: "REF",
  loyalty: "LOY",
  subscription: "SUB",
  warranty: "WAR",
  notification: "NOT",
  "stock-notification": "STK",
  support: "SUP",
  "whatsapp-support": "WHA",
  cms: "CMS",
  recommendation: "REC",
  analytics: "ANA",
  admin: "ADM",
};
function code(file) {
  if (
    file.includes("commission") ||
    file.includes("settlement") ||
    file.includes("payout")
  )
    return "FIN";
  if (file.includes("ca-analytics")) return "ANA";
  return domainCodes[file.match(/\/modules\/([^/]+)\//)?.[1]] || "OPS";
}
const esc = (v) =>
  String(v ?? "—")
    .replaceAll("|", "\\|")
    .replaceAll("\n", "<br>")
    .replaceAll("`", "&#96;");
const json = (v) => JSON.stringify(v, null, 2);
const inline = (v) =>
  v === undefined ? "—" : "`" + esc(JSON.stringify(v)) + "`";
const link = (file, line) =>
  `[${file}${line ? `:${line}` : ""}](../../../${file}${line ? `#L${line}` : ""})`;
const slug = (name) => name.toLowerCase().replace(/[^a-z0-9_]+/g, "-");
const write = (name, lines) =>
  fs.writeFileSync(
    path.join(dir, name),
    Array.isArray(lines) ? lines.join("\n") + "\n" : lines,
  );
const idFor = (s) =>
  crypto
    .createHash("sha256")
    .update(s)
    .digest("hex")
    .slice(0, 12)
    .toUpperCase();
function operationRows() {
  return Object.entries(spec.paths).flatMap(([url, methods]) =>
    Object.entries(methods).map(([method, op]) => ({
      id: `API-${idFor(`${method} ${url}`)}`,
      url,
      method,
      op,
      family: `FR-${code("backend/" + (op["x-source"] || ""))}`,
    })),
  );
}
const operations = operationRows();
const api = [
  "# API operation register",
  "",
  "Baseline: 16 December 2026. Each row is a distinct mounted HTTP method/path. Compatibility aliases are retained. The requirement family points to the corresponding FRD section; it does not certify every underlying business rule.",
  "",
  "Request fields and detailed serializable validation are retained in the [OpenAPI specification](../../../backend/docs/swagger/openapi.json). Unconstrained response bodies are not presented as fully specified contracts.",
  "",
];
for (const family of [...new Set(operations.map((o) => o.family))].sort()) {
  api.push(
    `## ${family}`,
    "",
    "| Operation reference | Method / path | Function | Authentication | Request schemas | Source |",
    "|---|---|---|---|---|---|",
  );
  for (const { id, method, url, op } of operations.filter(
    (o) => o.family === family,
  ))
    api.push(
      `| ${id} | ${method.toUpperCase()} <code>${url}</code> | ${esc(op.summary)} | ${op.security?.some((s) => Object.keys(s).length === 0) ? "Optional bearer" : op.security?.length ? "Bearer; scope/access checks in specification" : "No bearer middleware recorded; provider/other checks may apply"} | ${
        (op["x-validation"] || [])
          .map((r) => {
            const name = r.$ref.split("/").pop();
            return `[${name}](REQUEST_CONTRACT_REGISTER.md#${name.toLowerCase()})`;
          })
          .join("<br>") || "Handler-defined; see source/OpenAPI"
      } | ${link("backend/" + (op["x-source"] || "src/api/swagger/register-swagger.js"))} |`,
    );
  api.push("");
}
api.push(
  "## Duplicate registrations",
  "",
  "Express uses registration order. The first registration is primary in OpenAPI; later handlers are preserved in the specification under x-additional-registrations. Different parameter names or dynamic route matching can also affect runtime routing and require route-order tests.",
  "",
  "| Method | Path | Earlier source | Later source |",
  "|---|---|---|---|",
);
for (const c of swaggerCoverage.collisions)
  api.push(
    `| ${c.method.toUpperCase()} | <code>${c.path}</code> | ${link("backend/" + c.first)} | ${link("backend/" + c.later)} |`,
  );
write("appendices/API_REGISTER.md", api);
const front = [
  "# Frontend screen and route register",
  "",
  "Includes screen/page components and route declarations from all three applications. A component is not necessarily an independent navigable screen. Dynamic paths are retained as source expressions; nested paths are not silently treated as root URLs. Guards, redirects and backend entitlements determine availability.",
  "",
];
for (const app of ["customer", "Admin", "influencer"]) {
  front.push(
    `## ${app}`,
    "",
    "### Route declarations",
    "",
    "| Path or expression | Source |",
    "|---|---|",
  );
  for (const s of inventory.screens.filter(
    (s) => s.file.startsWith(app + "/") && s.type === "route-declaration",
  ))
    front.push(`| <code>${esc(s.path)}</code> | ${link(s.file, s.line)} |`);
  front.push(
    "",
    "### Page and screen components",
    "",
    "| Component | Source |",
    "|---|---|",
  );
  for (const s of inventory.screens.filter(
    (s) => s.file.startsWith(app + "/") && s.type === "screen/component",
  ))
    front.push(`| ${s.name} | ${link(s.file)} |`);
  front.push(
    "",
    "### Complete frontend source index",
    "",
    "| Source artifact | File |",
    "|---|---|",
  );
  for (const f of inventory.files.filter((f) =>
    f.path.startsWith(app + "/src/"),
  )) {
    const category = /\/validation/.test(f.path)
      ? "Form/input validation"
      : /\/api\/|\/api\.|Slice|slice|thunk|Thunk/.test(f.path)
        ? "API/state integration"
        : /\/hooks\//.test(f.path)
          ? "Hook"
          : /\/components\//.test(f.path)
            ? "UI component"
            : /\/(pages|Pages)\//.test(f.path)
              ? "Page/supporting feature"
              : /\/utils\/|\/helpers\/|_helpers/.test(f.path)
                ? "Utility/guard"
                : "Application source";
    front.push(`| ${category} | ${link(f.path)} |`);
  }
  front.push("");
}
write("appendices/FRONTEND_REGISTER.md", front);
const back = [
  "# Backend implementation register",
  "",
  "This register includes controller, service, repository and other class routines. Supporting routines are technical implementation detail, not separate promised product features. The source manifest also retains files implemented with free functions, constants or plain objects.",
  "",
];
for (const module of inventory.backendModules) {
  const subset = inventory.routines.filter((r) =>
    r.file.startsWith(`backend/src/modules/${module}/`),
  );
  const sourceFiles = inventory.files.filter((f) =>
    f.path.startsWith(`backend/src/modules/${module}/`),
  );
  back.push(
    `## ${module} — FR-${domainCodes[module]}`,
    "",
    `${sourceFiles.length} source files; ${subset.length} class routines.`,
    "",
    "| Class / routine | Source |",
    "|---|---|",
  );
  for (const r of subset)
    back.push(
      `| <code>${r.class}.${r.name}</code> | ${link(r.file, r.line)} |`,
    );
  back.push(
    "",
    "Files, including function-based and non-route features:",
    "",
    ...sourceFiles.map((f) => `- ${link(f.path)}`),
    "",
  );
}
back.push(
  "## Shared and infrastructure routines",
  "",
  "| Class / routine | Source |",
  "|---|---|",
);
for (const r of inventory.routines.filter((r) => !r.file.includes("/modules/")))
  back.push(`| <code>${r.class}.${r.name}</code> | ${link(r.file, r.line)} |`);
write("appendices/BACKEND_REGISTER.md", back);
const notificationFile =
  "backend/src/modules/notification/templates/notification-use-cases.json";
const notifications = JSON.parse(
  fs.readFileSync(path.join(root, notificationFile)),
);
const states = [
  "# State vocabularies and notification use cases",
  "",
  "State vocabularies are allowed declarations, not a guarantee that every transition is implemented. Use the corresponding service and requirement for transition rules. MongoDB field-level enums are also listed in the entity dictionary.",
  "",
];
for (const s of inventory.states)
  states.push(
    `## ${s.name}`,
    "",
    `Source: ${link(s.file, s.line)}`,
    "",
    "```js",
    s.declaration,
    "```",
    "",
  );
states.push(
  "## Notification catalogue",
  "",
  `Source: ${link(notificationFile)}. Catalogue review date: ${notifications.reviewedAt}. The stored status/assessment is preserved as a catalogue assessment, not independently re-certified delivery evidence.`,
  "",
  "| Case | Name | Category | Recipients | Channels | Catalogue status | Assessment |",
  "|---|---|---|---|---|---|---|",
);
for (const n of notifications.cases)
  states.push(
    `| ${n.id} | ${esc(n.name)} | ${esc(n.category)} | ${esc(n.recipients)} | ${esc(n.recommendedChannels)} | ${esc(n.status)} | ${esc(n.assessment || n.legacyAssessment)} |`,
  );
const domainEvents = "backend/src/contracts/events/domain-events.js";
states.push(
  "",
  "## Business event contract",
  "",
  `Source: ${link(domainEvents)}`,
  "",
  "```js",
  fs.readFileSync(path.join(root, domainEvents), "utf8"),
  "```",
);
write("appendices/STATES_AND_NOTIFICATIONS.md", states);
const ops = [
  "# Background work, integrations and configuration",
  "",
  "This register is source-based. Intervals are process timers, not guaranteed deadlines. Provider acceptance and runtime role selection require deployment review.",
  "",
  "## Worker queues",
  "",
];
for (const w of inventory.workers)
  ops.push(
    `### ${w.name}`,
    "",
    `Source: ${link(w.file, w.line)}`,
    "",
    "```js",
    w.declaration,
    "```",
    "",
  );
ops.push("## Periodic jobs", "");
for (const j of inventory.jobs)
  ops.push(
    `### ${j.name}`,
    "",
    `Source: ${link(j.file, j.line)}`,
    "",
    ...(j.name === "analytics-aggregation"
      ? ["**Placeholder:** callback is empty in this baseline.", ""]
      : []),
    "```js",
    j.declaration,
    "```",
    "",
  );
ops.push("## Integration source map", "", "| Area | Files |", "|---|---|");
const integrationGroups = [
  ["Payment provider registry and adapters", /infrastructure\/payments\//],
  [
    "Payout/bank providers",
    /infrastructure\/payouts\/|modules\/seller\/services\/bank-verification/,
  ],
  ["Social identity/Firebase", /infrastructure\/auth\//],
  ["Email/SMS", /infrastructure\/mail\/|infrastructure\/msg\//],
  ["Storage/uploads", /shared\/storage\/|shared\/upload\//],
  [
    "API TXT and WhatsApp",
    /integrations\/apitxt\/|modules\/whatsapp-support\//,
  ],
  ["Support assistance", /modules\/support\/.*ai/],
  ["Search", /shared\/.*search|modules\/product\/.*search/],
  [
    "Realtime/events/queues",
    /infrastructure\/(realtime|events)\/|shared\/queues\//,
  ],
  ["Operational monitoring", /infrastructure\/observability\//],
];
for (const [label, pattern] of integrationGroups)
  ops.push(
    `| ${label} | ${inventory.files
      .filter((f) => pattern.test(f.path))
      .map((f) => link(f.path))
      .join("<br>")} |`,
  );
ops.push(
  "",
  "## Configuration key inventory",
  "",
  "Only variable names and source locations are included. No .env file, credential values, tokens, connection strings or private key material is read or reproduced.",
  "",
  "| Variable | Source |",
  "|---|---|",
);
const envKeys = new Map();
for (const f of inventory.files.filter((f) =>
  /\.(js|jsx|ts|tsx)$/.test(f.path),
)) {
  const src = fs.readFileSync(path.join(root, f.path), "utf8");
  for (const m of src.matchAll(
    /(?:process\.env\.|import\.meta\.env\.)([A-Z][A-Z0-9_]+)/g,
  )) {
    if (!envKeys.has(m[1])) envKeys.set(m[1], new Set());
    envKeys.get(m[1]).add(f.path);
  }
}
for (const [name, locations] of [...envKeys].sort(([a], [b]) =>
  a.localeCompare(b),
))
  ops.push(
    `| <code>${name}</code> | ${[...locations].map((f) => link(f)).join("<br>")} |`,
  );
ops.push(
  "",
  "## Runtime schema creation",
  "",
  "These declarations remain in service code as well as migration history. They are recorded for drift review; this documentation process does not execute them against a database.",
  "",
);
for (const d of inventory.sql.sourceDdl)
  ops.push(
    `### ${d.file}:${d.line}`,
    "",
    link(d.file, d.line),
    "",
    "```js",
    d.declaration,
    "```",
    "",
  );
write("appendices/OPERATIONS_AND_INTEGRATIONS.md", ops);
const relations = [];
for (const t of inventory.sql.tables) {
  for (const f of Object.values(t.fields)) {
    const target = f.references?.table || f.references?.model;
    if (target)
      relations.push({
        from: `SQL_${target}`,
        to: `SQL_${t.name}`,
        field: f.name,
        targetField: f.references.key || "id",
        kind: "SQL FK declaration",
        nullable: f.nullable,
        unique: !!f.unique || f.primaryKey,
        evidence: f.source,
      });
  }
  for (const c of t.constraints) {
    const m = c.definition?.match(
      /FOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+"?(\w+)"?\s*\(([^)]+)\)/i,
    );
    if (m)
      relations.push({
        from: `SQL_${m[2]}`,
        to: `SQL_${t.name}`,
        field: m[1].replaceAll('"', ""),
        targetField: m[3].replaceAll('"', ""),
        kind: "SQL FK declaration",
        nullable: null,
        unique: false,
        evidence: c.source,
      });
  }
}
for (const m of inventory.mongo)
  for (const f of m.fields)
    if (f.ref)
      relations.push({
        from: `MDB_${f.ref}`,
        to: `MDB_${m.name}`,
        field: f.path,
        targetField: "_id",
        kind: "Mongoose ref; not an enforced FK",
        nullable: !f.required,
        unique: !!f.options?.unique,
        evidence: m.source,
      });
const modelByName = Object.fromEntries(
  inventory.sql.orm.map((m) => [m.name, m.table]),
);
for (const a of inventory.sql.associations.filter(
  (a) => a.type === "belongsTo",
)) {
  const from = `SQL_${modelByName[a.to]}`,
    to = `SQL_${modelByName[a.from]}`;
  if (
    !relations.some(
      (r) =>
        r.from === from && r.to === to && r.field === a.settings.foreignKey,
    )
  )
    relations.push({
      from,
      to,
      field: a.settings.foreignKey,
      targetField: "id",
      kind: "ORM association; verify SQL constraint separately",
      nullable: null,
      unique: false,
      evidence: a.source,
    });
}
const logicalSql = {
  order_id: "SQL_orders",
  order_item_id: "SQL_order_items",
  payment_id: "SQL_payments",
  wallet_id: "SQL_wallets",
  invoice_id: "SQL_tax_invoices",
  parent_invoice_id: "SQL_tax_invoices",
  shipment_id: "SQL_shipments",
  deal_id: "SQL_deals",
  organization_id: "SQL_seller_organizations",
  role_id: "SQL_roles",
  permission_id: "SQL_permissions",
  module_id: "SQL_modules",
  parent_module_id: "SQL_modules",
  seller_id: "MDB_User",
  buyer_id: "MDB_User",
  user_id: "MDB_User",
  product_id: "MDB_Product",
  warehouse_id: "MDB_Warehouse",
};
for (const t of inventory.sql.tables)
  for (const f of Object.values(t.fields)) {
    const target = logicalSql[f.name];
    if (
      target &&
      !relations.some((r) => r.to === `SQL_${t.name}` && r.field === f.name)
    )
      relations.push({
        from: target,
        to: `SQL_${t.name}`,
        field: f.name,
        targetField: target.startsWith("MDB") ? "_id" : "id",
        kind: "Logical ID correspondence; service/polymorphic scope review required",
        nullable: f.nullable,
        unique: !!f.unique || f.primaryKey,
        evidence: f.source,
      });
  }
const logicalMongo = {
  userId: "MDB_User",
  sellerId: "MDB_User",
  buyerId: "MDB_User",
  customerId: "MDB_User",
  productId: "MDB_Product",
  orderId: "SQL_orders",
  orderItemId: "SQL_order_items",
  organizationId: "SQL_seller_organizations",
  warehouseId: "MDB_Warehouse",
  parentInfluencerId: "MDB_InfluencerProfile",
  rootInfluencerId: "MDB_InfluencerProfile",
  influencerId: "MDB_InfluencerProfile",
  accountId: "MDB_InfluencerAccount",
};
for (const m of inventory.mongo)
  for (const f of m.fields) {
    if (f.path.includes(".")) continue;
    const target = logicalMongo[f.path];
    if (
      target &&
      !relations.some((r) => r.to === `MDB_${m.name}` && r.field === f.path)
    )
      relations.push({
        from: target,
        to: `MDB_${m.name}`,
        field: f.path,
        targetField: target.startsWith("MDB") ? "_id" : "id",
        kind: "Logical ID correspondence; service/polymorphic scope review required",
        nullable: !f.required,
        unique: !!f.options?.unique,
        evidence: m.source,
      });
  }
const relationDoc = [
  "# Relationship register",
  "",
  "Relationship direction: referenced/parent entity → referencing entity. SQL foreign keys describe source declarations, not inspected live constraints. Mongoose refs and ORM associations do not establish cross-store foreign keys. Logical ID correspondences are review candidates grounded in field naming and the indicated schema; they must not be treated as proven, universal actor identity rules. In particular, some partner actor IDs can belong to InfluencerAccount rather than User.",
  "",
  "| Class | Parent | Child / reference field | Parent key | Optional child reference | Child uniqueness | Evidence |",
  "|---|---|---|---|---|---|---|",
];
for (const r of relations)
  relationDoc.push(
    `| ${r.kind} | <code>${r.from}</code> | <code>${r.to}.${r.field}</code> | ${r.targetField} | ${r.nullable === null ? "Review declaration" : r.nullable ? "Yes" : "No"} | ${r.unique ? "Declared at field level" : "Not inferred; inspect composite/partial indexes"} | ${link(r.evidence)} |`,
  );
write("appendices/RELATIONSHIP_REGISTER.md", relationDoc);
write("relationships.json", json(relations) + "\n");
const sqlDict = [
  "# PostgreSQL data dictionary",
  "",
  "The current schema is reconstructed from forward migration declarations in the migration runner’s filename order, using an in-memory recorder. No SQL was sent to a database. Data-dependent UPDATE/INSERT backfills are preserved in the machine-readable SQL statement register but are not executed. Defaults and nullability below are source declarations; conditional deployment paths and SQL/ORM/bootstrap differences require review.",
  "",
  "Exact migration calls/statements, source locations, ORM mappings and options are retained in [source-inventory.json](../source-inventory.json). Migrations that remove a feature are applied forward; historical tables appear separately at the end. JSONB structures remain flexible unless a service/validation contract declares their internal fields.",
  "",
  "## Current tables",
  "",
  ...inventory.sql.tables.map((t) => `- [${t.name}](#${slug(t.name)})`),
  "",
];
for (const t of inventory.sql.tables) {
  sqlDict.push(
    `## ${t.name}`,
    "",
    `Sources: ${t.sources.map((f) => link(f)).join(", ")}`,
    "",
    "| Column | SQL type | Nullable | Key / reference | Default or original declaration |",
    "|---|---|---|---|---|",
  );
  for (const f of Object.values(t.fields))
    sqlDict.push(
      `| <code>${f.name}</code> | ${esc(f.type)} | ${f.nullable ? "Yes" : "No"} | ${[f.primaryKey ? "PK" : "", f.unique ? "Unique declaration" : "", f.references ? `${f.references.table || f.references.model}.${f.references.key || "id"} (FK declaration)` : ""].filter(Boolean).join("; ") || "—"} | ${f.definition ? "`" + esc(f.definition) + "`" : inline(f.default)} |`,
    );
  const altered = Object.values(t.fields).filter((f) => f.alterations?.length);
  if (altered.length)
    sqlDict.push(
      "",
      "Recorded column alterations (later statements take precedence over the original declaration):",
      "",
      ...altered.flatMap((f) =>
        f.alterations.map(
          (a) =>
            `- <code>${f.name}</code>: <code>${esc(a.definition)}</code> — ${link(a.source)}`,
        ),
      ),
    );
  sqlDict.push(
    "",
    "Constraints and indexes:",
    "",
    ...(t.constraints.length || t.indexes.length
      ? [
          ...t.constraints.map((c) => `- Constraint: ${inline(c)}.`),
          ...t.indexes.map((i) => `- Index: ${inline(i)}.`),
        ]
      : [
          "- No additional table-level constraint/index was captured; field keys above still apply.",
        ]),
    "",
  );
}
sqlDict.push(
  "## Retired tables",
  "",
  "Removed by forward migration; retained here to account for schema history, not shown as active business storage.",
  "",
);
for (const t of inventory.sql.retired)
  sqlDict.push(
    `### ${t.name}`,
    "",
    `Removed by ${link(t.retiredBy)}. Historical fields: ${Object.keys(t.fields)
      .map((n) => "`" + n + "`")
      .join(", ")}.`,
    "",
  );
sqlDict.push(
  "## Sequelize mappings",
  "",
  "| Model | Physical table | Declared attributes | Source |",
  "|---|---|---|---|",
);
for (const m of inventory.sql.orm)
  sqlDict.push(
    `| ${m.name} | <code>${m.table}</code> | ${Object.entries(m.attributes)
      .map(([n, f]) => `<code>${n} → ${f.name}</code>`)
      .join(", ")} | ${link(m.source)} |`,
  );
write("appendices/SQL_DATA_DICTIONARY.md", sqlDict);
const mongoDict = [
  "# MongoDB data dictionary",
  "",
  "Models were loaded against an isolated disconnected Mongoose instance. Collection names therefore reflect Mongoose naming/explicit collection options, not a live database listing. Nested paths and document arrays are expanded; [] denotes repeated embedded records. An embedded record is not a separate collection. Mixed/Object values remain intentionally open unless validation/service rules narrow them.",
  "",
  "Unique/sparse/partial/TTL indexes are schema declarations. Runtime deployment, index build status, duplicate historical records and actual TTL timing require database inspection. Full serializable field options, index definitions and virtual names remain in [source-inventory.json](../source-inventory.json).",
  "",
  ...inventory.mongo.map(
    (m) => `- [${m.name}](#${slug(m.name)}) — <code>${m.collection}</code>`,
  ),
  "",
];
for (const m of inventory.mongo) {
  mongoDict.push(
    `## ${m.name}`,
    "",
    `Collection: <code>${m.collection}</code>. Source: ${link(m.source)}. Options: ${inline(m.options)}.`,
    "",
    "| Field path | Type | Required declaration | Enum / ref | Default / other constraints |",
    "|---|---|---|---|---|",
  );
  for (const f of m.fields) {
    const opts = { ...f.options };
    delete opts.type;
    delete opts.required;
    delete opts.enum;
    delete opts.ref;
    mongoDict.push(
      `| <code>${f.path}</code> | ${f.type} | ${typeof f.options.required === "string" ? "Conditional; inspect source" : f.required ? "Yes" : "No"} | ${[f.enum?.length ? inline(f.enum) : "", f.ref ? `ref: ${f.ref}` : ""].filter(Boolean).join("; ") || "—"} | ${Object.keys(opts).length ? inline(opts) : "—"} |`,
    );
  }
  mongoDict.push(
    "",
    "Indexes:",
    "",
    ...m.indexes.map((i) => `- ${inline(i)}`),
    "",
    `Virtuals: ${m.virtuals.map((v) => "`" + v + "`").join(", ") || "None declared"}.`,
    "",
  );
}
write("appendices/MONGO_DATA_DICTIONARY.md", mongoDict);
function groupSql(n) {
  if (/^(orders$|order_|payments$|payment_|refund_|cod_|idempotency)/.test(n))
    return "commerce";
  if (
    /^(seller_|vendor_|payout_|platform_fee|penalty|wallet|tax_|tcs_|gst_|e_way)/.test(
      n,
    )
  )
    return "finance-seller";
  if (/^(shipping_|shipment|pincode|holiday|operating)/.test(n))
    return "fulfillment";
  if (
    /^(modules$|permissions$|roles$|role_|user_permissions|user_roles|super_admin|rbac_|permission_|user_kyc|user_sessions|user_login|password_|two_factor)/.test(
      n,
    )
  )
    return "identity-access";
  if (
    /^(deal|product_|categories$|category_|countries$|states$|cities$|hsn_|inventory|subscription|platform_subscription|gift_|return_)/.test(
      n,
    )
  )
    return "catalog-growth";
  return "operations-support";
}
function groupMongo(m) {
  if (/Influencer|Referral/.test(m.name)) return "partner";
  if (
    /Product|Platform|Category|Collection|Coupon|Dynamic|Hsn|Geography|Admin(Country|City|State|Tax|SubTax|Zip)/.test(
      m.name,
    )
  )
    return "catalog-master";
  if (
    /Notification|Analytics|Audit|DomainEvent|Security|MediaCleanup/.test(
      m.name,
    )
  )
    return "communications-operations";
  return "account-fulfillment";
}
const groups = {};
for (const t of inventory.sql.tables)
  (groups[`sql-${groupSql(t.name)}`] ||= []).push({
    id: `SQL_${t.name}`,
    fields: Object.values(t.fields).map((f) => ({
      name: f.name,
      type: f.type,
      key: f.primaryKey ? "PK" : f.references ? "FK" : "",
    })),
  });
for (const m of inventory.mongo)
  (groups[`mongo-${groupMongo(m)}`] ||= []).push({
    id: `MDB_${m.name}`,
    fields: m.fields
      .filter((f) => !f.path.includes(".") && !f.path.includes("[]"))
      .map((f) => ({
        name: f.path,
        type: f.type,
        key: f.path === "_id" ? "PK" : "",
      })),
  });
const diagramIndex = [
  "# Complete entity diagram index",
  "",
  "Every current SQL table and MongoDB model occurs in one domain diagram. SQL_ and MDB_ prefixes distinguish physical stores. Solid identifying lines represent declared SQL foreign-key relationships; dashed lines represent declared Mongoose refs/ORM associations. Logical ID review candidates are kept in the relationship register instead of presenting them as enforced constraints. Embedded and flexible fields are detailed in the dictionaries.",
  "",
];
for (const [group, entities] of Object.entries(groups)) {
  const ids = new Set(entities.map((e) => e.id));
  const mermaid = ["erDiagram"];
  for (const e of entities) {
    mermaid.push(`  ${e.id} {`);
    for (const f of e.fields)
      mermaid.push(
        `    ${String(f.type).replace(/[^a-zA-Z0-9_]/g, "_") || "value"} ${f.name.replace(/[^a-zA-Z0-9_]/g, "_")} ${f.key}`.trimEnd(),
      );
    mermaid.push("  }");
  }
  for (const r of relations.filter(
    (r) => ids.has(r.from) && ids.has(r.to) && !r.kind.startsWith("Logical"),
  )) {
    const parent = r.nullable === true ? "|o" : "||";
    const child = r.unique ? "o|" : "o{";
    const line = r.kind === "SQL FK declaration" ? "--" : "..";
    mermaid.push(`  ${r.from} ${parent}${line}${child} ${r.to} : "${r.field}"`);
  }
  write(`diagrams/${group}.mmd`, mermaid);
  diagramIndex.push(
    `## ${group}`,
    "",
    `${entities.length} entities. [Editable Mermaid source](${group}.mmd).`,
    "",
    "```mermaid",
    ...mermaid,
    "```",
    "",
  );
}
write("diagrams/INDEX.md", diagramIndex);
const coverage = {
  baseline: inventory.baseline,
  files: inventory.files.length,
  modules: inventory.backendModules.length,
  operations: operations.length,
  routeFiles: swaggerCoverage.routeFiles.length,
  routeRegistrations: swaggerCoverage.registrations,
  duplicateRegistrations: swaggerCoverage.collisions.length,
  sqlTables: inventory.sql.tables.length,
  sqlFields: inventory.sql.tables.reduce(
    (n, t) => n + Object.keys(t.fields).length,
    0,
  ),
  mongoModels: inventory.mongo.length,
  mongoFields: inventory.mongo.reduce((n, m) => n + m.fields.length, 0),
  migrations: inventory.sql.migrations.length,
  retiredTables: inventory.sql.retired.length,
  routines: inventory.routines.length,
  frontendRouteDeclarations: inventory.screens.filter(
    (s) => s.type === "route-declaration",
  ).length,
  screenComponents: inventory.screens.filter(
    (s) => s.type === "screen/component",
  ).length,
  jobs: inventory.jobs.length,
  workers: inventory.workers.length,
  notificationCases: notifications.cases.length,
  configurationKeys: envKeys.size,
  relationships: relations.length,
  domainDiagramCount: Object.keys(groups).length,
  requirementFamilies: domainCodes,
};
write("coverage.json", json(coverage) + "\n");
const cov = [
  "# Coverage and traceability",
  "",
  "Baseline: 16 December 2026. Coverage is against source declarations, not live production state. Counts below are derived from the current inventory; detailed registers are part of the FRD/ERD delivery.",
  "",
  "| Inventory | Count | Review location |",
  "|---|---:|---|",
];
for (const [label, n, target] of [
  ["Backend domains", coverage.modules, "appendices/BACKEND_REGISTER.md"],
  ["Mounted route files", coverage.routeFiles, "appendices/API_REGISTER.md"],
  [
    "Route registrations",
    coverage.routeRegistrations,
    "appendices/API_REGISTER.md",
  ],
  [
    "Distinct HTTP operations",
    coverage.operations,
    "appendices/API_REGISTER.md",
  ],
  [
    "Duplicate method/path registrations retained",
    coverage.duplicateRegistrations,
    "appendices/API_REGISTER.md",
  ],
  [
    "Current SQL tables",
    coverage.sqlTables,
    "appendices/SQL_DATA_DICTIONARY.md",
  ],
  ["SQL fields", coverage.sqlFields, "appendices/SQL_DATA_DICTIONARY.md"],
  [
    "MongoDB models",
    coverage.mongoModels,
    "appendices/MONGO_DATA_DICTIONARY.md",
  ],
  [
    "MongoDB paths including embedded/array paths",
    coverage.mongoFields,
    "appendices/MONGO_DATA_DICTIONARY.md",
  ],
  ["Forward migrations", coverage.migrations, "source-inventory.json"],
  [
    "Retired SQL tables retained as history",
    coverage.retiredTables,
    "appendices/SQL_DATA_DICTIONARY.md",
  ],
  ["Class routines", coverage.routines, "appendices/BACKEND_REGISTER.md"],
  [
    "Frontend route declarations/expressions",
    coverage.frontendRouteDeclarations,
    "appendices/FRONTEND_REGISTER.md",
  ],
  [
    "Page/screen components",
    coverage.screenComponents,
    "appendices/FRONTEND_REGISTER.md",
  ],
  ["Periodic jobs", coverage.jobs, "appendices/OPERATIONS_AND_INTEGRATIONS.md"],
  [
    "Worker queues",
    coverage.workers,
    "appendices/OPERATIONS_AND_INTEGRATIONS.md",
  ],
  [
    "Notification catalogue entries",
    coverage.notificationCases,
    "appendices/STATES_AND_NOTIFICATIONS.md",
  ],
  [
    "Environment variable names",
    coverage.configurationKeys,
    "appendices/OPERATIONS_AND_INTEGRATIONS.md",
  ],
  [
    "Recorded source files with SHA-256",
    coverage.files,
    "source-inventory.json",
  ],
  [
    "Complete domain entity diagrams",
    coverage.domainDiagramCount,
    "diagrams/INDEX.md",
  ],
])
  cov.push(`| ${label} | ${n} | [Register](${target}) |`);
cov.push(
  "",
  "## Module-to-requirement mapping",
  "",
  "| Module | Requirement family | Interfaces / implementation |",
  "|---|---|---|",
);
for (const module of inventory.backendModules)
  cov.push(
    `| ${module} | FR-${domainCodes[module]} | [Backend register](appendices/BACKEND_REGISTER.md#${module}-fr-${domainCodes[module].toLowerCase()}) |`,
  );
cov.push(
  "",
  "Seller financial routines also map to FR-FIN; CA reporting maps to FR-ANA; shared files, metadata, search and background infrastructure map to FR-OPS. UI browsing also maps to FR-HOM. Each API row retains its own stable operation reference.",
  "",
  "## Review discipline",
  "",
  "1. Review the FRD by requirement family and execute its acceptance scenarios.",
  "2. Review every API row and frontend route/component; identify access/configuration differences.",
  "3. Review every current entity/field, constraint/index declaration and relationship classification.",
  "4. Resolve declared-only, partial, placeholder, retired and source/runtime differences before sign-off.",
  "5. Regenerate after code changes and run the documentation validation command.",
  "",
  "The file manifest covers backend source, migrations, scripts, SQL bootstrap and the three frontend source trees. Hidden files, dependencies, build products, uploaded content, logs and environment-secret files are excluded deliberately. SQL bootstrap is preserved as source evidence; forward migrations determine the reconstructed current schema. Free-function features remain covered by the file manifest and domain registers even though the class-routine count excludes them.",
  "",
  "## Reproduction",
  "",
  "From backend/:",
  "",
  "```sh",
  "npm run documentation:generate",
  "npm run documentation:check",
  "```",
  "",
  "Generation records SQL schema declarations in memory and constructs disconnected Mongoose schemas. It neither migrates a database nor sends notifications/provider requests. The checks establish inventory consistency and source freshness; they do not substitute for runtime business acceptance.",
  "",
  "## Source fingerprint manifest",
  "",
  "| Source file | SHA-256 |",
  "|---|---|",
);
for (const f of inventory.files)
  cov.push(`| [${f.path}](../../${f.path}) | <code>${f.sha256}</code> |`);
write("COVERAGE.md", cov);
const requests = [
  "# Request validation contracts",
  "",
  "Every reusable OpenAPI schema is retained below. The API register links each operation to its complete request contract. Root body/query/params groups are included where declared. Custom executable validators still require the original validation source; JSON descriptions cannot express arbitrary code.",
  "",
];
function schemaRows(d, prefix = "$") {
  const rows = [
    {
      path: prefix,
      type: d.type || "any",
      flags: d.flags,
      allowed: d.allow,
      rules: d.rules,
      conditions: d.whens || d.dependencies || d.matches,
    },
  ];
  for (const [key, val] of Object.entries(d.keys || {}))
    rows.push(...schemaRows(val, `${prefix}.${key}`));
  for (const val of d.items || []) rows.push(...schemaRows(val, `${prefix}[]`));
  return rows;
}
for (const [name, schema] of Object.entries(spec.components.schemas)) {
  requests.push(
    `## ${name}`,
    "",
    "| Field | Type | Presence/default/flags | Allowed values | Rules/conditions |",
    "|---|---|---|---|---|",
  );
  for (const row of schemaRows(schema["x-joi"] || {}))
    requests.push(
      `| ${esc(row.path)} | ${esc(row.type)} | ${inline(row.flags)} | ${inline(row.allowed)} | ${inline({ rules: row.rules, conditions: row.conditions })} |`,
    );
  requests.push("");
}
write("appendices/REQUEST_CONTRACT_REGISTER.md", requests);
console.log(
  `Rendered registers and ${coverage.domainDiagramCount} domain diagrams for ${coverage.sqlTables + coverage.mongoModels} current entities.`,
);
