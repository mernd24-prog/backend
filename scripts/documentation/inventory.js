/* Read-only source inventory. Database migrations run against an in-memory recorder,
   never a database. Model schemas use an isolated, disconnected Mongoose instance. */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const acorn = require("acorn");
const Sequelize = require("sequelize");
const mongoose = new (require("mongoose").Mongoose)();
const project = path.resolve(__dirname, "../../..");
const backend = path.join(project, "backend");
const output = path.join(project, "docs/requirements");
const rel = (f) => path.relative(project, f).replaceAll("\\", "/");
const text = (f) => fs.readFileSync(f, "utf8");
function files(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (
      [
        "node_modules",
        ".git",
        "dist",
        "build",
        "uploads",
        "logs",
        ".next",
      ].includes(e.name) ||
      e.name.startsWith(".")
    )
      return [];
    const target = path.join(dir, e.name);
    return e.isDirectory() ? files(target) : [target];
  });
}
function clean(value, seen = new Set()) {
  if (value === undefined) return undefined;
  if (typeof value === "function") return value.toString();
  if (value instanceof mongoose.Schema)
    return { embeddedSchema: true, paths: Object.keys(value.paths) };
  if (value instanceof RegExp) return value.toString();
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  const out = Array.isArray(value)
    ? value.map((x) => clean(x, seen))
    : Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, clean(v, seen)]),
      );
  seen.delete(value);
  return out;
}
function split(sql, delimiter = ",") {
  const out = [];
  let start = 0,
    level = 0,
    quote = null,
    dollar = null;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (dollar) {
      if (sql.startsWith(dollar, i)) {
        i += dollar.length - 1;
        dollar = null;
      }
      continue;
    }
    if (quote) {
      if (c === quote) {
        if (sql[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "$") {
      const m = sql.slice(i).match(/^\$\w*\$/);
      if (m) {
        dollar = m[0];
        i += dollar.length - 1;
        continue;
      }
    }
    if (c === "(") level++;
    if (c === ")") level--;
    if (c === delimiter && level === 0) {
      out.push(sql.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (sql.slice(start).trim()) out.push(sql.slice(start).trim());
  return out;
}
const tables = {},
  retired = {},
  sqlLog = [],
  migrations = [],
  unsupportedDdl = [],
  orm = [],
  associations = [];
let source = "";
function table(name) {
  return (tables[name] ||= {
    name,
    fields: {},
    constraints: [],
    indexes: [],
    sources: [],
  });
}
function touch(t) {
  if (!t.sources.includes(source)) t.sources.push(source);
}
function sqlColumn(definition) {
  const match = definition.trim().match(/^"?([a-zA-Z_][\w]*)"?\s+([\s\S]+)$/);
  if (!match) return null;
  const [, name, rest] = match;
  const type = rest
    .split(
      /\s+(?:NOT\s+NULL|NULL|DEFAULT|PRIMARY|UNIQUE|REFERENCES|CHECK|CONSTRAINT|GENERATED)\b/i,
    )[0]
    .trim();
  const ref = rest.match(/REFERENCES\s+"?(\w+)"?\s*\(\s*"?(\w+)"?\s*\)/i);
  return {
    name,
    type,
    nullable: !/NOT\s+NULL|PRIMARY\s+KEY/i.test(rest),
    primaryKey: /PRIMARY\s+KEY/i.test(rest),
    unique: /\bUNIQUE\b/i.test(rest),
    definition,
    ...(ref ? { references: { table: ref[1], key: ref[2] } } : {}),
    source,
  };
}
function query(sql, options = {}) {
  sqlLog.push({ source, sql: String(sql), options: clean(options) });
  const normalized = String(sql).replace(/--[^\n]*/g, "");
  for (const stmt of split(normalized, ";")) {
    let m;
    if (
      (m = stmt.match(
        /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?(\w+)"?\s*\(([\s\S]*)\)\s*$/i,
      ))
    ) {
      const t = table(m[1]);
      touch(t);
      for (const item of split(m[2])) {
        if (
          /^(CONSTRAINT|FOREIGN|PRIMARY|UNIQUE|CHECK|EXCLUDE)\b/i.test(
            item.trim(),
          )
        ) {
          t.constraints.push({ definition: item, source });
          continue;
        }
        const field = sqlColumn(item);
        if (field && !t.fields[field.name]) t.fields[field.name] = field;
      }
    } else if (
      (m = stmt.match(
        /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?"?(\w+)"?\s+([\s\S]+)$/i,
      ))
    ) {
      const t = table(m[1]);
      touch(t);
      for (const action of split(m[2])) {
        let a;
        if (
          (a = action.match(
            /^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([\s\S]+)/i,
          )) &&
          !/^(CONSTRAINT|FOREIGN|PRIMARY|UNIQUE|CHECK|EXCLUDE)\b/i.test(a[1])
        ) {
          const f = sqlColumn(a[1]);
          if (f && !t.fields[f.name]) t.fields[f.name] = f;
        } else if (
          (a = action.match(/^DROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?"?(\w+)"?/i))
        )
          delete t.fields[a[1]];
        else if (
          (a = action.match(/^ALTER\s+COLUMN\s+"?(\w+)"?\s+([\s\S]+)/i))
        ) {
          const f = (t.fields[a[1]] ||= {
            name: a[1],
            type: "See alteration",
            source,
          });
          (f.alterations ||= []).push({ definition: a[2], source });
          if (/DROP\s+NOT\s+NULL/i.test(a[2])) f.nullable = true;
          if (/SET\s+NOT\s+NULL/i.test(a[2])) f.nullable = false;
          const ty = a[2].match(/^TYPE\s+(.+?)(?:\s+USING|$)/i);
          if (ty) f.type = ty[1];
        } else if (/^(ADD|DROP)\s+CONSTRAINT/i.test(action)) {
          const name = action.match(
            /CONSTRAINT\s+(?:IF\s+EXISTS\s+)?"?(\w+)"?/i,
          )?.[1];
          if (/^DROP/i.test(action)) {
            t.constraints = t.constraints.filter(
              (c) => c.name !== name && !c.definition?.includes(name),
            );
            if (name === `${t.name}_pkey`)
              for (const f of Object.values(t.fields)) f.primaryKey = false;
          } else t.constraints.push({ name, definition: action, source });
        } else if (action.trim())
          unsupportedDdl.push({
            source,
            statement: `ALTER TABLE ${t.name} ${action}`,
          });
      }
    } else if (
      (m = stmt.match(
        /^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?"?(\w+)"?\s+ON\s+"?(\w+)"?\s*([\s\S]+)/i,
      ))
    ) {
      const t = table(m[3]);
      touch(t);
      t.indexes = t.indexes.filter((i) => i.name !== m[2]);
      t.indexes.push({ name: m[2], unique: !!m[1], definition: stmt, source });
    } else if (
      (m = stmt.match(/^DROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?"?(\w+)"?/i))
    ) {
      for (const t of Object.values(tables))
        t.indexes = t.indexes.filter((i) => i.name !== m[1]);
    } else if (
      (m = stmt.match(/^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?"?(\w+)"?/i))
    ) {
      if (tables[m[1]]) {
        retired[m[1]] = { ...tables[m[1]], retiredBy: source };
        delete tables[m[1]];
      }
    } else if (
      /^(CREATE\s+(?:TABLE|UNIQUE\s+INDEX|INDEX)|ALTER\s+TABLE|DROP\s+TABLE)/i.test(
        stmt,
      )
    )
      unsupportedDdl.push({ source, statement: stmt });
  }
  if (/information_schema\.tables/.test(sql)) {
    const name =
      options.bind?.[0] ||
      options.replacements?.[0] ||
      String(sql).match(/table_name\s*=\s*'([^']+)'/i)?.[1];
    return Promise.resolve([name && tables[name] ? [{ exists: 1 }] : [], {}]);
  }
  return Promise.resolve([[], {}]);
}
function sequelizeField(name, field) {
  return {
    name,
    type: field.type?.toString?.() || String(field.type),
    nullable: field.allowNull !== false && !field.primaryKey,
    primaryKey: !!field.primaryKey,
    unique: clean(field.unique),
    default: clean(field.defaultValue),
    references: clean(field.references),
    options: clean({ ...field, type: undefined }),
    source,
  };
}
const qi = {
  sequelize: {
    query,
    async transaction() {
      return { async commit() {}, async rollback() {} };
    },
  },
  async createTable(name, fields) {
    const t = table(name);
    touch(t);
    for (const [n, f] of Object.entries(fields))
      t.fields[n] ||= sequelizeField(n, f);
  },
  async addColumn(name, field, definition) {
    const t = table(name);
    touch(t);
    t.fields[field] = sequelizeField(field, definition);
  },
  async changeColumn(name, field, definition) {
    const t = table(name);
    touch(t);
    t.fields[field] = {
      ...t.fields[field],
      ...Object.fromEntries(
        Object.entries(sequelizeField(field, definition)).filter(
          ([, v]) => v !== undefined,
        ),
      ),
    };
  },
  async removeColumn(name, field) {
    if (tables[name]) delete tables[name].fields[field];
  },
  async describeTable(name) {
    if (!tables[name]) throw new Error(`Table not found: ${name}`);
    return tables[name].fields;
  },
  async showAllTables() {
    return Object.keys(tables);
  },
  async dropTable(name) {
    if (tables[name]) {
      retired[name] = { ...tables[name], retiredBy: source };
      delete tables[name];
    }
  },
  async addIndex(name, fields, options = {}) {
    const t = table(name);
    touch(t);
    t.indexes.push({
      fields,
      ...clean(options),
      transaction: undefined,
      source,
    });
  },
  async removeIndex(name, index) {
    if (tables[name])
      tables[name].indexes = tables[name].indexes.filter(
        (i) => i.name !== index,
      );
  },
};
const modelCache = new Map(),
  modelSources = {};
function loadModel(file) {
  if (modelCache.has(file)) return modelCache.get(file).exports;
  const module = { exports: {} };
  modelCache.set(file, module);
  const native = createRequire(file);
  function req(id) {
    if (id === "mongoose") return mongoose;
    if (id.endsWith("/mongo-client")) return { mongoose };
    if (id.endsWith("/sequelize-client"))
      return {
        sequelize: {
          define(name, attrs, options) {
            const entry = {
              name,
              table: options.tableName,
              source: rel(file),
              attributes: Object.fromEntries(
                Object.entries(attrs).map(([n, a]) => [
                  n,
                  sequelizeField(a.field || n, a),
                ]),
              ),
              options: clean(options),
            };
            orm.push(entry);
            const model = {};
            for (const type of [
              "hasMany",
              "belongsTo",
              "hasOne",
              "belongsToMany",
            ])
              model[type] = (other, settings) =>
                associations.push({
                  from: name,
                  to: other._docName,
                  type,
                  settings,
                  source: rel(file),
                });
            model._docName = name;
            return model;
          },
        },
      };
    if (id.startsWith(".")) return loadModel(native.resolve(id));
    return native(id);
  }
  const before = new Set(Object.keys(mongoose.models));
  vm.runInThisContext(
    `(function(require,module,exports,__filename,__dirname){${text(file)}\n})`,
    { filename: file },
  )(req, module, module.exports, file, path.dirname(file));
  for (const n of Object.keys(mongoose.models))
    if (!before.has(n)) modelSources[n] = rel(file);
  return module.exports;
}
function mongoFields(schema, prefix = "", seen = new Set()) {
  if (seen.has(schema)) return [];
  seen.add(schema);
  const out = [];
  schema.eachPath((name, field) => {
    const fieldPath = `${prefix}${name}`;
    out.push({
      path: fieldPath,
      type: field.instance,
      options: clean(field.options),
      required:
        typeof field.isRequired === "boolean" ? field.isRequired : false,
      enum: field.enumValues || field.caster?.enumValues,
      ref: field.options?.ref || field.caster?.options?.ref,
    });
    if (field.schema)
      out.push(
        ...mongoFields(
          field.schema,
          `${fieldPath}${field.$isMongooseDocumentArray ? "[]" : ""}.`,
          seen,
        ),
      );
    if (field.$isMongooseArray && !field.schema)
      out.push({
        path: `${fieldPath}[]`,
        type: field.caster?.instance || "Mixed",
        options: clean(field.caster?.options || {}),
      });
  });
  seen.delete(schema);
  return out;
}
function astWalk(node, visitor) {
  if (!node || typeof node !== "object") return;
  if (node.type) visitor(node);
  for (const v of Object.values(node))
    if (Array.isArray(v)) v.forEach((x) => astWalk(x, visitor));
    else if (v && typeof v === "object") astWalk(v, visitor);
}
async function build() {
  const all = [
    "backend/src",
    "backend/sequelize/migrations",
    "backend/scripts",
    "backend/sql",
    "backend/test",
    "Admin/src",
    "customer/src",
    "influencer/src",
  ]
    .flatMap((dir) => files(path.join(project, dir)))
    .filter((f) => /\.(js|jsx|ts|tsx|json|sql|html|css|py|txt)$/.test(f));
  for (const file of files(path.join(backend, "sequelize/migrations"))
    .filter((f) => f.endsWith(".js"))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b)))) {
    source = rel(file);
    const migration = require(file);
    if (migration.up.length >= 2)
      await migration.up(qi, Sequelize, { transaction: {} });
    else await migration.up({ queryInterface: qi, Sequelize, transaction: {} });
    migrations.push({
      id: migration.id || path.basename(file, ".js"),
      source,
      hash: crypto.createHash("sha256").update(text(file)).digest("hex"),
    });
  }
  console.log("Migration declaration replay complete");
  source = "backend/scripts/db/run-sequelize-migrations.js";
  await query(
    "CREATE TABLE IF NOT EXISTS _app_migrations (id VARCHAR(128) PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW());",
  );
  for (const file of all.filter(
    (f) =>
      f.endsWith(".model.js") ||
      rel(f) === "backend/src/infrastructure/sequelize/models/index.js",
  )) {
    source = rel(file);
    loadModel(file);
  }
  for (const file of all.filter(
    (f) =>
      f.endsWith(".js") &&
      rel(f).startsWith("backend/src/") &&
      !modelCache.has(f) &&
      /mongoose\.model\(/.test(text(f)),
  )) {
    const src = text(file);
    const ast = acorn.parse(src, {
      ecmaVersion: "latest",
      sourceType: "script",
    });
    const selected = ast.body
      .filter(
        (n) =>
          (n.type === "VariableDeclaration" &&
            /new mongoose\.Schema|mongoose\.(models|model)\b/.test(
              src.slice(n.start, n.end),
            )) ||
          (n.type === "ExpressionStatement" &&
            /\w+\.index\(/.test(src.slice(n.start, n.end))),
      )
      .map((n) => src.slice(n.start, n.end))
      .join("\n");
    const before = new Set(Object.keys(mongoose.models));
    vm.runInThisContext(`(function(mongoose){${selected}\n})`, {
      filename: file,
    })(mongoose);
    for (const name of Object.keys(mongoose.models))
      if (!before.has(name)) modelSources[name] = rel(file);
  }
  console.log("Disconnected models loaded");
  const mongo = Object.entries(mongoose.models)
    .map(([name, model]) => ({
      name,
      collection: model.collection.name,
      source: modelSources[name],
      fields: mongoFields(model.schema),
      indexes: clean(model.schema.indexes()),
      options: clean({
        timestamps: model.schema.options.timestamps,
        strict: model.schema.options.strict,
        versionKey: model.schema.options.versionKey,
        collection: model.schema.options.collection,
      }),
      virtuals: Object.keys(model.schema.virtuals),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const routines = [],
    states = [],
    jobs = [],
    workers = [],
    sourceDdl = [];
  for (const file of all.filter(
    (f) => f.endsWith(".js") && rel(f).startsWith("backend/src/"),
  )) {
    const src = text(file),
      relative = rel(file);
    const ast = acorn.parse(src, {
      ecmaVersion: "latest",
      sourceType: "script",
      locations: true,
    });
    astWalk(ast, (node) => {
      if (node.type === "ClassDeclaration") {
        for (const n of node.body.body)
          if (n.key && n.key.name !== "constructor")
            routines.push({
              file: relative,
              class: node.id?.name,
              name: n.key.name || n.key.value,
              line: n.loc.start.line,
              parameters: src
                .slice(n.value.start, n.value.body?.start || n.value.end)
                .slice(0, 180),
            });
      }
      if (
        node.type === "VariableDeclarator" &&
        node.id.type === "Identifier" &&
        /STATUS|_TYPE|_MODE|_STAGE|_PROVIDER|ROLES|ACTIONS|_CYCLE|_VISIBILITY|_STATE|_REASON|DEFAULT_SETTINGS|DEFAULT_MARKETING|^ALLOWED$/.test(
          node.id.name,
        ) &&
        ["ObjectExpression", "ArrayExpression"].includes(node.init?.type)
      )
        states.push({
          file: relative,
          name: node.id.name,
          declaration: src.slice(node.init.start, node.init.end),
          line: node.loc.start.line,
        });
      if (
        node.type === "CallExpression" &&
        ["runPeriodicJob", "createWorker"].includes(node.callee?.name)
      ) {
        const name = node.arguments[0]?.value;
        if (!name) return;
        const item = {
          name,
          file: relative,
          line: node.loc.start.line,
          declaration: src.slice(node.start, node.end),
        };
        (node.callee.name === "runPeriodicJob" ? jobs : workers).push(item);
      }
      if (
        node.type === "CallExpression" &&
        node.callee?.property?.name === "createTable"
      )
        sourceDdl.push({
          file: relative,
          line: node.loc.start.line,
          declaration: src.slice(node.start, node.end),
        });
      if (
        (node.type === "TemplateLiteral" || node.type === "Literal") &&
        /CREATE\s+TABLE|ALTER\s+TABLE/i.test(src.slice(node.start, node.end))
      ) {
        if (node.type === "Literal" && typeof node.value !== "string") return;
        sourceDdl.push({
          file: relative,
          line: node.loc.start.line,
          declaration: src.slice(node.start, node.end),
        });
      }
    });
  }
  const screens = all
    .filter(
      (f) =>
        /^(Admin|customer|influencer)\/src\//.test(rel(f)) &&
        /\.(jsx?|tsx?)$/.test(f),
    )
    .flatMap((file) => {
      const src = text(file),
        relative = rel(file),
        result = [];
      if (
        /\/(pages|Pages)\//.test(relative) &&
        /\.jsx?$/.test(file) &&
        /(?:return\s*\(|=>\s*\(|React\.createElement|<[A-Z]|<div|<main)/.test(
          src,
        )
      )
        result.push({
          type: "screen/component",
          file: relative,
          name: path.basename(file),
        });
      for (const match of src.matchAll(
        /\bpath\s*(?:=\s*\{([^}\n]+)\}|=\s*["']([^"']+)["']|:\s*["']([^"']+)["'])/g,
      ))
        result.push({
          type: "route-declaration",
          file: relative,
          path: match[1] || match[2] || match[3],
          line: src.slice(0, match.index).split("\n").length,
        });
      return result;
    });
  const inventory = {
    baseline: "2026-12-16",
    boundary:
      "Checked-out source declarations; no production database introspection or provider execution.",
    files: all
      .map((f) => ({
        path: rel(f),
        sha256: crypto
          .createHash("sha256")
          .update(fs.readFileSync(f))
          .digest("hex"),
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    backendModules: fs
      .readdirSync(path.join(backend, "src/modules"), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort(),
    sql: {
      tables: Object.values(tables).sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
      retired: Object.values(retired),
      migrations,
      statements: sqlLog,
      unsupportedDdl,
      sourceDdl,
      orm,
      associations,
    },
    mongo,
    routines,
    states,
    jobs,
    workers,
    screens,
  };
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(
    path.join(output, "source-inventory.json"),
    `${JSON.stringify(inventory, null, 2)}\n`,
  );
  console.log(
    JSON.stringify(
      {
        files: all.length,
        modules: inventory.backendModules.length,
        tables: inventory.sql.tables.length,
        mongo: mongo.length,
        mongoFields: mongo.reduce((n, m) => n + m.fields.length, 0),
        sqlFields: inventory.sql.tables.reduce(
          (n, t) => n + Object.keys(t.fields).length,
          0,
        ),
        migrations: migrations.length,
        routines: routines.length,
        screens: screens.length,
        jobs: jobs.length,
        workers: workers.length,
        unsupportedDdl: unsupportedDdl.length,
      },
      null,
      2,
    ),
  );
}
if (require.main === module)
  build().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
module.exports = { split, build };
