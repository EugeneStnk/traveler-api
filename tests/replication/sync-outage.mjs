/**
 * Показує ціну синхронної реплікації: без жодної репліки запис чекає.
 * Запускати для стеку з docker-compose.sync.yml: node tests/replication/sync-outage.mjs
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const API = `${process.env.TEST_HOST ?? 'http://127.0.0.1:4567'}/api/travel-plans`;
const cwd = fileURLToPath(new URL('../../', import.meta.url));
const compose = (...args) =>
  execFileSync('docker', ['compose', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const replicas = compose('ps', '--services').trim().split(/\r?\n/).filter((name) => name.startsWith('replica'));

/** Чекає, поки репліка прийматиме підключення: start --wait є не в усіх версіях Compose. */
async function ready(name) {
  for (let i = 0; i < 60; i++) {
    try {
      return compose('exec', '-T', name, 'pg_isready', '-h', '127.0.0.1');
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error(`${name} не запустилася за 30 с`);
}

async function attempt(step, method) {
  const started = performance.now();
  const body = method === 'POST' ? JSON.stringify({ title: 'Синхронний запис' }) : undefined;
  const result = await fetch(API, {
    method,
    body,
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(5000),
  }).then(
    async (res) => (await res.text(), String(res.status)),
    (err) => (err.name === 'TimeoutError' ? 'немає відповіді за 5 с' : Promise.reject(err)),
  );
  return { крок: step, запит: method, результат: result, 'час, мс': Math.round(performance.now() - started) };
}

const rows = [await attempt('репліки працюють', 'POST')];
try {
  compose('stop', ...replicas);
  rows.push(await attempt('репліки зупинено', 'GET'), await attempt('репліки зупинено', 'POST'));
} finally {
  compose('start', ...replicas);
  await Promise.all(replicas.map(ready));
}
rows.push(await attempt('репліки знову працюють', 'POST'));
console.table(rows);
process.exitCode = rows.map((row) => row.результат[0]).join('') === '22н2' ? 0 : 1;
