// Creates the database from DATABASE_URL (if missing) and applies db/migrations/001_schema.sql.
// With --reset the existing database is dropped first (ALL DATA IS LOST).
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { config } from '../src/config.js';

const url = new URL(config.databaseUrl);
const dbName = decodeURIComponent(url.pathname.slice(1));
const adminUrl = new URL(url);
adminUrl.pathname = '/postgres';

async function withClient(connectionString, fn) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

await withClient(adminUrl.href, async (admin) => {
  const name = pg.escapeIdentifier(dbName);
  if (process.argv.includes('--reset')) {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  }
  const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [
    dbName,
  ]);
  if (rowCount === 0) await admin.query(`CREATE DATABASE ${name}`);
});

await withClient(url.href, async (db) => {
  const { rows } = await db.query(
    // The old copy may have been dropped after the migration to JSONB
    "SELECT coalesce(to_regclass('travel_plans'), to_regclass('storage_info')) AS existing",
  );
  if (rows[0].existing) {
    console.log(`Database "${dbName}" already has the tables, nothing to do.`);
    console.log('To recreate it from scratch: npm run db:init -- --reset');
    return;
  }
  await db.query(await readFile(new URL('../db/migrations/001_schema.sql', import.meta.url), 'utf8'));
  console.log(`Database "${dbName}" is ready.`);
});
