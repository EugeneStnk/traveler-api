// shard:move    - moves a database to another server while the application works.
// shard:cleanup - drops the copy that has been left on the old server.
//
// The state is not stored separately: after a failure it is clear from the shard map,
// the prepared transaction and the publication. The new map version is the point of no
// return: before it everything is undone, after it the move is only completed.
import { setTimeout as sleep } from 'node:timers/promises';
import { SHARD_KEYS } from '../../src/shard-map.js';
import {
  CommandError,
  allServers,
  app,
  assertNoPrepared,
  connect,
  databaseExists,
  failpoint,
  findShard,
  ident,
  literal,
  readStores,
  replicator,
  sameServer,
  syncStores,
  waitFor,
  withClient,
  writeMapFile,
  writeRegistry,
} from './lib.js';
import { copySchema } from './schema.js';

const SYNC_TIMEOUT = Number(process.env.SHARD_SYNC_TIMEOUT_MS || 30 * 60_000);
const MAX_LAG = 1000; // the switch starts when the target is less than a second behind
const CATCH_UP_TIMEOUT = 10_000; // clients are waiting at that time
const LOCK_TIMEOUT = 500;
const LOCK_ATTEMPTS = 30;
const INCOMING = 'shard-move: incomplete copy'; // the comment on an unfinished database

const linkName = (database) => `move_${database}`; // publication, subscription and slot
const gidOf = (database) => `shard_move:${database}`;
const log = (text) => console.log(`${new Date().toISOString().slice(11, 23)} ${text}`);

let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => (interrupted = true));
const checkInterrupted = () => {
  if (interrupted) throw new CommandError('Interrupted');
};

const TABLES = `SELECT format('%I.%I', n.nspname, c.relname) AS name
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'r' AND c.relpersistence = 'p'
    AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
  -- referenced tables first: the application locks a plan before its locations
  ORDER BY (SELECT count(*) FROM pg_constraint WHERE conrelid = c.oid AND contype = 'f'), 1`;
const listTables = async (db) => (await db.query(TABLES)).rows.map((row) => row.name);

export async function move(database, target, stillLocked, { abort = false } = {}) {
  const { key, source, servers } = await recover(database, target);
  if (abort) {
    log(`${database} is on ${source.host}, nothing is left of an interrupted move`);
    return;
  }
  if (sameServer(source, target)) {
    log(`${database} is on ${target.host}`);
    return;
  }
  await assertNoPrepared(servers);
  if (await databaseExists(target, database)) {
    throw new CommandError(
      `${target.host} already has a database ${database}. If it is a copy left by ` +
        `an earlier move, drop it: npm run shard:cleanup -- ${database}`,
    );
  }
  await checkSource(source, database);

  const started = performance.now();
  const entry = { ...target, database, version: source.version + 1 };
  let locked;
  let pause;
  try {
    const rights = await copyDatabase(source, target, database);
    locked = await lockTables(source, database);
    await finishReplication(locked.db, source, target, database);
    await withClient(target, database, (db) => db.query(rights));
    await checkRights(target, database);
    checkInterrupted();

    // The lock and REVOKE become permanent before the map is changed. If the process is
    // killed right after that, nobody can write to the old database by the old map.
    await revokeRights(locked.db);
    await stillLocked();
    failpoint('move-before-prepare');
    await locked.db.query(`PREPARE TRANSACTION ${literal(gidOf(database))}`);
    failpoint('move-prepared');
    await publishMap(key, entry);
    failpoint('move-map-changed');
    await locked.db.query(`COMMIT PREPARED ${literal(gidOf(database))}`);
    pause = performance.now() - locked.at;
  } catch (err) {
    await locked?.db.end().catch(() => {}); // also ends the transaction, clients continue
    await undoOrExplain(key, entry, source, target, err);
    throw err;
  }
  await locked.db.end();
  failpoint('move-committed');
  await removeTraces(source, target, database);
  log(
    `${database}: ${source.host} -> ${target.host}, map version ${entry.version}, ` +
      `clients were stopped for ${Math.round(pause)} ms, total ${Math.round(performance.now() - started)} ms`,
  );
  log(`The old copy is kept. To drop it: npm run shard:cleanup -- ${database}`);
}

// ---- Steps ----

async function checkSource(source, database) {
  await withClient(source, database, async (db) => {
    // Without a key the publisher rejects UPDATE and DELETE, i.e. the requests of clients
    const { rows } = await db.query(
      `SELECT c.oid::regclass::text AS name FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind = 'r' AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
         AND c.relreplident <> 'f'
         AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid
           AND (i.indisprimary AND c.relreplident = 'd' OR i.indisreplident))`,
    );
    if (rows.length > 0) {
      throw new CommandError(`No primary key: ${rows.map((row) => row.name).join(', ')}`);
    }
  });
}

/** Steps 1 and 2: the new database, its structure and logical replication. */
async function copyDatabase(source, target, database) {
  const link = ident(linkName(database));
  await withClient(target, 'postgres', async (db) => {
    await db.query(`CREATE DATABASE ${ident(database)} TEMPLATE template0`);
    await db.query(`COMMENT ON DATABASE ${ident(database)} IS ${literal(INCOMING)}`);
  });
  failpoint('move-created');
  const rights = await copySchema(source, target, database);
  log(`the structure is copied to ${target.host}`);
  checkInterrupted();

  await withClient(source, database, (db) =>
    db.query(`CREATE PUBLICATION ${link} FOR ALL TABLES`),
  );
  const parameters = {
    host: source.host,
    port: source.port,
    dbname: database,
    user: replicator.user,
    password: replicator.password,
  };
  const connection = Object.entries(parameters)
    .map(([name, value]) => `${name}='${String(value).replace(/[\\']/g, '\\$&')}'`)
    .join(' ');
  await withClient(target, database, async (db) => {
    // synchronous_commit must stay off: with a disk write after every transaction the
    // subscriber is slower than parallel clients and never catches up
    await db.query(
      `CREATE SUBSCRIPTION ${link} CONNECTION ${literal(connection)} PUBLICATION ${link}
       WITH (disable_on_error = true)`,
    );
    failpoint('move-subscribed');
    await waitFor('the copy of the tables', SYNC_TIMEOUT, async () => {
      checkInterrupted();
      const { rows } = await db.query(
        `SELECT s.subenabled AS enabled, count(r.*)::int AS total,
                count(r.*) FILTER (WHERE r.srsubstate = 'r')::int AS ready
         FROM pg_subscription s LEFT JOIN pg_subscription_rel r ON r.srsubid = s.oid
         WHERE s.subname = $1 GROUP BY s.subenabled`,
        [linkName(database)],
      );
      const { enabled, total, ready } = rows[0];
      if (!enabled) throw new CommandError(`Replication has failed, see the log of ${target.host}`);
      return total === ready;
    });
  });
  // Clients will wait about as long as the target needs to catch up, so measure it first
  await withClient(source, database, async (db) => {
    let lag;
    do {
      checkInterrupted();
      const { rows } = await db.query('SELECT pg_current_wal_lsn() AS lsn');
      const at = performance.now();
      await waitFor('the target to catch up', SYNC_TIMEOUT, () => {
        checkInterrupted();
        return hasReceived(db, database, rows[0].lsn);
      });
      lag = performance.now() - at;
    } while (lag > MAX_LAG);
  });
  log('all tables are synchronized');
  return rights;
}

/** Whether the target has saved everything up to the LSN of the source. */
async function hasReceived(sourceDb, database, lsn) {
  const { rows } = await sourceDb.query(
    'SELECT confirmed_flush_lsn >= $2 AS done FROM pg_replication_slots WHERE slot_name = $1',
    [linkName(database), lsn],
  );
  if (rows.length === 0) throw new CommandError('The replication slot has disappeared');
  return rows[0].done;
}

/** Step 3: requests of clients wait from here until the end of the transaction. */
async function lockTables(source, database) {
  const db = await connect(source, database);
  try {
    const tables = await listTables(db);
    for (let attempt = 1; ; attempt++) {
      checkInterrupted();
      const at = performance.now(); // new requests queue up behind a waiting lock
      try {
        await db.query('BEGIN');
        await db.query(`SET LOCAL lock_timeout = ${LOCK_TIMEOUT}`);
        await db.query(`LOCK TABLE ${tables.join(', ')} IN ACCESS EXCLUSIVE MODE`);
        log(`the tables are locked, attempt ${attempt}`);
        return { db, at, tables };
      } catch (err) {
        await db.query('ROLLBACK');
        const busy = err.code === '55P03' || err.code === '40P01'; // lock timeout, deadlock
        if (!busy || attempt === LOCK_ATTEMPTS) throw err;
        await sleep(200 + Math.random() * 800); // let the waiting clients work
      }
    }
  } catch (err) {
    await db.end().catch(() => {});
    throw err;
  }
}

/** Step 4: the target has everything up to the LSN taken under the lock. */
async function finishReplication(lockedDb, source, target, database) {
  // The message is written and flushed at once, so the walsender does not wait for it
  const { rows } = await lockedDb.query(
    "SELECT pg_logical_emit_message(false, 'shard_move', '', true) AS lsn",
  );
  const { lsn } = rows[0];
  await withClient(target, database, async (db) => {
    const received = async () => {
      // The target confirms changes when its journal is on the disk, so push it there
      await db.query("SELECT pg_logical_emit_message(false, 'shard_move', '', true)");
      return hasReceived(lockedDb, database, lsn);
    };
    await waitFor('the last changes', CATCH_UP_TIMEOUT, received, 10);
    const [before, after] = await Promise.all([contents(lockedDb), contents(db)]);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      throw new CommandError(
        `The copy differs: ${JSON.stringify(before)} and ${JSON.stringify(after)}`,
      );
    }
    log(`the copy is identical: ${before.map((t) => `${t.name} ${t.rows}`).join(', ')}`);
    await copySequences(lockedDb, db);
    await db.query(`DROP SUBSCRIPTION ${ident(linkName(database))}`); // drops the slot as well
  });
}

/** The number of rows and a checksum that does not depend on their order. */
async function contents(db) {
  const result = [];
  await db.query("SET TimeZone = 'UTC'");
  for (const name of await listTables(db)) {
    const { rows } = await db.query(
      `SELECT count(*)::text AS rows, coalesce(sum(hashtextextended(t::text, 0)), 0)::text AS sum
       FROM ${name} t`,
    );
    result.push({ name, ...rows[0] });
  }
  return result;
}

/** Logical replication does not transfer the state of sequences. */
async function copySequences(source, target) {
  const { rows } = await source.query(
    `SELECT format('%I.%I', schemaname, sequencename) AS name, last_value::text AS value
     FROM pg_sequences WHERE last_value IS NOT NULL`,
  );
  for (const { name, value } of rows) await target.query('SELECT setval($1, $2)', [name, value]);
}

const CAN_READ = `SELECT coalesce(bool_or(has_table_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, DELETE')), false) AS any,
    coalesce(bool_and(has_table_privilege($1, c.oid, 'SELECT')), false) AS every
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'r' AND n.nspname = 'public'`;

async function checkRights(server, database) {
  await withClient(server, database, async (db) => {
    const { rows } = await db.query(CAN_READ, [app.user]);
    if (!rows[0].every) throw new CommandError(`${app.user} has no rights on ${server.host}`);
  });
}

/** Step 6: after the commit the application gets the error 42501 and reads the new map. */
async function revokeRights(db) {
  const { rows } = await db.query(
    `SELECT quote_ident(nspname) AS name FROM pg_namespace
     WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'`,
  );
  const schemas = rows.map((row) => row.name).join(', ');
  await db.query(`REVOKE ALL ON ALL TABLES IN SCHEMA ${schemas} FROM ${ident(app.user)}`);
}

/** Step 5: the application reads either the registry or the file, so both are changed. */
async function publishMap(key, entry) {
  await writeRegistry(key, entry);
  failpoint('move-registry-changed');
  const { map } = await readStores();
  await writeMapFile(map);
}

// ---- Failures ----

async function undoOrExplain(key, entry, source, target, err) {
  let changed;
  try {
    const { map } = await readStores();
    changed = map[key].version >= entry.version;
  } catch {
    changed = true; // unknown: undoing could lose data, a repeated command will find out
  }
  const repeat = `npm run shard:move -- ${entry.database} ${target.host}`;
  if (changed) {
    err.message += `\nThe map has been changed. Repeat the command to complete the move: ${repeat}`;
    return;
  }
  try {
    await undo(source, target, entry.database);
    log('the move is undone, the application works with the old database');
  } catch (undoErr) {
    err.message += `\nUndo has failed: ${undoErr.message}\nWhen the servers work again: ${repeat} --abort`;
  }
}

/** Finishes or undoes the move that was interrupted earlier. */
async function recover(database, target) {
  const { map } = await readStores();
  const { key, entry: current } = findShard(map, database);
  const servers = allServers(map, target ?? current);
  await syncStores();

  for (const server of servers) {
    if (sameServer(server, current) || !(await databaseExists(server, database))) continue;
    if (await isIncoming(server, database)) {
      log(`undoing the interrupted copy to ${server.host}`);
      await undo(current, server, database);
    } else if (await hasTraces(server, database)) {
      log(`completing the interrupted move from ${server.host} to ${current.host}`);
      await finishPrepared(server, database, 'COMMIT');
      await withClient(server, database, revokeRights);
      await removeTraces(server, current, database);
    }
  }
  // The process was killed before the map was changed and before the copy was marked
  if (await hasTraces(current, database)) await undo(current, null, database);
  return { key, source: current, servers };
}

/** Returns everything to the state before the move; may be repeated. */
async function undo(source, target, database) {
  await finishPrepared(source, database, 'ROLLBACK');
  if (target && (await databaseExists(target, database)) && (await isIncoming(target, database))) {
    await dropSubscription(target, database);
    await dropDatabase(target, database);
  }
  await dropPublication(source, database);
}

async function removeTraces(source, target, database) {
  await dropPublication(source, database);
  await withClient(target, 'postgres', (db) =>
    db.query(`COMMENT ON DATABASE ${ident(database)} IS NULL`),
  );
}

async function finishPrepared(server, database, action) {
  await withClient(server, database, async (db) => {
    const gid = gidOf(database);
    const { rowCount } = await db.query('SELECT 1 FROM pg_prepared_xacts WHERE gid = $1', [gid]);
    if (rowCount > 0) await db.query(`${action} PREPARED ${literal(gid)}`);
  });
}

async function isIncoming(server, database) {
  return withClient(server, 'postgres', async (db) => {
    const { rows } = await db.query(
      `SELECT shobj_description(oid, 'pg_database') = $2 AS incoming
       FROM pg_database WHERE datname = $1`,
      [database, INCOMING],
    );
    return rows[0]?.incoming === true;
  });
}

async function hasTraces(server, database) {
  return withClient(server, database, async (db) => {
    const { rows } = await db.query(
      `SELECT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = $1)
           OR EXISTS (SELECT 1 FROM pg_prepared_xacts WHERE gid = $2)
           OR EXISTS (SELECT 1 FROM pg_replication_slots WHERE database = $3) AS found`,
      [linkName(database), gidOf(database), database],
    );
    return rows[0].found;
  });
}

async function dropSubscription(server, database) {
  await withClient(server, database, async (db) => {
    const link = ident(linkName(database));
    const { rowCount } = await db.query('SELECT 1 FROM pg_subscription WHERE subname = $1', [
      linkName(database),
    ]);
    if (rowCount === 0) return;
    // Detached from the slot, so it works even if the old server does not answer
    await db.query(`ALTER SUBSCRIPTION ${link} DISABLE`);
    await db.query(`ALTER SUBSCRIPTION ${link} SET (slot_name = NONE)`);
    await db.query(`DROP SUBSCRIPTION ${link}`);
  });
}

/** The publication and all slots of this database: only shard:move creates them. */
async function dropPublication(server, database) {
  await withClient(server, database, async (db) => {
    await waitFor('the replication slots are free', 15_000, async () => {
      const { rows } = await db.query(
        'SELECT slot_name, active_pid FROM pg_replication_slots WHERE database = $1',
        [database],
      );
      for (const { slot_name: slot, active_pid: pid } of rows) {
        if (pid) await db.query('SELECT pg_terminate_backend($1)', [pid]);
        else await db.query('SELECT pg_drop_replication_slot($1)', [slot]).catch(() => {});
      }
      return rows.length === 0;
    });
    await db.query(`DROP PUBLICATION IF EXISTS ${ident(linkName(database))}`);
  });
}

const dropDatabase = (server, database) =>
  withClient(server, 'postgres', (db) =>
    db.query(`DROP DATABASE IF EXISTS ${ident(database)} WITH (FORCE)`),
  );

// ---- shard:cleanup ----

/** Drops the copies of the database on all servers except the one in the map. */
export async function cleanup(database) {
  const { map, file, registry } = await readStores();
  const { key, entry: current } = findShard(map, database);
  if (file[key].version !== current.version || registry[key]?.version !== current.version) {
    throw new CommandError('mapping.json and the registry differ, run: npm run shard:map -- sync');
  }
  await checkRights(current, database); // the working database must be in order

  let dropped = 0;
  for (const server of allServers(map)) {
    if (sameServer(server, current) || !(await databaseExists(server, database))) continue;
    if ((await isIncoming(server, database)) || (await hasTraces(server, database))) {
      throw new CommandError(`The move of ${database} is not finished, repeat shard:move first`);
    }
    await withClient(server, database, async (db) => {
      const { rows } = await db.query(CAN_READ, [app.user]);
      if (rows[0].any) {
        throw new CommandError(`${app.user} still has rights on ${server.host}/${database}`);
      }
    });
    await dropDatabase(server, database);
    log(`${server.host}/${database} is dropped, the data is on ${current.host}`);
    dropped++;
  }
  if (dropped === 0) log(`there are no old copies of ${database}`);
}

export async function showMap() {
  const { map, file, registry } = await readStores();
  console.table(
    Object.fromEntries(
      SHARD_KEYS.map((key) => {
        const { host, port, database, version } = map[key];
        const stores = [file[key], registry[key]];
        const same = stores.every((entry) => entry?.version === version);
        return [key, { database, server: `${host}:${port}`, version, stores: same ? 'same' : 'DIFFER' }];
      }),
    ),
  );
}
