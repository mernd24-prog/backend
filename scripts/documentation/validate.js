const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const root = path.resolve(__dirname, "../../..");
const dir = path.join(root, "docs/requirements");
const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");
const inventory = JSON.parse(read("source-inventory.json"));
const coverage = JSON.parse(read("coverage.json"));
const spec = require("../../docs/swagger/openapi.json");
const frd = read("FRD.md");
const erd = read("ERD.md");
const families = new Set(
  [...frd.matchAll(/\| (FR-([A-Z]+)-\d{3}) \|/g)].map((m) => m[2]),
);
const requirements = [...frd.matchAll(/^\| (FR-[A-Z]+-\d{3}) \|/gm)].map(
  (m) => m[1],
);
assert.equal(
  new Set(requirements).size,
  requirements.length,
  "Duplicate functional requirement IDs",
);
for (const module of inventory.backendModules)
  assert(
    families.has(coverage.requirementFamilies[module]),
    `Unmapped backend module ${module}`,
  );
for (const f of inventory.files) {
  assert(
    !f.path.split("/").some((p) => p.startsWith(".")),
    `Hidden/secret path in manifest: ${f.path}`,
  );
  assert.equal(
    crypto
      .createHash("sha256")
      .update(fs.readFileSync(path.join(root, f.path)))
      .digest("hex"),
    f.sha256,
    `Source changed: ${f.path}; regenerate documents`,
  );
}
assert.equal(
  inventory.sql.unsupportedDdl.length,
  0,
  "Unparsed schema DDL requires review",
);
assert.equal(coverage.sqlTables, inventory.sql.tables.length);
assert.equal(coverage.mongoModels, inventory.mongo.length);
const sql = read("appendices/SQL_DATA_DICTIONARY.md");
const mongo = read("appendices/MONGO_DATA_DICTIONARY.md");
const diagrams = fs
  .readdirSync(path.join(dir, "diagrams"))
  .filter((f) => f.endsWith(".mmd"))
  .map((f) => read("diagrams/" + f))
  .join("\n");
const declaredEntities = [
  ...diagrams.matchAll(/^\s+(SQL_\w+|MDB_\w+)\s*\{/gm),
].map((m) => m[1]);
assert.equal(
  new Set(declaredEntities).size,
  inventory.sql.tables.length + inventory.mongo.length,
  "Diagram entity coverage",
);
assert.equal(
  declaredEntities.length,
  new Set(declaredEntities).size,
  "Entity repeated across domain diagrams",
);
for (const t of inventory.sql.tables) {
  assert(sql.includes(`## ${t.name}\n`), `Missing SQL table ${t.name}`);
  assert(declaredEntities.includes(`SQL_${t.name}`));
  const block = sql.split(`## ${t.name}\n`)[1].split("\n## ")[0];
  for (const f of Object.values(t.fields))
    assert(
      block.includes(`<code>${f.name}</code>`),
      `Missing column ${t.name}.${f.name}`,
    );
}
for (const m of inventory.mongo) {
  assert(mongo.includes(`## ${m.name}\n`), `Missing MongoDB model ${m.name}`);
  assert(declaredEntities.includes(`MDB_${m.name}`));
  const block = mongo.split(`## ${m.name}\n`)[1].split("\n## ")[0];
  for (const f of m.fields)
    assert(
      block.includes(`<code>${f.path}</code>`),
      `Missing field ${m.name}.${f.path}`,
    );
}
const api = read("appendices/API_REGISTER.md");
for (const [url, methods] of Object.entries(spec.paths))
  for (const method of Object.keys(methods))
    assert(
      api.includes(`${method.toUpperCase()} <code>${url}</code>`),
      `Missing operation ${method} ${url}`,
    );
assert.equal(
  coverage.operations,
  Object.values(spec.paths).reduce(
    (sum, methods) => sum + Object.keys(methods).length,
    0,
  ),
);
const front = read("appendices/FRONTEND_REGISTER.md");
for (const s of inventory.screens)
  assert(front.includes(s.file), `Missing frontend declaration ${s.file}`);
for (const f of inventory.files.filter((f) =>
  /^(Admin|customer|influencer)\/src\//.test(f.path),
))
  assert(front.includes(f.path), `Missing frontend source ${f.path}`);
const routines = read("appendices/BACKEND_REGISTER.md");
for (const r of inventory.routines)
  assert(
    routines.includes(`${r.class}.${r.name}`),
    `Missing routine ${r.class}.${r.name}`,
  );
const operations = read("appendices/OPERATIONS_AND_INTEGRATIONS.md");
for (const j of [...inventory.jobs, ...inventory.workers])
  assert(
    operations.includes(`### ${j.name}`),
    `Missing background work ${j.name}`,
  );
for (const n of [
  "Warranty",
  "NotificationDevice",
  "NotificationPushAttempt",
  "NotificationBusinessEvent",
  "MediaCleanupTask",
])
  assert(
    inventory.mongo.some((m) => m.name === n),
    `Missing inline model ${n}`,
  );
const requests = read("appendices/REQUEST_CONTRACT_REGISTER.md");
for (const name of Object.keys(spec.components.schemas))
  assert(requests.includes(`## ${name}\n`), `Missing request schema ${name}`);
function files(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory()
        ? files(path.join(dir, e.name))
        : [path.join(dir, e.name)],
    );
}
let links = 0;
for (const file of files(dir).filter((f) => f.endsWith(".md"))) {
  const body = fs.readFileSync(file, "utf8");
  for (const [, target] of body.matchAll(/\[[^\]\n]+\]\(([^)\s]+)\)/g)) {
    if (/^(https?:|#|mailto:)/.test(target)) continue;
    const resolved = path.resolve(
      path.dirname(file),
      decodeURIComponent(target.split("#")[0]),
    );
    assert(
      fs.existsSync(resolved),
      `Broken link in ${path.relative(dir, file)}: ${target}`,
    );
    links++;
  }
}
assert(
  frd.includes("Technical review draft") &&
    erd.includes("Technical review draft"),
);
for (const name of ["FRD", "ERD", "COVERAGE", "README"])
  assert(read(`${name}.html`).includes("<!doctype html>"));
console.log(
  `Documentation checks passed: ${requirements.length} functional requirements, ${coverage.operations} operations, ${declaredEntities.length} entities, ${coverage.sqlFields + coverage.mongoFields} fields/paths, ${links} local links.`,
);
