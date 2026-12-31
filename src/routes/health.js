import { dbStats, pool } from '../db.js';
import { cacheStats } from '../plan-cache.js';
import { SHARD_KEYS } from '../shard-map.js';
import { onShard, shardEntry, shardStats } from '../shards.js';
import { storage } from '../storage/index.js';

const TIMEOUT_MS = 2000; // a stopped server must not delay the answer about the others

export async function health(req, res) {
  const { status, ...database } = pool ? await check(() => pool.query('SELECT 1')) : await checkShards();
  res.status(status === 'unhealthy' ? 503 : 200).json({
    status,
    timestamp: new Date().toISOString(),
    uptime: Math.round(process.uptime() * 1000),
    database: { status, ...database, ...dbStats, ...(!pool && shardStats) },
    cache: cacheStats,
  });
}

async function check(probe) {
  const started = performance.now();
  let status = 'healthy';
  try {
    await probe();
  } catch {
    status = 'unhealthy';
  }
  return { status, responseTime: Math.round(performance.now() - started) };
}

// Needs the rights on the table, so it also notices that the database has been moved
const probeShard = (target) => target.query(`SELECT 1 FROM ${storage.TABLE} LIMIT 0`);

/** degraded: some databases do not answer, the plans of the others are available. */
async function checkShards() {
  const started = performance.now();
  const shards = Object.fromEntries(
    await Promise.all(
      SHARD_KEYS.map(async (key) => {
        const result = await Promise.race([check(() => onShard(key, probeShard)), timeout()]);
        const { host, database, version } = shardEntry(key);
        return [database, { ...result, server: host, version }];
      }),
    ),
  );
  const healthy = Object.values(shards).filter((s) => s.status === 'healthy').length;
  const status =
    healthy === SHARD_KEYS.length ? 'healthy' : healthy > 0 ? 'degraded' : 'unhealthy';
  return { status, responseTime: Math.round(performance.now() - started), shards };
}

const timeout = () =>
  new Promise((resolve) => {
    setTimeout(resolve, TIMEOUT_MS, { status: 'unhealthy', responseTime: TIMEOUT_MS }).unref();
  });
