import { app } from './app.js';
import { config } from './config.js';
import { closeDb, openDb } from './db.js';
import { startMetricsServer } from './metrics.js';
import { StorageMismatch } from './storage/marker.js';

try {
  await openDb();
} catch (err) {
  console.error(err instanceof StorageMismatch ? err.explanation : err);
  process.exit(1);
}
const server = app.listen(config.port, (err) => {
  if (err) throw err;
  console.log(`Traveler API: http://127.0.0.1:${config.port}`);
});
const metricsServer = startMetricsServer();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    metricsServer?.close();
    server.close(() => closeDb());
  });
}
