/**
 * Зупиняє сервер бази і вимірює, коли спрацювало сповіщення та коли все відновилося.
 *   node tests/monitoring/outage.mjs <сервіс> [повтори] [префікс знімка]
 * Запускати через run.mjs: npm run test:monitoring -- --outage=3
 */
import { pathToFileURL } from 'node:url';
import { API, compose, prometheus, sleep, waitFor } from './lib.mjs';
import { capture } from './screenshots.mjs';

const stateOf = async (server) => {
  const { alerts } = await prometheus('alerts');
  return alerts.find((a) => a.labels.alertname === 'DatabaseDown' && a.labels.server === server)?.state ?? 'inactive';
};
/** База, яку перевіряє /health, працює; у режимі шардингу - усі 16. */
const isHealthy = async () => {
  const res = await fetch(`${API}/health`, { signal: AbortSignal.timeout(6000) }).catch(() => null);
  return res?.ok && (await res.json()).status === 'healthy';
};
const seconds = (from) => Number(((performance.now() - from) / 1000).toFixed(1));

/** Час у секундах: від зупинки до pending і firing, від запуску до відновлення. */
export async function outage(server, { whileFiring } = {}) {
  await waitFor('сповіщення неактивне', async () => (await stateOf(server)) === 'inactive');
  const options = { interval: 200, timeout: 120_000 };
  await compose('stop', server);
  const stopped = performance.now();
  try {
    await waitFor('pending', async () => (await stateOf(server)) !== 'inactive', options);
    const pending = seconds(stopped);
    await waitFor('firing', async () => (await stateOf(server)) === 'firing', options);
    const firing = seconds(stopped);
    await whileFiring?.();

    const starting = performance.now();
    await compose('start', server);
    const [healthy, resolved] = await Promise.all([
      waitFor('/health', isHealthy, options).then(() => seconds(starting)),
      waitFor('кінець сповіщення', async () => (await stateOf(server)) === 'inactive', options).then(() => seconds(starting)),
    ]);
    return { pending, firing, healthy, resolved };
  } finally {
    await compose('start', server);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [server, runs = '1', prefix] = process.argv.slice(2);
  if (!server) throw new Error('Вкажіть сервіс, наприклад db або postgres_01');
  await sleep(15_000); // Prometheus встигає кілька разів прочитати всі цілі
  for (let i = 0; i < Number(runs); i++) {
    if (i > 0) await sleep(10_000);
    // Знімок лише в останньому повторі, щоб браузер не заважав решті
    const whileFiring = prefix && i === Number(runs) - 1 ? () => capture(prefix, ['alerts']) : undefined;
    console.log(JSON.stringify({ server, ...(await outage(server, { whileFiring })) }));
  }
}
