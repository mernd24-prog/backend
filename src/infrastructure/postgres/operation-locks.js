const { Pool } = require('pg');
const { env } = require('../../config/env');
const { logger } = require('../../shared/logger/logger');

// Lock holders must not consume business-query pool connections: callbacks
// acquire their own transactions and may need several database operations.
const poolOptions = {
  connectionString: env.postgresUrl,
  max: env.postgres.operationLockPoolMax,
  connectionTimeoutMillis: env.postgres.connectionTimeoutMillis,
  idleTimeoutMillis: env.postgres.idleTimeoutMillis,
  keepAlive: true,
};
const operationLockPool = new Pool(poolOptions);
// Payment confirmation acquires order-action locks inside its callback. Keep
// outer payment locks on their own pool to avoid starving those inner locks.
const paymentLockPool = new Pool({ ...poolOptions, max: env.postgres.paymentLockPoolMax });
for (const pool of [operationLockPool, paymentLockPool]) pool.on('error', error => logger.error({ code: error.code }, 'Operation lock pool connection error'));

async function withOperationLocks(pool, namespace, keys, callback) {
  const normalized = [...new Set((keys || []).filter(Boolean).map(String))].sort();
  if (!normalized.length) return callback();
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '30s'");
    for (const key of normalized) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${namespace}:${key}`]);
    }
    const value = await callback();
    await client.query('COMMIT');
    return value;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { broken = true; }
    throw error;
  } finally { client.release(broken); }
}
module.exports = { operationLockPool, paymentLockPool, withOperationLocks };
