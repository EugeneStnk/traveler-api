// Спільні функції тестів зберігання. PostgreSQL запускає run.mjs, адресу передає PG_URL.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const urlOf = (database) => `${process.env.PG_URL}/${database}`;

export async function withDb(database, fn) {
  const client = new pg.Client({ connectionString: urlOf(database) });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}
export const sql = (database, text, values) =>
  withDb(database, async (db) => (await db.query(text, values)).rows);

/** Запускає скрипт проєкту: { code, output }. */
export function script(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (output += data));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}
export const migrate = (database, command) =>
  script(['scripts/storage/cli.js', command], { DATABASE_URL: urlOf(database) });
export async function migrateOk(database, command) {
  const { code, output } = await migrate(database, command);
  if (code !== 0) throw new Error(`${command}: ${output}`);
  return output;
}

/** Нова база з таблицями; для jsonb - ще й перенесена. */
export async function createDatabase(database, storage = 'relational') {
  const { code, output } = await script(['scripts/db-init.js', '--reset'], { DATABASE_URL: urlOf(database) });
  if (code !== 0) throw new Error(output);
  if (storage === 'jsonb') await migrateOk(database, 'to-jsonb');
}

let nextPort = Number(process.env.FIRST_PORT ?? 4600);
const running = new Set();

/** Запускає застосунок. Якщо він завершився, а не почав працювати, повертає { code, output }. */
export async function startApp(database, storage, env = {}) {
  const port = nextPort++;
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: urlOf(database), STORAGE: storage, PORT: port, CACHE_SIZE: 0, ...env },
  });
  const app = { host: `http://127.0.0.1:${port}`, output: '' };
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (app.output += data));
  const closed = new Promise((resolve) => child.on('close', resolve));
  app.stop = async () => {
    running.delete(app);
    child.kill();
    await closed;
  };
  running.add(app);
  closed.then((code) => (app.code = code));
  while (!app.output.includes('Traveler API:') && app.code === undefined) {
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  if (app.code !== undefined) running.delete(app);
  return app;
}
export const stopApps = () => Promise.all([...running].map((app) => app.stop()));

/** Відповідь разом із текстом: порядок полів теж має збігатися. */
export async function request(app, method, path, body) {
  const res = await fetch(`${app.host}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined || body === null ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, type: res.headers.get('content-type'), text, body: text ? JSON.parse(text) : null };
}

/** Усе, що видно через API: список і кожен план. */
export async function readAll(app) {
  const list = (await request(app, 'GET', '/travel-plans')).body;
  const plans = await Promise.all(list.map(({ id }) => request(app, 'GET', `/travel-plans/${id}`)));
  return { list, plans: plans.map(({ body }) => body) };
}
