// Спільні функції тестів секціонування. Стек запускає run.mjs.
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const root = fileURLToPath(new URL('../../', import.meta.url));
export const PROJECT = 'traveler-sharded-test';
export const HOSTS = [process.env.TEST_HOST, process.env.TEST_HOST2];
export const SERVERS = ['postgres_00', 'postgres_01', 'postgres_02', 'postgres_03'];
export const KEYS = [...'0123456789abcdef'];
export const TOOLS = `${PROJECT}-tools`; // постійний контейнер: compose run додає кілька секунд
/** Де лежать дані: таблиці або представлення, які показують документи JSONB рядками таблиць. */
export const JSONB = process.env.STORAGE === 'jsonb';
export const PLANS = JSONB ? 'documents_as_plans' : 'travel_plans';
export const LOCATIONS = JSONB ? 'documents_as_locations' : 'locations';
export const PLAN_TABLE = JSONB ? 'travel_plan_documents' : 'travel_plans';
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const container = (service) => `${PROJECT}-${service}-1`;
export const docker = async (...args) => (await run('docker', args, { maxBuffer: 1e8 })).stdout;

/** Виконує SQL усередині сервера і повертає рядки як об'єкти. */
export async function sql(server, database, query, user = 'traveler') {
  const text = `SELECT coalesce(json_agg(t), '[]') FROM (${query}) t`;
  return JSON.parse(await exec(server, database, text, user));
}

export async function exec(server, database, text, user = 'traveler') {
  const psql = ['psql', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-U', user, '-d', database];
  return docker('exec', container(server), ...psql, '-c', text);
}

/** Команда shard:* у контейнері з інструментами: { code, output }. */
export function shard(args, { failpoint = '', input = '' } = {}) {
  return new Promise((resolve, reject) => {
    const command = ['node', 'scripts/sharding/cli.js', ...args];
    const child = spawn('docker', ['exec', '-i', '-e', `SHARD_FAILPOINT=${failpoint}`, '-e', 'SHARD_SYNC_TIMEOUT_MS=60000', TOOLS, ...command]);
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (data) => (output += data));
    }
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
    child.stdin.end(input);
  });
}

export async function shardOk(...args) {
  const { code, output } = await shard(args);
  if (code !== 0) throw new Error(`shard ${args.join(' ')}: ${code}\n${output}`);
  return output;
}

export async function api(method, path, body, host = HOSTS[0]) {
  const res = await fetch(`${host}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

export const health = async (host) => (await fetch(`${host}/health`)).json();

/** Створює план, id якого закінчується на key: id випадковий, тому потрібні спроби. */
export async function createPlanIn(key, title = `Plan ${key}`) {
  for (;;) {
    const plans = await Promise.all(
      Array.from({ length: 16 }, () => api('POST', '/travel-plans', { title })),
    );
    const mine = plans.find(({ body }) => body.id?.endsWith(key));
    await Promise.all(
      plans.filter((p) => p !== mine && p.body.id).map((p) => api('DELETE', `/travel-plans/${p.body.id}`)),
    );
    if (mine) return mine.body;
  }
}

/** { '0': { host, database, version }, ... } з основної копії реєстру. */
export async function readMap() {
  const rows = await sql('postgres_00', 'registry', 'SELECT * FROM shard_map');
  return Object.fromEntries(rows.map((row) => [row.shard, row]));
}

/** Назва сервера -> чи є там база. */
export async function whereIs(database) {
  const found = await Promise.all(
    SERVERS.map((s) => sql(s, 'postgres', `SELECT 1 FROM pg_database WHERE datname = '${database}'`)),
  );
  return SERVERS.filter((_, i) => found[i].length > 0);
}

/** Публікації, підписки, слоти і підготовлені транзакції, що лишилися після команд. */
export async function traces(database = 'db_5') {
  const lists = await Promise.all(
    SERVERS.map(async (server) => {
      const cluster = await sql(
        server,
        'postgres',
        `SELECT 'slot ' || slot_name AS name FROM pg_replication_slots WHERE database <> 'registry'
         UNION ALL SELECT 'prepared ' || gid FROM pg_prepared_xacts
         UNION ALL SELECT 'subscription ' || subname FROM pg_subscription WHERE subname <> 'registry'`,
      );
      const exists = await sql(server, 'postgres', `SELECT 1 FROM pg_database WHERE datname = '${database}'`);
      const local = exists.length
        ? await sql(server, database, "SELECT 'publication ' || pubname AS name FROM pg_publication")
        : [];
      return [...cluster, ...local].map(({ name }) => `${server}: ${name}`);
    }),
  );
  return lists.flat();
}
