import pg from 'pg';
import { config } from './config.js';

// DECIMAL -> JS number (precision here is at most 10-11 digits, so it is safe).
pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);
// DATE -> plain 'YYYY-MM-DD' string, without time zone shifts.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export function createPool(settings) {
  const pool = new pg.Pool({
    connectionTimeoutMillis: 5000,
    // A space inside a value of the PostgreSQL "options" parameter must be escaped
    options: `-c default_transaction_isolation=${config.isolation.replace(' ', '\\ ')}`,
    ...settings,
  });
  // Without a handler, a dropped idle connection would crash the process.
  pool.on('error', (err) => console.error('PostgreSQL pool error:', err.message));
  return pool;
}
