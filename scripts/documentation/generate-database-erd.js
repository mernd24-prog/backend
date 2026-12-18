/* Source-only ERDs. Inventory replay uses an in-memory recorder, never a DB. */
const fs = require('node:fs');
const path = require('node:path');
const { build } = require('./inventory');
const root = path.resolve(__dirname, '../../..');
const output = path.join(root, 'docs/database-erd');
const clean = value => String(value || 'value').replace(/[^a-zA-Z0-9_]/g, '_');
const quote = value => String(value).replaceAll('"', "'").replace(/[\r\n]/g, ' ');

async function main() {
  await build();
  const inventory = JSON.parse(fs.readFileSync(path.join(root, 'docs/requirements/source-inventory.json')));
  if (inventory.sql.unsupportedDdl.length) throw new Error('Unsupported DDL requires review before generating ERDs');
  fs.mkdirSync(output, { recursive: true });
  const entities = [];
  const relations = [];
  for (const table of inventory.sql.tables) {
    entities.push({ id: `PG_${table.name}`, store: 'postgresql', name: table.name,
      source: [...new Set(Object.values(table.fields).map(f => f.source))],
      fields: Object.values(table.fields).map(f => ({ name: f.name, type: f.type,
        keys: [f.primaryKey && 'PK', f.references && 'FK', f.unique && 'UK'].filter(Boolean),
        comment: f.nullable ? 'nullable' : 'required' })) });
    for (const field of Object.values(table.fields)) {
      const target = field.references?.table || field.references?.model;
      if (target) relations.push({ from: `PG_${target}`, to: `PG_${table.name}`, field: field.name,
        kind: 'sql_fk', optional: field.nullable, unique: field.unique || field.primaryKey });
    }
    for (const constraint of table.constraints) {
      const match = constraint.definition?.match(/FOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+"?(\w+)"?\s*\(([^)]+)\)/i);
      if (match) relations.push({ from: `PG_${match[2]}`, to: `PG_${table.name}`,
        field: match[1].replaceAll('"', ''), kind: 'sql_fk', optional: true, unique: false });
    }
  }
  for (const model of inventory.mongo) {
    entities.push({ id: `MDB_${model.name}`, store: 'mongodb', name: model.collection, source: [model.source],
      fields: model.fields.map(f => ({ name: f.path, type: f.type,
        keys: [f.path === '_id' && 'PK', f.options?.unique && 'UK'].filter(Boolean),
        comment: `${f.path}; ${f.required ? 'required declaration' : 'optional or conditional'}${f.ref ? `; ref ${f.ref}` : ''}${f.enum?.length ? `; enum ${f.enum.join('|')}` : ''}` })) });
    for (const field of model.fields) if (field.ref) relations.push({ from: `MDB_${field.ref}`, to: `MDB_${model.name}`,
      field: field.path, kind: 'mongoose_ref', optional: !field.required, unique: !!field.options?.unique });
  }
  // Logical references are labelled separately: these are not database constraints.
  const modelTables = Object.fromEntries(inventory.sql.orm.map(m => [m.name, m.table]));
  for (const association of inventory.sql.associations.filter(a => a.type === 'belongsTo')) {
    const from = `PG_${modelTables[association.to]}`;
    const to = `PG_${modelTables[association.from]}`;
    const field = association.settings.foreignKey;
    if (!relations.some(r => r.from === from && r.to === to && r.field === field)) {
      relations.push({ from, to, field, kind: 'orm_association', optional: true });
    }
  }
  const sqlTargets = { order_id: 'PG_orders', order_item_id: 'PG_order_items', payment_id: 'PG_payments',
    wallet_id: 'PG_wallets', invoice_id: 'PG_tax_invoices', parent_invoice_id: 'PG_tax_invoices',
    shipment_id: 'PG_shipments', deal_id: 'PG_deals', organization_id: 'PG_seller_organizations',
    role_id: 'PG_roles', permission_id: 'PG_permissions', module_id: 'PG_modules', parent_module_id: 'PG_modules',
    buyer_id: 'MDB_User', seller_id: 'MDB_User', user_id: 'MDB_User',
    product_id: 'MDB_Product', warehouse_id: 'MDB_Warehouse' };
  const mongoTargets = { orderId: 'PG_orders', orderItemId: 'PG_order_items',
    organizationId: 'PG_seller_organizations', userId: 'MDB_User', sellerId: 'MDB_User',
    buyerId: 'MDB_User', customerId: 'MDB_User', productId: 'MDB_Product', warehouseId: 'MDB_Warehouse' };
  for (const table of inventory.sql.tables) for (const field of Object.values(table.fields)) {
    if (sqlTargets[field.name] && !relations.some(r => r.to === `PG_${table.name}` && r.field === field.name)) relations.push({ from: sqlTargets[field.name],
      to: `PG_${table.name}`, field: field.name, kind: 'logical_id_candidate', optional: true });
  }
  for (const model of inventory.mongo) for (const field of model.fields) {
    const leaf = field.path.split('.').at(-1).replace(/\[\]/g, '');
    if (!field.ref && mongoTargets[leaf]) relations.push({ from: mongoTargets[leaf], to: `MDB_${model.name}`,
      field: field.path, kind: 'logical_id_candidate', optional: true });
  }
  const ids = new Set(entities.map(e => e.id));
  const unresolved = relations.filter(r => !ids.has(r.from) || !ids.has(r.to));
  const seen = new Set();
  const validRelations = relations.filter(r => {
    const key = `${r.from}:${r.to}:${r.field}:${r.kind}`;
    if (!ids.has(r.from) || !ids.has(r.to) || seen.has(key)) return false;
    seen.add(key); return true;
  });
  function diagram(filename, selected, selectedRelations = validRelations) {
    const selectedIds = new Set(selected.map(e => e.id));
    const lines = ['---', 'config:', '  maxTextSize: 1000000', '  er:', '    useMaxWidth: false', '---',
      'erDiagram', '  direction LR', '  %% PG = PostgreSQL; MDB = MongoDB. Dashed logical_id_candidate lines are unverified ID correspondences.'];
    for (const entity of selected) {
      lines.push(`  ${entity.id}["${quote(entity.store + ': ' + entity.name)}"] {`);
      const fields = new Set();
      for (const field of entity.fields) {
        let name = clean(field.name);
        while (fields.has(name)) name += '_';
        fields.add(name);
        lines.push(`    ${clean(field.type)} ${name}${field.keys.length ? ` ${field.keys.join(',')}` : ''} "${quote(field.comment)}"`);
      }
      lines.push('  }');
    }
    for (const r of selectedRelations) if (selectedIds.has(r.from) && selectedIds.has(r.to)) {
      lines.push(`  ${r.from} ${r.optional ? '|o' : '||'}${r.kind === 'sql_fk' ? '--' : '..'}${r.unique ? 'o|' : 'o{'} ${r.to} : "${r.kind}: ${quote(r.field)}"`);
    }
    fs.writeFileSync(path.join(output, filename), lines.join('\n') + '\n');
  }
  diagram('full-backend.mmd', entities);
  diagram('postgresql.mmd', entities.filter(e => e.store === 'postgresql'));
  diagram('mongodb.mmd', entities.filter(e => e.store === 'mongodb'));
  const cross = validRelations.filter(r => r.from.startsWith('PG_') !== r.to.startsWith('PG_'));
  const crossIds = new Set(cross.flatMap(r => [r.from, r.to]));
  diagram('cross-database.mmd', entities.filter(e => crossIds.has(e.id)), cross);
  const counts = { postgresqlTables: inventory.sql.tables.length, postgresqlColumns: inventory.sql.tables.reduce((n,t) => n + Object.keys(t.fields).length,0),
    mongooseModels: inventory.mongo.length, mongoFieldPaths: inventory.mongo.reduce((n,m) => n + m.fields.length,0),
    relationships: validRelations.length, unresolvedReferences: unresolved };
  fs.writeFileSync(path.join(output, 'schema-manifest.json'), JSON.stringify({ generatedFrom: 'Current source declarations; not live database inspection', counts, entities, relationships: validRelations }, null, 2) + '\n');
  fs.writeFileSync(path.join(output, 'README.md'), `# Backend database ERDs\n\nGenerated from the current migration declarations and disconnected Mongoose schemas. No database connection or business-data query is used.\n\n| Diagram | Contents |\n|---|---|\n| [Full backend](full-backend.mmd) | All ${entities.length} source-defined entities and their fields, including nested Mongo paths |\n| [PostgreSQL](postgresql.mmd) | ${counts.postgresqlTables} tables, ${counts.postgresqlColumns} columns |\n| [MongoDB](mongodb.mmd) | ${counts.mongooseModels} registered models, ${counts.mongoFieldPaths} field paths |\n| [Cross-database](cross-database.mmd) | Entities with logical references between PostgreSQL and MongoDB |\n| [Backend workflow](backend-workflow.mmd) | Request flow, database ownership, and transaction boundaries |\n\nOpen an .mmd file in a Mermaid preview. The full diagrams are intentionally large; use the dedicated database diagrams or the existing [domain diagrams](../requirements/diagrams/INDEX.md) for navigation. Large diagrams set a larger Mermaid text limit in frontmatter; some viewers impose their own rendering limits.\n\n## Reading the diagrams\n\n- PG_ entities are PostgreSQL tables; MDB_ entities are Mongoose models labelled with their actual collection names.\n- Solid sql_fk edges are SQL foreign-key declarations from migrations. Dashed mongoose_ref edges are Mongoose references, not enforced database foreign keys. Dashed orm_association edges are Sequelize associations whose SQL constraints must be verified separately.\n- Dashed logical_id_candidate edges are inferred from ID field names and need service-level review. Actor IDs can be polymorphic, particularly influencer accounts; a candidate User edge does not prove every ID belongs to User.\n- Edges run from referenced entity to referencing entity. Optionality follows declarations where known; logical candidate cardinalities are illustrative. UK marks field-level uniqueness only; composite/partial indexes remain in the inventory.\n- Mongo embedded paths are flattened to Mermaid-safe attribute names; comments preserve the original dot/array paths. Object/Mixed and JSONB fields have no fixed internal schema unless declared in source.\n\n## Scope and evidence\n\nThe [manifest](schema-manifest.json) records every entity, field, relationship and source path. The [source inventory](../requirements/source-inventory.json) retains indexes, migration SQL, model options and constraints. PostgreSQL is reconstructed in migration filename order, applying forward removals. ORM-only declarations and conditional runtime bootstrap differences are not presented as installed tables.\n\nThe earlier [database review](../DATABASE_TABLE_REVIEW.md) observed 67 Mongo collections. These diagrams contain 61 current registered Mongoose models. The review identifies six seed-only collections (countries, gstslabs, platformfees, productattributes, tags, taxclasses) with no verified runtime model; their installed document shapes are not established by these schemas. Retired SQL tables and undeclared legacy collections are excluded. This is a complete source-defined schema diagram, not a claim about the current deployed database. Unresolved declared references: ${unresolved.length}; inspect the manifest if nonzero.\n\n## Regenerate\n\nFrom backend/:\n\n\x60\x60\x60sh\nnode scripts/documentation/generate-database-erd.js\n\x60\x60\x60\n\nThe generator refreshes docs/requirements/source-inventory.json and writes the four schema ERDs, README and manifest. backend-workflow.mmd is maintained separately from the service implementation. It never runs migrations against a real database.\n`);
  console.log('Database ERDs generated:', JSON.stringify(counts));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
