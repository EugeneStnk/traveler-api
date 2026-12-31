/**
 * Перевіряє, що репліки містять ті самі дані, що й головна база.
 * Контейнери мають бути запущені: node tests/replication/check.mjs
 * З параметром --brief показує лише порівняння вмісту.
 */
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const API = `${process.env.TEST_HOST ?? 'http://127.0.0.1:4567'}/api`;
const brief = process.argv.includes('--brief');
const jsonb = process.env.STORAGE === 'jsonb';
const TIMEOUT_MS = 30_000;
const cwd = fileURLToPath(new URL('../../', import.meta.url));
const run = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Виконує SQL у контейнері та повертає рядки, поділені на колонки. */
async function sql(service, text) {
  const psql = 'psql -X -q -A -t -F "|" -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$0"';
  const { stdout } = await run('docker', ['compose', 'exec', '-T', service, 'sh', '-c', psql, text], { cwd });
  return stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => line.split('|'));
}

async function api(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

const hash = (table) =>
  `(SELECT count(*) || '|' || coalesce(left(md5(string_agg(t::text, ',' ORDER BY id)), 12), '-') FROM ${table} t)`;
/** Кількість рядків і контрольна сума кожної таблиці. */
const contents = async (service) =>
  (await sql(service, `SELECT ${hash(jsonb ? 'travel_plan_documents' : 'travel_plans')}, ${hash(jsonb ? 'documents_as_locations' : 'locations')}`))[0];

const { stdout } = await run('docker', ['compose', 'ps', '--services', '--status', 'running'], { cwd });
const replicas = stdout.trim().split(/\r?\n/).filter((name) => name.startsWith('replica')).sort();
if (replicas.length === 0) throw new Error('Немає запущених реплік');
let failed = false;
const verdict = (ok) => {
  failed ||= !ok;
  return ok ? 'OK' : 'ПОМИЛКА';
};

// 1. Зміни через API: додавання, оновлення та видалення
const plan = await api('POST', '/travel-plans', { title: 'Перевірка реплікації', budget: 100 });
for (const name of ['Суми', 'Київ', 'Львів']) {
  await api('POST', `/travel-plans/${plan.id}/locations`, { name });
}
await api('PUT', `/travel-plans/${plan.id}`, { version: plan.version, title: plan.title, budget: 250.5 });
const removed = await api('POST', '/travel-plans', { title: 'Буде видалено' });
await api('DELETE', `/travel-plans/${removed.id}`);

// 2. Порівняння вмісту. Асинхронна репліка може трохи відставати, тому є кілька спроб
const master = await contents('db');
const rows = { db: master };
const started = Date.now();
for (const name of replicas) {
  do {
    rows[name] = await contents(name);
  } while (String(rows[name]) !== String(master) && Date.now() - started < TIMEOUT_MS && (await sleep(200), true));
}
console.log('\nВміст баз (кількість рядків і контрольна сума)');
console.table(
  Object.fromEntries(
    Object.entries(rows).map(([name, [plans, plansSum, locations, locationsSum]]) => [
      name,
      { plans, 'md5 plans': plansSum, locations, 'md5 locations': locationsSum, однакові: verdict(String(rows[name]) === String(master)) },
    ]),
  ),
);
if (!brief) await showDetails();

await api('DELETE', `/travel-plans/${plan.id}`);
console.log(failed ? 'Є РОЗБІЖНОСТІ' : 'Усі репліки збігаються з головною базою');
process.exitCode = failed ? 1 : 0;

async function showDetails() {
  console.log(`Останній план на ${replicas[0]}:`);
  console.table(
    (await sql(replicas[0], `SELECT p.title, p.budget, p.version, l.visit_order, l.name
       FROM ${jsonb ? 'documents_as_plans' : 'travel_plans'} p JOIN ${jsonb ? 'documents_as_locations' : 'locations'} l ON l.travel_plan_id = p.id WHERE p.id = '${plan.id}' ORDER BY 4`))
      .map(([title, budget, version, order, location]) => ({ title, budget, version, order, location })),
  );

  // 3. Стан реплікації з погляду головної бази
  console.log('Підключені репліки (pg_stat_replication)');
  console.table(
    (await sql('db', `SELECT application_name, state, sync_state, pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)
       FROM pg_stat_replication ORDER BY 1`))
      .map(([name, state, sync, lag]) => ({ name, state, sync_state: sync, 'відставання, байт': lag })),
  );

  // 4. Чим репліка відрізняється: чи приймає запис і чи отримує зміни структури (DDL)
  await sql('db', 'DROP TABLE IF EXISTS ddl_probe; CREATE TABLE ddl_probe (id int PRIMARY KEY)');
  await sleep(1000);
  const features = {};
  for (const name of replicas) {
    const [[physical, ddl]] = await sql(name, "SELECT pg_is_in_recovery(), to_regclass('ddl_probe') IS NOT NULL");
    const writable = await sql(name, 'BEGIN; CREATE TABLE write_probe (id int); ROLLBACK').then(
      () => true,
      (err) => {
        if (!/read-only transaction/.test(err.stderr)) throw err;
        return false;
      },
    );
    features[name] = {
      реплікація: physical === 't' ? 'фізична' : 'логічна',
      'приймає запис': writable ? 'так' : 'ні',
      'нова таблиця з db (DDL)': ddl === 't' ? 'з’явилася' : 'немає',
    };
    verdict(physical === 't' ? !writable && ddl === 't' : writable && ddl !== 't');
  }
  await sql('db', 'DROP TABLE ddl_probe');
  console.log('Властивості реплік');
  console.table(features);
}
