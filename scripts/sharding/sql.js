// shard:sql - runs a file in all 16 databases, either everywhere or nowhere.
// shard:tx  - shows and finishes the transactions left by an interrupted shard:sql.
import { randomBytes } from 'node:crypto';
import { SHARD_KEYS, addressOf } from '../../src/shard-map.js';
import {
  CommandError,
  allServers,
  assertNoPrepared,
  connect,
  failpoint,
  listPrepared,
  literal,
  readStores,
  registryServers,
  withClient,
} from './lib.js';
import { findTransactionCommands } from './sql-lexer.js';

const gidOf = (runId, database) => `shard_sql:${runId}:${database}`;

/** Must be called inside exclusive(). */
export async function runSql(text, file, stillLocked) {
  const [forbidden] = findTransactionCommands(text);
  if (forbidden) {
    throw new CommandError(
      `${file}:${forbidden.line}: ${forbidden.command} is not allowed, ` +
        'the whole file is one transaction in every database',
    );
  }
  const { map } = await readStores();
  await assertNoPrepared(allServers(map));

  const runId = randomBytes(6).toString('hex');
  const shards = SHARD_KEYS.map((key) => ({ ...map[key], gid: gidOf(runId, map[key].database) }));

  try {
    await step(shards, async (shard) => {
      shard.db = await connect(shard, shard.database);
    });
    await step(shards, async (shard) => {
      await shard.db.query('BEGIN');
      // A waiting ALTER TABLE stops all queries to the table, so it must not wait long
      await shard.db.query("SET LOCAL lock_timeout = '5s'");
      const transaction = await currentTransaction(shard.db);
      await shard.db.query(text);
      if ((await currentTransaction(shard.db)) !== transaction) {
        throw new Error('the file has ended the transaction by itself');
      }
    });
    await step(shards, async (shard) => {
      if (shard.database === 'db_f') failpoint('sql-prepare');
      shard.preparing = true;
      await shard.db.query(`PREPARE TRANSACTION ${literal(shard.gid)}`);
      shard.prepared = true;
    });
    failpoint('sql-prepared');
    await stillLocked();
  } catch (err) {
    await rollback(shards);
    throw err;
  }

  // From here on the changes will be committed: now or by shard:tx after a failure
  await decide(runId, file).catch((err) => {
    throw new CommandError(`${err.message}\nFinish it with: npm run shard:tx -- resolve`);
  });
  const results = await Promise.allSettled(
    shards.map(async ({ db, gid }, i) => {
      if (i >= 8) await waitForFailpoint();
      await db.query(`COMMIT PREPARED ${literal(gid)}`);
    }),
  );
  await closeAll(shards);
  const failed = shards.filter((_, i) => results[i].status === 'rejected');
  if (failed.length > 0) {
    throw new CommandError(
      `The commit is not finished in ${failed.map((s) => s.database).join(', ')}. ` +
        'When the servers work again: npm run shard:tx -- resolve',
    );
  }
  await markFinished(runId);
  return shards.length;
}

const currentTransaction = async (db) =>
  (await db.query('SELECT pg_current_xact_id()::text AS id')).rows[0].id;

/** Runs fn for all databases, waits for all of them and reports every error. */
async function step(shards, fn) {
  const results = await Promise.allSettled(shards.map(fn));
  const errors = shards
    .map((shard, i) => [shard, results[i]])
    .filter(([, result]) => result.status === 'rejected')
    .map(([shard, { reason }]) => `  ${addressOf(shard)}: ${reason.message}`);
  if (errors.length > 0) {
    throw new CommandError(
      `Failed in ${errors.length} of ${shards.length} databases, nothing is changed:\n` +
        errors.join('\n'),
    );
  }
}

async function rollback(shards) {
  await Promise.allSettled(shards.filter((s) => !s.preparing).map(({ db }) => db?.query('ROLLBACK')));
  const results = await Promise.allSettled(
    shards
      .filter((s) => s.preparing)
      .map(async (shard) => {
        if (shard.prepared) return shard.db.query(`ROLLBACK PREPARED ${literal(shard.gid)}`);
        // PREPARE has failed; if the connection was lost, its result is unknown
        return withClient(shard, shard.database, async (db) => {
          const found = await db.query('SELECT 1 FROM pg_prepared_xacts WHERE gid = $1', [shard.gid]);
          if (found.rowCount > 0) await db.query(`ROLLBACK PREPARED ${literal(shard.gid)}`);
        });
      }),
  );
  await closeAll(shards);
  if (results.some((r) => r.status === 'rejected')) {
    console.error('Some transactions are still prepared: npm run shard:tx -- resolve');
  }
}

const closeAll = (shards) => Promise.allSettled(shards.map(({ db }) => db?.end()));

async function waitForFailpoint() {
  if (process.env.SHARD_FAILPOINT !== 'sql-half-committed') return;
  await new Promise((resolve) => setTimeout(resolve, 1500)); // the first 8 commits finish
  failpoint('sql-half-committed');
}

// ---- The decision is stored before the first COMMIT PREPARED ----

const onRegistry = (fn) => withClient(registryServers[0], 'registry', fn);
const decide = (runId, file) =>
  onRegistry((db) => db.query('INSERT INTO sql_runs (run_id, file) VALUES ($1, $2)', [runId, file]));
const markFinished = (runId) =>
  onRegistry((db) => db.query('UPDATE sql_runs SET finished_at = now() WHERE run_id = $1', [runId]));
const isDecided = async (runId) =>
  (await onRegistry((db) => db.query('SELECT 1 FROM sql_runs WHERE run_id = $1', [runId])))
    .rowCount > 0;

export async function showPrepared() {
  const { map } = await readStores();
  const list = await listPrepared(allServers(map));
  if (list.length === 0) {
    console.log('There are no prepared transactions');
    return;
  }
  const decisions = new Map();
  for (const { gid } of list) {
    const [kind, runId] = gid.split(':');
    if (kind === 'shard_sql' && !decisions.has(runId)) decisions.set(runId, await isDecided(runId));
  }
  console.table(
    list.map(({ gid, server, database, prepared }) => {
      const [kind, id] = gid.split(':');
      const move = `repeat shard:move for ${id}`;
      return {
        server: server.host,
        database,
        gid,
        prepared: prepared.toISOString(),
        'what to do': kind === 'shard_move' ? move : decisions.get(id) ? 'commit' : 'rollback',
      };
    }),
  );
}

/** Must be called inside exclusive(). */
export async function resolvePrepared() {
  const { map } = await readStores();
  const servers = allServers(map);
  const runs = new Map();
  for (const item of await listPrepared(servers)) {
    const [kind, runId] = item.gid.split(':');
    if (kind === 'shard_move') {
      console.log(`${item.gid} belongs to an unfinished move: repeat shard:move for ${runId}`);
      continue;
    }
    if (!runs.has(runId)) runs.set(runId, await isDecided(runId));
    const action = runs.get(runId) ? 'COMMIT' : 'ROLLBACK';
    await withClient(item.server, item.database, (db) =>
      db.query(`${action} PREPARED ${literal(item.gid)}`),
    );
    console.log(`${action} ${item.server.host}/${item.database}`);
  }
  for (const [runId, decided] of runs) if (decided) await markFinished(runId);
  if (runs.size === 0) console.log('There is nothing to finish');
}
