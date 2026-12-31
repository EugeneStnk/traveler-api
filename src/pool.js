import pg from 'pg';
import { config } from './config.js';
import { exposeGauge } from './metrics.js';
import { verifyStorage } from './storage/marker.js';

// DECIMAL -> JS number (precision here is at most 10-11 digits, so it is safe).
pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);
// DATE -> plain 'YYYY-MM-DD' string, without time zone shifts.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

const pools = [];
exposeGauge(
  'db_pool_connections',
  'Connections of the pool: used, idle, and requests waiting for a connection',
  ['database', 'server', 'state'],
  () =>
    pools.flatMap(({ pool, database, server }) => [
      [{ database, server, state: 'used' }, pool.totalCount - pool.idleCount],
      [{ database, server, state: 'idle' }, pool.idleCount],
      [{ database, server, state: 'waiting' }, pool.waitingCount],
    ]),
);
exposeGauge('db_pool_size', 'The largest number of connections', ['database', 'server'], () =>
  pools.map(({ pool, database, server }) => [{ database, server }, pool.options.max]),
);

/** `name` is { database, server }, only for the metrics. */
export function createPool(settings, name) {
  const pool = new pg.Pool({
    connectionTimeoutMillis: 5000,
    application_name: 'traveler-api', // storage migrations close these connections
    verify: verifyStorage,
    // A space inside a value of the PostgreSQL "options" parameter must be escaped
    options: `-c default_transaction_isolation=${config.isolation.replace(' ', '\\ ')}`,
    ...settings,
  });
  // Without a handler, a dropped idle connection would crash the process.
  pool.on('error', (err) => console.error('PostgreSQL pool error:', err.message));
  pools.push({ pool, ...name });
  return pool;
}
