import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { config } from './config.js';

// DECIMAL -> JS number (precision here is at most 10-11 digits, so it is safe).
pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);
// DATE -> plain 'YYYY-MM-DD' string, without time zone shifts.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.poolSize,
  connectionTimeoutMillis: 5000,
  // A space inside a value of the PostgreSQL "options" parameter must be escaped
  options: `-c default_transaction_isolation=${config.isolation.replace(' ', '\\ ')}`,
});

// Without a handler, a dropped idle connection would crash the process.
pool.on('error', (err) => console.error('PostgreSQL pool error:', err.message));

const MAX_ATTEMPTS = 100;
export const dbStats = { isolation: config.isolation, retries: 0 };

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

/** A single statement outside of an explicit transaction. */
export const query = (text, values) => withRetry(() => pool.query(text, values));

/**
 * Runs fn(client) inside a transaction: COMMIT on success, ROLLBACK on error.
 * fn may be called several times, so it must not have side effects outside the DB.
 */
export const withTransaction = (fn) => withRetry(() => runTransaction(fn));

async function runTransaction(fn) {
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

/**
 * Builds the "a = $1, b = $2" part of an UPDATE from the fields that were sent.
 * Column names come only from the `columns` whitelist, values go as parameters.
 */
export function buildSet(columns, data, params) {
  return columns
    .filter((column) => data[column] !== undefined)
    .map((column) => {
      params.push(data[column]);
      return `${column} = $${params.length}`;
    });
}
