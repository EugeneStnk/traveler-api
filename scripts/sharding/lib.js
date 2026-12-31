import { randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { parseServers } from '../../src/config.js';
import { SHARD_KEYS, newest, readMapFile, readRegistryCopy } from '../../src/shard-map.js';

const { env } = process;
export const MAP_FILE = env.SHARD_MAP_FILE || 'config/sharding/mapping.json';
export const registryServers = parseServers(env.SHARD_REGISTRY);
export const admin = { user: env.DB_USER || 'traveler', password: env.DB_PASSWORD };
export const app = { user: env.APP_DB_USER || 'app', password: env.APP_DB_PASSWORD };
export const replicator = {
  user: env.REPLICATION_USER || 'repuser',
  password: env.REPLICATION_PASSWORD,
};

/** An expected problem: the message is enough, the stack is not shown. */
export class CommandError extends Error {}

export const { escapeIdentifier: ident, escapeLiteral: literal } = pg;
export const sameServer = (a, b) => a.host === b.host && a.port === b.port;

/** Stops the process, or throws an error, at the point named by the tests. */
export function failpoint(name) {
  if (env.SHARD_FAILPOINT === name) {
    console.error(`FAILPOINT ${name}`);
    process.kill(process.pid, 'SIGKILL');
  }
  if (env.SHARD_FAILPOINT === `error:${name}`) throw new Error(`failpoint ${name}`);
}

// ---- Connections ----

export async function connect(server, database) {
  const client = new pg.Client({
    host: server.host,
    port: server.port,
    ...admin,
    database,
    connectionTimeoutMillis: 5000,
    keepAlive: true,
    application_name: 'shard-tools',
  });
  client.on('error', () => {}); // the next query fails with the same reason
  try {
    await client.connect();
  } catch (err) {
    throw new CommandError(`${server.host}/${database}: ${err.message}`);
  }
  return client;
}

export async function withClient(server, database, fn) {
  const client = await connect(server, database);
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

export async function databaseExists(server, database) {
  return withClient(server, 'postgres', async (db) => {
    const { rowCount } = await db.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
    return rowCount > 0;
  });
}

const LOCK_KEY = 5_160_016; // any constant, the same for all commands

/**
 * Only one command that changes the shards may work at a time. The lock belongs to the
 * session on the first server, so it disappears together with a killed process.
 */
export async function exclusive(fn) {
  return withClient(registryServers[0], 'postgres', async (db) => {
    const { rows } = await db.query('SELECT pg_try_advisory_lock($1) AS locked', [LOCK_KEY]);
    if (!rows[0].locked) {
      throw new CommandError('Another shard command is running, try again when it has finished');
    }
    // Must be called before a decision that cannot be undone
    const stillLocked = async () => {
      await db.query('SELECT 1').catch(() => {
        throw new CommandError('The connection that holds the lock has been lost');
      });
    };
    return fn(stillLocked);
  });
}

export async function waitFor(what, timeoutMs, check, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new CommandError(`Timeout: ${what}`);
    await sleep(intervalMs);
  }
}

// ---- Shard map: mapping.json and the registry are always changed together ----

/** The newest entries and all stores they were read from; an unavailable store is an error. */
export async function readStores() {
  const file = await readMapFile(MAP_FILE);
  let registry = {};
  if (await databaseExists(registryServers[0], 'registry')) {
    registry = await readRegistryCopy(registryServers[0], admin);
  }
  return { file, registry, map: newest([registry, file]) };
}

export async function writeRegistry(key, entry) {
  await withClient(registryServers[0], 'registry', (db) =>
    db.query(
      `INSERT INTO shard_map AS m (shard, host, port, database, version)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (shard) DO UPDATE
       SET host = EXCLUDED.host, port = EXCLUDED.port, database = EXCLUDED.database,
           version = EXCLUDED.version, updated_at = now()
       WHERE m.version < EXCLUDED.version`,
      [key, entry.host, entry.port, entry.database, entry.version],
    ),
  );
}

/** Readers see either the old or the new file: rename() replaces it atomically. */
export async function writeMapFile(map) {
  const lines = SHARD_KEYS.map((key) => {
    const { host, port, database, version } = map[key];
    const entry = JSON.stringify({ host, port, database, version }, null, 1).replace(/\n ?/g, ' ');
    return `  "${key}": ${entry.replace('{ ', '{').replace(' }', '}')}`;
  });
  const temporary = path.join(path.dirname(MAP_FILE), `.mapping-${randomUUID()}.tmp`);
  try {
    const handle = await open(temporary, 'wx', 0o644);
    try {
      await handle.writeFile(`{\n${lines.join(',\n')}\n}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, MAP_FILE);
  } catch (err) {
    await rm(temporary, { force: true });
    throw err;
  }
}

/** Brings every store to the newest entries, e.g. after a failure between two writes. */
export async function syncStores() {
  const { file, registry, map } = await readStores();
  for (const key of SHARD_KEYS) {
    if (registry[key]?.version !== map[key].version) await writeRegistry(key, map[key]);
  }
  if (SHARD_KEYS.some((key) => file[key].version !== map[key].version)) await writeMapFile(map);
  return map;
}

export function findShard(map, database) {
  const key = SHARD_KEYS.find((k) => map[k].database === database);
  if (!key) throw new CommandError(`Unknown database "${database}", expected db_0 .. db_f`);
  return { key, entry: map[key] };
}

/** All servers we know about: of the registry and of the map. */
export function allServers(map, ...extra) {
  const servers = [];
  for (const { host, port } of [...registryServers, ...Object.values(map), ...extra]) {
    if (!servers.some((s) => sameServer(s, { host, port }))) servers.push({ host, port });
  }
  return servers;
}

// ---- Prepared transactions ----

/** Prepared transactions of these tools: shard_sql:... and shard_move:... */
export async function listPrepared(servers) {
  const lists = await Promise.all(
    servers.map((server) =>
      withClient(server, 'postgres', async (db) => {
        const { rows } = await db.query(
          `SELECT gid, database, prepared FROM pg_prepared_xacts
           WHERE gid LIKE 'shard\\_%' ORDER BY prepared`,
        );
        return rows.map((row) => ({ ...row, server }));
      }),
    ),
  );
  return lists.flat();
}

export async function assertNoPrepared(servers) {
  const stuck = await listPrepared(servers);
  if (stuck.length > 0) {
    throw new CommandError(
      `${stuck.length} prepared transactions are left after a failure. ` +
        'See: npm run shard:tx -- list',
    );
  }
}
