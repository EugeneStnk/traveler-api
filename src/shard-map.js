// The shard map: the last character of an id -> { host, port, database, version }.
// It is stored in mapping.json or in the "registry" database, copied to every server.
import { readFile } from 'node:fs/promises';
import pg from 'pg';

export const SHARD_KEYS = [...'0123456789abcdef'];

export const shardKey = (id) => id.at(-1).toLowerCase();
export const addressOf = ({ host, port, database }) => `${host}:${port}/${database}`;

function checkMap(map, source) {
  for (const key of SHARD_KEYS) {
    const { host, port, database, version } = map[key] ?? {};
    if (!host || !database || !Number.isInteger(port) || !Number.isInteger(version)) {
      throw new Error(`Shard map from ${source}: no valid entry for "${key}"`);
    }
  }
  return map;
}

export async function readMapFile(file) {
  return checkMap(JSON.parse(await readFile(file, 'utf8')), file);
}

/** Reads one copy of the registry; the copy may be behind the others. */
export async function readRegistryCopy(server, { user, password }) {
  const client = new pg.Client({
    ...server,
    user,
    password,
    database: 'registry',
    connectionTimeoutMillis: 1500,
    query_timeout: 1500,
  });
  client.on('error', () => {}); // the failed query reports the same error
  try {
    await client.connect();
    const { rows } = await client.query(
      'SELECT shard, host, port, database, version::int FROM shard_map',
    );
    return Object.fromEntries(rows.map(({ shard, ...entry }) => [shard, entry]));
  } finally {
    client.end().catch(() => {});
  }
}

/** For every shard takes the entry with the greatest version. */
export function newest(maps) {
  const result = {};
  for (const map of maps) {
    for (const [key, entry] of Object.entries(map)) {
      if (!result[key] || entry.version > result[key].version) result[key] = entry;
    }
  }
  return result;
}

/** Reads all copies that answer. Fails only if together they do not cover the map. */
export async function readRegistry(servers, credentials) {
  const copies = await Promise.allSettled(
    servers.map((server) => readRegistryCopy(server, credentials)),
  );
  const available = copies.filter((c) => c.status === 'fulfilled').map((c) => c.value);
  if (available.length === 0) {
    throw new Error(`No copy of the registry is available: ${copies[0]?.reason?.message}`);
  }
  return checkMap(newest(available), 'the registry');
}
