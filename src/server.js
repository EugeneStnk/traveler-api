import { app } from './app.js';
import { config } from './config.js';
import { closeDb, openDb } from './db.js';

await openDb();
const server = app.listen(config.port, (err) => {
  if (err) throw err;
  console.log(`Traveler API: http://127.0.0.1:${config.port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => server.close(() => closeDb()));
}
