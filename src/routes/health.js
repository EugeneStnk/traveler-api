import { dbStats, pool } from '../db.js';
import { cacheStats } from '../plan-cache.js';

export async function health(req, res) {
  const started = performance.now();
  let status = 'healthy';
  try {
    await pool.query('SELECT 1');
  } catch {
    status = 'unhealthy';
  }
  res.status(status === 'healthy' ? 200 : 503).json({
    status,
    timestamp: new Date().toISOString(),
    uptime: Math.round(process.uptime() * 1000),
    database: { status, responseTime: Math.round(performance.now() - started), ...dbStats },
    cache: cacheStats,
  });
}
