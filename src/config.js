const ISOLATION_LEVELS = ['read committed', 'repeatable read', 'serializable'];
const isolation = (process.env.DB_ISOLATION ?? 'read committed').trim().toLowerCase();
if (!ISOLATION_LEVELS.includes(isolation)) {
  throw new Error(`DB_ISOLATION must be one of: ${ISOLATION_LEVELS.join(', ')}`);
}

export const config = {
  isolation,
  databaseUrl:
    process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/traveler',
  port: Number(process.env.PORT ?? 4567),
  poolSize: Number(process.env.DB_POOL_SIZE ?? 20),
  cacheSize: Number(process.env.CACHE_SIZE ?? 1000), // plans, 0 turns the cache off
};
