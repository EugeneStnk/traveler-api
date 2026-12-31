import { app } from './app.js';
import { config } from './config.js';
import { closeDb, openDb } from './db.js';
import { startMetricsServer } from './metrics.js';

await openDb();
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
