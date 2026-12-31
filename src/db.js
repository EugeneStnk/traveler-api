import { setTimeout as sleep } from 'node:timers/promises';
import { config } from './config.js';
import { exposeCounter, measureDb, metricsEnabled } from './metrics.js';
import { createPool } from './pool.js';
import { SHARD_KEYS, shardKey } from './shard-map.js';
import { closeShards, onShard, refreshMap } from './shards.js';
import { StorageMismatch } from './storage/marker.js';

const MAX_ATTEMPTS = 100;
export const dbStats = { isolation: config.isolation, retries: 0 };
exposeCounter('db_retries_total', 'Transactions repeated because of a conflict', () => dbStats.retries);

/**
 * Above READ COMMITTED, PostgreSQL may reject a transaction because of a parallel
 * one and expects the application to run it again:
 *   40001 serialization failure, 40P01 deadlock;
 *   23505 on unique_plan_order: MAX(visit_order) was read from an old snapshot.
 */
function isRetryable(err) {
  return (
    err.code === '40001' ||
    err.code === '40P01' ||
    (err.code === '23505' && err.constraint === 'unique_plan_order')
  );
}

async function withRetry(fn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isRetryable(err) || attempt === MAX_ATTEMPTS) throw err;
      dbStats.retries++;
      await sleep(Math.random() * Math.min(attempt * 5, 100)); // spread the rivals in time
    }
  }
}

async function runTransaction(pool, fn) {
  const client = await pool.connect();
  let broken;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((rollbackErr) => {
      broken = rollbackErr;
    });
    throw err;
  } finally {
    client.release(broken);
  }
}

/** `usePool(fn)` calls fn(pool) with the pool of the needed database, `name` is for metrics. */
const database = (name, usePool) => ({
  /** A single statement outside of an explicit transaction. */
  query: (text, values) =>
    withRetry(() => measureDb(name, 'query', () => usePool((pool) => pool.query(text, values)))),
  /**
   * Runs fn(client) inside a transaction: COMMIT on success, ROLLBACK on error.
   * fn may be called several times, so it must not have side effects outside the DB.
   */
  withTransaction: (fn) =>
    withRetry(() =>
      measureDb(name, 'transaction', () => usePool((pool) => runTransaction(pool, fn))),
    ),
});

// The metrics show the address without the user and the password
function singleName() {
  if (!metricsEnabled || !URL.canParse(config.databaseUrl)) return { server: '', database: '' };
  const { hostname, pathname } = new URL(config.databaseUrl);
  return { server: hostname, database: decodeURIComponent(pathname.slice(1)) };
}

/** The only pool when sharding is off. */
export const pool = config.sharding
  ? null
  : createPool({ connectionString: config.databaseUrl, max: config.poolSize }, singleName());

const databases = pool
  ? { all: database(singleName().database, (fn) => fn(pool)) }
  : Object.fromEntries(
      SHARD_KEYS.map((key) => [key, database(`db_${key}`, (fn) => onShard(key, fn))]),
    );

/** The database that holds the plan or the location with this id. */
export const dbFor = (id) => databases.all ?? databases[shardKey(id)];

/** Every database: one, or sixteen if sharding is on. */
export const allDbs = Object.values(databases);

export async function openDb() {
  if (!pool) await refreshMap();
  // Every new connection checks the storage. A database that does not answer now is checked
  // when it does, so its absence must not delay the start
  const checks = allDbs.map((db) =>
    db.query('SELECT 1').catch((err) => {
      if (err instanceof StorageMismatch) throw err;
    }),
  );
  await Promise.race([Promise.all(checks), sleep(5000, undefined, { ref: false })]);
}
export const closeDb = () => (pool ? pool.end() : closeShards());
