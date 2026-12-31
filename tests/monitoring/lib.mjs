// Спільні функції перевірок моніторингу. Адреси і паролі передає run.mjs або docker-bench.mjs.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const { env } = process;
export const root = fileURLToPath(new URL('../../', import.meta.url));
export const API = `http://127.0.0.1:${env.APP_PORT || 4567}`;
export const PROMETHEUS = `http://127.0.0.1:${env.PROMETHEUS_PORT || 9090}`;
export const GRAFANA = `http://127.0.0.1:${env.GRAFANA_PORT || 3000}`;
export const DASHBOARDS = ['overview', 'databases'].map((name) =>
  JSON.parse(readFileSync(`${root}monitoring/grafana/dashboards/${name}.json`, 'utf8')),
);
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const grafanaAuth = () =>
  `Basic ${Buffer.from(`admin:${env.GRAFANA_ADMIN_PASSWORD}`).toString('base64')}`;

/** Проєкт і файли Compose задають COMPOSE_PROJECT_NAME і COMPOSE_FILE. */
export const compose = async (...args) =>
  (await run('docker', ['compose', '--progress', 'quiet', ...args], { cwd: root, maxBuffer: 1e8 })).stdout;

/** Відповідь /metrics: порт відкрито лише в мережі контейнерів. */
export const readMetrics = () =>
  compose('exec', '-T', 'web', 'wget', '-q', '-O', '-', 'http://127.0.0.1:9464/metrics');

/** Сума значень метрики, у рядках якої є всі вказані мітки. */
export function sumOf(metrics, name, labels = {}) {
  const wanted = Object.entries(labels).map(([key, value]) => `${key}="${value}"`);
  return metrics
    .split('\n')
    .filter((line) => line.startsWith(`${name}{`) || line.startsWith(`${name} `))
    .filter((line) => wanted.every((label) => line.includes(label)))
    .reduce((sum, line) => sum + Number(line.slice(line.lastIndexOf(' ') + 1)), 0);
}

export async function prometheus(path, parameters = {}) {
  const res = await fetch(`${PROMETHEUS}/api/v1/${path}?${new URLSearchParams(parameters)}`);
  const body = await res.json();
  if (body.status !== 'success') throw new Error(`${path}: ${body.error}`);
  return body.data;
}
export const query = async (expr) => (await prometheus('query', { query: expr })).result;

/** Чекає, поки fn() поверне щось істинне. */
export async function waitFor(what, fn, { timeout = 60_000, interval = 500 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Не дочекалися: ${what}`);
    await sleep(interval);
  }
}

export async function request(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
