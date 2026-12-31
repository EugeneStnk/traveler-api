// Sixteen databases on several servers. A database may be moved to another server
// while the application works (npm run shard:move), so every request goes through
// onShard(), which notices the move and repeats the request at the new address.
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from './config.js';
import { HttpError } from './errors.js';
import { exposeCounter, exposeGauge } from './metrics.js';
import { createPool } from './pool.js';
import { addressOf, newest, readMapFile, readRegistry } from './shard-map.js';

const MAX_ATTEMPTS = 10;
const settings = config.sharding;
const pools = new Map(); // address -> pool; an unused pool closes its connections itself
let map = {};
let refreshing = null;

export const shardStats = { mapReloads: 0, redirects: 0 };
if (settings) {
  exposeGauge(
    'shard_map_version',
    'Where every database is now; the version grows after a move',
    ['database', 'server'],
    () => Object.values(map).map(({ database, host, version }) => [{ database, server: host }, version]),
  );
  exposeCounter('shard_map_reloads_total', 'Readings of the shard map', () => shardStats.mapReloads);
  exposeCounter(
    'shard_redirects_total',
    'Requests repeated at a new address after a move',
    () => shardStats.redirects,
  );
}

/** Reads the map again; parallel requests share one reading. */
export function refreshMap() {
  refreshing ??= (async () => {
    const latest =
      settings.source === 'file'
        ? await readMapFile(settings.file)
        : await readRegistry(settings.registry, settings);
    map = newest([map, latest]); // a copy that is behind must not return an old address
    shardStats.mapReloads++;
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

export const shardEntry = (key) => map[key];

export function poolOf(entry) {
  const address = addressOf(entry);
  if (!pools.has(address)) {
    const { host, port, database } = entry;
    pools.set(
      address,
      createPool(
        {
          host,
          port,
          database,
          user: settings.user,
          password: settings.password,
          max: settings.poolSize,
          idleTimeoutMillis: settings.idleTimeout,
        },
        { database, server: host },
      ),
    );
  }
  return pools.get(address);
}

// All of these mean that nothing was changed in the database, so a repeat is safe.
const CONNECT_ERRORS = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ETIMEDOUT'];
const cannotConnect = (err) =>
  CONNECT_ERRORS.includes(err.code) ||
  err.code === '57P03' || // the server is starting or stopping
  /timeout exceeded when trying to connect|due to connection timeout/.test(err.message);
const isMoved = (err) =>
  err.code === '42501' || // the rights on the old database have been revoked
  err.code === '3D000'; // the old database has already been dropped

/** Runs fn(pool) on the database that holds the shard now. */
export async function onShard(key, fn) {
  for (let attempt = 1; ; attempt++) {
    const entry = map[key];
    try {
      return await fn(poolOf(entry));
    } catch (err) {
      const moved = isMoved(err);
      if (!moved && !cannotConnect(err)) throw err;

      await refreshMap().catch((e) => console.error('Shard map is not updated:', e.message));
      const changed = addressOf(map[key]) !== addressOf(entry);
      if (attempt === MAX_ATTEMPTS || (!moved && !changed)) {
        console.error(`Shard ${key} (${addressOf(map[key])}) is unavailable:`, err.message);
        throw new HttpError(503, { error: 'Database is temporarily unavailable' });
      }
      if (changed) shardStats.redirects++;
      else await sleep(Math.min(attempt * 50, 500)); // the new map has not arrived yet
    }
  }
}

export const closeShards = () => Promise.all([...pools.values()].map((pool) => pool.end()));
