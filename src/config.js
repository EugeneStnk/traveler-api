export const config = {
  databaseUrl:
    process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/traveler',
  port: Number(process.env.PORT ?? 4567),
  poolSize: Number(process.env.DB_POOL_SIZE ?? 20),
};
