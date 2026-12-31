const ISOLATION_LEVELS = ['read committed', 'repeatable read', 'serializable'];
const isolation = (process.env.DB_ISOLATION ?? 'read committed').trim().toLowerCase();
if (!ISOLATION_LEVELS.includes(isolation)) {
  throw new Error(`DB_ISOLATION must be one of: ${ISOLATION_LEVELS.join(', ')}`);
}

const storage = process.env.STORAGE || 'relational';
if (!['relational', 'jsonb'].includes(storage)) {
  throw new Error('STORAGE must be one of: relational, jsonb');
}

export const config = {
  isolation,
  storage, // must be the same as in the database, see npm run storage -- status
  databaseUrl:
    process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/traveler',
  port: Number(process.env.PORT ?? 4567),
  poolSize: Number(process.env.DB_POOL_SIZE ?? 20),
  cacheSize: Number(process.env.CACHE_SIZE ?? 1000), // plans, 0 turns the cache off
  metricsPort: Number(process.env.METRICS_PORT || 0) || null, // null: no metrics
  sharding: readSharding(process.env), // null: one database from DATABASE_URL
};

function readSharding(env) {
  const source = env.SHARD_MAP || 'off';
  if (source === 'off') return null;
  if (!['file', 'registry'].includes(source)) {
    throw new Error('SHARD_MAP must be one of: off, file, registry');
  }
  if (!env.APP_DB_PASSWORD) throw new Error('APP_DB_PASSWORD is required for sharding');
  return {
    source,
    file: env.SHARD_MAP_FILE || 'config/sharding/mapping.json',
    registry: parseServers(env.SHARD_REGISTRY),
    user: env.APP_DB_USER || 'app',
    password: env.APP_DB_PASSWORD,
    poolSize: Number(env.SHARD_POOL_SIZE || 5), // connections to each database
    idleTimeout: Number(env.SHARD_IDLE_TIMEOUT_MS || 10_000),
  };
}

/** "postgres_00:5432,postgres_01" -> [{ host, port }] */
export function parseServers(text = '') {
  return text
    .split(',')
    .filter((item) => item.trim())
    .map((item) => {
      const [host, port = '5432'] = item.trim().split(':');
      return { host, port: Number(port) };
    });
}
