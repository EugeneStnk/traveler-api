import { LRUCache } from 'lru-cache';
import { config } from './config.js';
import { exposeCounter, exposeGauge } from './metrics.js';

// Node.js runs all requests in one process and one thread, so an in-process cache
// is shared by every user and needs no locks. With several application processes it
// would have to be replaced by Redis or Memcached.
const cache = config.cacheSize > 0 ? new LRUCache({ max: config.cacheSize }) : null;
const loading = new Map(); // id -> promise of the read that is in progress

export const cacheStats = { size: config.cacheSize, hits: 0, misses: 0 };
exposeCounter('plan_cache_hits_total', 'Plans found in the cache', () => cacheStats.hits);
exposeCounter('plan_cache_misses_total', 'Plans read from the database', () => cacheStats.misses);
exposeGauge('plan_cache_entries', 'Plans in the cache', [], () => [[{}, cache?.size ?? 0]]);
exposeGauge('plan_cache_max_entries', 'CACHE_SIZE', [], () => [[{}, config.cacheSize]]);

/**
 * Returns the cached value, or loads and remembers it. Parallel requests for the
 * same missing plan share one database query. `undefined` is not cached.
 */
export async function getCached(id, load) {
  if (!cache) return { value: await load(), hit: false };

  const cached = cache.get(id);
  if (cached !== undefined) {
    cacheStats.hits++;
    return { value: cached, hit: true };
  }

  cacheStats.misses++;
  let promise = loading.get(id);
  if (!promise) {
    promise = load();
    loading.set(id, promise);
  }
  try {
    const value = await promise;
    // If the plan was changed during the read, invalidate() has already removed
    // this promise, and the value may be outdated: do not store it.
    if (loading.get(id) === promise && value !== undefined) cache.set(id, value);
    return { value, hit: false };
  } finally {
    if (loading.get(id) === promise) loading.delete(id);
  }
}

/** Must be called after the change is committed and before the client is answered. */
export function invalidate(id) {
  cache?.delete(id);
  loading.delete(id);
}
