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
});

// Without a handler, a dropped idle connection would crash the process.
pool.on('error', (err) => console.error('PostgreSQL pool error:', err.message));

/** Runs fn(client) inside a transaction: COMMIT on success, ROLLBACK on error. */
export async function withTransaction(fn) {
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
