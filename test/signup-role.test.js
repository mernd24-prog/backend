const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const source = readFileSync(require.resolve('../src/modules/rbac/services/rbac.service'), 'utf8');
const body = source.slice(source.indexOf('  async assignSignupRole('), source.indexOf('  async assignRoleToUserBySlug('));
class AppError extends Error { constructor(message, statusCode) { super(message); this.statusCode = statusCode; } }
const Service = vm.runInNewContext(`(class { ${body} })`, { AppError, ROLES: { BUYER: 'buyer', SELLER: 'seller' }, modulesForRole: () => ['orders'], performance, logger: { warn: () => {} } });
function setup(overrides = {}) {
  let writes = 0;
  const service = new Service();
  service.normalizePermissionRow = row => row;
  service.rbacRepository = {
    getSignupRole: async (slug) => {
      return { id: 'role-1', slug, active: true, type: 'system', rolePermissions: [{ permission: { moduleSlug: 'orders' } }], ...overrides };
    },
    assignSignupRole: async (id, role, assignedBy) => { writes++; assert.equal(id, 'user-1'); assert.equal(assignedBy, id); return { roleId: role }; },
  };
  return { service, writes: () => writes };
}
test('matching signup system role uses one role read and assigns synchronously', async () => {
  const { service, writes } = setup();
  assert.equal((await service.assignSignupRole({ id: 'user-1', role: 'seller' })).roleId, 'role-1');
  assert.equal(writes(), 1);
});
test('inactive, custom, mismatching and out-of-scope roles never get assigned', async () => {
  for (const invalid of [{ active: false }, { type: 'custom' }, { slug: 'admin' }, { rolePermissions: [{ permission: { moduleSlug: 'admin' } }] }]) {
    const { service, writes } = setup(invalid);
    await assert.rejects(service.assignSignupRole({ id: 'user-1', role: 'seller' }), AppError);
    assert.equal(writes(), 0);
  }
});
test('privileged account roles cannot use signup assignment', async () => {
  const { service, writes } = setup();
  await assert.rejects(service.assignSignupRole({ id: 'user-1', role: 'admin' }), /Invalid signup role/);
  assert.equal(writes(), 0);
});
test('duplicate assignments are idempotent but database failures propagate', async () => {
  const { service } = setup();
  service.rbacRepository.assignSignupRole = async () => { throw new AppError('Exists', 409); };
  assert.equal(await service.assignSignupRole({ id: 'user-1', role: 'buyer' }), null);
  service.rbacRepository.assignSignupRole = async () => { throw Error('DB unavailable'); };
  await assert.rejects(service.assignSignupRole({ id: 'user-1', role: 'buyer' }), /DB unavailable/);
});

test('focused repository query binds role input and preserves module metadata for scope checks', async () => {
  const repositorySource = readFileSync(require.resolve('../src/modules/rbac/repositories/rbac.repository'), 'utf8');
  const repositoryBody = repositorySource.slice(repositorySource.indexOf('  async getSignupRole('), repositorySource.indexOf('  async getRoleBySlug('));
  const Repository = vm.runInNewContext(`(class { ${repositoryBody} })`, {
    postgresPool: { query: async (sql, values) => {
      assert.equal(values[0], 'seller');
      assert.ok(sql.includes('WHERE r.slug = $1'));
      assert.ok(!sql.includes('SELECT *'));
      return { rows: [{ id: 'role-1', slug: 'seller', type: 'system', active: true,
        permissionSlug: 'sidebar-orders:view', moduleSlug: 'sidebar-orders', moduleMetadata: { requiredModule: 'orders', source: 'sidebar-seed' } }] };
    } },
  });
  const role = await new Repository().getSignupRole('seller');
  assert.equal(role.rolePermissions[0].permission.module.metadata.requiredModule, 'orders');
  assert.equal(role.rolePermissions[0].permission.slug, 'sidebar-orders:view');
});

test('signup role insert uses warm pool, bound parameters and skips existing assignments', async () => {
  const repositorySource = readFileSync(require.resolve('../src/modules/rbac/repositories/rbac.repository'), 'utf8');
  const body = repositorySource.slice(repositorySource.indexOf('  async assignSignupRole('), repositorySource.indexOf('  async getSignupRole('));
  let exists = false;
  const calls = [];
  const Repository = vm.runInNewContext(`(class { ${body} })`, {
    uuidv4: () => 'new-id',
    postgresPool: { query: async (sql, values) => {
      calls.push({ sql, values });
      if (sql.startsWith('SELECT')) return { rows: exists ? [{ id: 'existing' }] : [] };
      assert.equal(values[1], 'user-1');
      assert.equal(values[2], 'role-1');
      assert.equal(values[3], 'actor-1');
      return { rows: [{ id: 'new-id' }] };
    } },
  });
  const repository = new Repository();
  assert.equal((await repository.assignSignupRole('user-1', 'role-1', 'actor-1')).id, 'new-id');
  assert.equal(calls.length, 2);
  exists = true;
  assert.equal(await repository.assignSignupRole('user-1', 'role-1', 'actor-1'), null);
  assert.equal(calls.length, 3);
});
