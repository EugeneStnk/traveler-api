// Moves the data of one database (DATABASE_URL) between the tables and JSONB documents.
// For 16 databases: npm run shard:storage, see scripts/sharding/storage.js
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { config } from '../../src/config.js';
import { CHANGES, DISCONNECT_APP, StorageError, commandSql, describeState, nextStep, readState, schemaSql } from './sql.js';

const USAGE = `Commands (npm run storage -- ..., with Docker: npm run storage:docker -- ...):
  status          which storage is in use, the size of both copies
  to-jsonb        tables -> JSONB documents
  to-relational   JSONB documents -> tables, with all changes made in the meantime
  drop-old        drop the copy that is not in use`;

async function withClient(connectionString, fn) {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, application_name: 'storage-tools' });
  client.on('error', () => {}); // the next query fails with the same reason
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** Everything or nothing: any error rolls back the whole transaction. */
async function inTransaction(db, sql) {
  await db.query('BEGIN');
  try {
    // A waiting LOCK TABLE stops all queries to the table, so it must not wait long
    await db.query("SET LOCAL lock_timeout = '5s'");
    await db.query(sql);
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw new StorageError(`Nothing is changed: ${err.message}`);
  }
}

// ---- Logical replicas: they receive rows, but not the structure of the tables ----

/** Replicas that apply the changes themselves; physical ones repeat everything anyway. */
async function connectReplicas(main) {
  // The slot has the name of its replica and exists even while the replica is stopped
  const { rows: slots } = await main.query(
    `SELECT slot_name FROM pg_replication_slots
     WHERE slot_type = 'logical' AND database = current_database() AND slot_name = ANY($1)`,
    [(process.env.STORAGE_REPLICAS ?? '').split(',')],
  );
  const names = slots.map((slot) => slot.slot_name);
  const replicas = [];
  for (const name of names) {
    const url = new URL(config.databaseUrl);
    url.hostname = name;
    const db = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 5000 });
    db.on('error', () => {});
    try {
      await db.connect();
    } catch (err) {
      for (const replica of replicas) await replica.db.end().catch(() => {});
      throw new StorageError(
        `Nothing is changed: the replica ${name} does not answer (${err.message}). It must be running, ` +
          'because logical replication does not create tables',
      );
    }
    const { rows } = await db.query('SELECT subname FROM pg_stat_subscription LIMIT 1');
    if (rows.length === 0) await db.end();
    else replicas.push({ name, db, subscription: rows[0].subname });
  }
  return replicas;
}

const refresh = ({ db, subscription }) =>
  db.query(`ALTER SUBSCRIPTION ${pg.escapeIdentifier(subscription)} REFRESH PUBLICATION`);

async function waitForReplicas(main, replicas) {
  const { rows } = await main.query('SELECT pg_current_wal_lsn() AS lsn');
  const names = replicas.map(({ subscription }) => subscription);
  for (let i = 0; i < 300; i++) {
    const { rowCount } = await main.query(
      `SELECT 1 FROM pg_stat_replication WHERE application_name = ANY($1) AND replay_lsn >= $2`,
      [names, rows[0].lsn],
    );
    if (rowCount === replicas.length) return;
    await sleep(200);
  }
  throw new StorageError('The replicas have not received all changes, repeat the command later');
}

async function change(command, main) {
  const { rows } = await main.query('SELECT pg_try_advisory_lock(5160017) AS locked');
  if (!rows[0].locked) throw new StorageError('Another storage command is running');
  const sql = await commandSql(command, await readState(main));
  const replicas = await connectReplicas(main);
  try {
    if (command !== 'drop-old') {
      for (const { db } of replicas) await inTransaction(db, await schemaSql(await readState(db)));
    }
    const started = performance.now();
    await inTransaction(main, sql);
    console.log(`Done in ${Math.round(performance.now() - started)} ms`);
    if (command !== 'drop-old') await main.query(DISCONNECT_APP);
    for (const replica of replicas) await refresh(replica); // new tables are copied, dropped ones forgotten
    if (command === 'drop-old' && replicas.length > 0) {
      await waitForReplicas(main, replicas);
      for (const { db } of replicas) await inTransaction(db, sql);
    }
  } finally {
    for (const { db } of replicas) await db.end().catch(() => {});
  }
  console.log(nextStep(command));
}

try {
  const [command, ...rest] = process.argv.slice(2);
  if (rest.length > 0 || !['status', ...CHANGES].includes(command)) {
    console.error(USAGE);
    process.exitCode = 1;
  } else {
    await withClient(config.databaseUrl, async (main) => {
      if (command !== 'status') await change(command, main);
      console.table([describeState(await readState(main, { count: true }))]);
    });
  }
} catch (err) {
  console.error(err instanceof StorageError ? err.message : err);
  process.exitCode = 1;
}
