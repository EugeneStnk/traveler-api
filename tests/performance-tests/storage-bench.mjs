/**
 * Порівнює таблиці і JSONB на рівні бази, без застосунку: pgbench у контейнері PostgreSQL.
 *   node storage-bench.mjs            -> reports/storage-db.json і reports/storage-explain.txt
 *   node storage-bench.mjs --quick    перевірка самого скрипта, результати не зберігаються
 *
 * SQL не переписано вручну: його дають модулі src/storage, якими користується застосунок.
 * Кожен замір запису починається з нової копії бази, тому попередні заміри на нього не впливають.
 * Контейнер має 4 CPU (бази і pgbench разом), 1 ГБ пам'яті і типові налаштування PostgreSQL.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import * as jsonb from '../../src/storage/jsonb.js';
import * as relational from '../../src/storage/relational.js';

const quick = process.argv.includes('--quick');
const root = fileURLToPath(new URL('../../', import.meta.url));
const NAME = 'traveler-storage-bench';
const MODULES = { relational, jsonb };
const MODES = Object.keys(MODULES);
const SIZES = quick ? { 3: 500, 50: 100, 500: 20 } : { 3: 50_000, 50: 10_000, 500: 1_000 }; // локацій у плані: планів
const VOLUMES = quick ? [[100, 3]] : [[1_000, 3], [10_000, 3], [50_000, 3], [10_000, 50], [1_000, 500]];
const SECONDS = quick ? 1 : 5;
const REPEATS = quick ? 1 : 3;
const CLIENTS = 8;
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
const progress = (text) => console.log(`${new Date().toTimeString().slice(0, 8)} ${text}`);

// ---- Контейнер ----

const password = randomBytes(18).toString('hex');
const docker = (args, input) =>
  execFileSync('docker', args, { encoding: 'utf8', input, env: { ...process.env, POSTGRES_PASSWORD: password }, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1e8 }).trim();
const remove = () => spawnSync('docker', ['rm', '--force', '--volumes', NAME], { stdio: 'ignore' });
let url;
async function sql(database, text) {
  const client = new pg.Client({ connectionString: `${url}/${database}` });
  await client.connect();
  try {
    return (await client.query(text)).rows;
  } finally {
    await client.end();
  }
}
const copy = async (from, to) => {
  await sql('postgres', `DROP DATABASE IF EXISTS ${to}`);
  await sql('postgres', `CREATE DATABASE ${to} TEMPLATE ${from} STRATEGY file_copy`);
};
const cli = (database, ...args) =>
  execFileSync(process.execPath, args, { cwd: root, encoding: 'utf8', env: { ...process.env, DATABASE_URL: `${url}/${database}` } });

// ---- Дані. id обчислюється з номера і в SQL, і в pgbench, але розкиданий по індексу ----

const idSql = (n) => `((10000000 + (${n})::bigint * 7654321 % 89999999) || '-0000-4000-8000-' || (100000000000 + ${n}))::uuid`;
const fill = (plans, locations) => `
  INSERT INTO travel_plans (id, title, description, start_date, end_date, budget, currency, is_public, updated_at)
  SELECT ${idSql('n')}, 'Подорож номер ' || n, 'Опис подорожі: ' || md5(n::text), date '2026-01-01' + n % 300, date '2026-01-10' + n % 300,
         n % 5000 + 0.5, 'UAH', n % 2 = 0, now() - n * interval '1 second' FROM generate_series(1, ${plans}) n;
  INSERT INTO locations (id, travel_plan_id, name, address, latitude, longitude, visit_order, arrival_date, departure_date, budget, notes)
  SELECT ${idSql('n')}, ${idSql(`(n - 1) / ${locations} + 1`)}, 'Місце ' || n, 'вулиця ' || md5(n::text), n % 90 + 0.123456, n % 180 + 0.654321, (n - 1) % ${locations} + 1,
         timestamptz '2026-01-01' + n % 300 * interval '1 hour', timestamptz '2026-01-02' + n % 300 * interval '1 hour', n % 1000 + 0.25, 'Нотатка ' || md5('n' || n)
  FROM generate_series(1, ${plans * locations}) n;`;

async function createBases(plans, locations, name) {
  cli(`${name}_relational`, 'scripts/db-init.js', '--reset');
  await sql(`${name}_relational`, fill(plans, locations));
  await sql(`${name}_relational`, 'VACUUM (ANALYZE, FREEZE)');
  await copy(`${name}_relational`, `${name}_jsonb`);
  cli(`${name}_jsonb`, 'scripts/storage/cli.js', 'to-jsonb');
  cli(`${name}_jsonb`, 'scripts/storage/cli.js', 'drop-old');
  await sql(`${name}_jsonb`, 'VACUUM (ANALYZE, FREEZE)');
}

// ---- Операції: SQL модуля -> сценарій pgbench ----

const PLACE = {
  id: ":h-0000-4000-8000-:m", // -M simple підставляє змінні й усередині лапок, запит планується щоразу, як у застосунку
  newId: ':h-1000-4000-8000-:m2',
  version: ':v',
};
const LOCATION = { name: 'Нове місце', address: 'вулиця Соборна, 1', latitude: 50.9077, longitude: 34.7981, arrival_date: '2026-06-01T10:00:00Z', departure_date: '2026-06-02T10:00:00Z', budget: 100.5, notes: 'Нотатка до нового місця' };
const OPERATIONS = {
  read: { title: 'прочитати план', per: 'plan', call: (s, db) => s.readPlan(db, PLACE.id) },
  list: { title: 'отримати список', call: (s, db) => s.listPlans(db) },
  add: { title: 'додати локацію', per: 'plan', write: true, call: (s, db) => s.addLocation(db, PLACE.id, PLACE.newId, LOCATION) },
  change: { title: 'змінити локацію', per: 'location', write: true, call: (s, db) => s.updateLocation(db, PLACE.id, PLACE.version, { notes: 'Змінена нотатка до місця' }) },
  rename: { title: 'змінити назву плану', per: 'plan', write: true, call: (s, db) => s.updatePlan(db, PLACE.id, PLACE.version, { title: 'Нова назва подорожі' }) },
};

/** Запити, які модуль надсилає для операції, зі значеннями замість параметрів. */
async function statements(mode, operation) {
  const list = [];
  const row = { id: 'x', version: 1, document: {}, location: {}, locations: [] };
  const inline = (value) => (value === null ? 'NULL' : typeof value === 'number' || value === PLACE.version ? value : `'${value}'`);
  const db = {
    async query(text, values = []) {
      list.push(text.replace(/\$(\d+)/g, (_, n) => inline(values[n - 1])).replace(/\s+/g, ' '));
      return { rows: [row], rowCount: 1 };
    },
    async withTransaction(fn) {
      list.push('BEGIN');
      await fn(db);
      list.push('COMMIT');
    },
  };
  await OPERATIONS[operation].call(MODULES[mode], db);
  return list;
}
// Кожен клієнт обходить власну частину рядків по колу, тому знає їхні версії і не конфліктує з іншими
const VARIABLES = `\\set own :total / :clients
\\set k :i * :clients + :client_id
\\set n 1 + permute(:i % :own * :clients + :client_id, :total)
\\set v 1 + :i / :own
\\set i :i + 1
\\set h 10000000 + :n * 7654321 % 89999999
\\set m 100000000000 + :n
\\set m2 200000000000 + :k
`;

async function pgbench(database, mode, operation, total, limit) {
  const script = VARIABLES + (await statements(mode, operation)).map((s) => `${s};\n`).join('');
  const variables = Object.entries({ i: 0, total, clients: CLIENTS }).flatMap(([k, v]) => ['-D', `${k}=${v}`]);
  const output = docker(['exec', '-i', NAME, 'pgbench', '-U', 'postgres', '-n', '-M', 'simple', '-c', CLIENTS, '-j', '2', ...limit, ...variables, '-f', '-', database].map(String), script);
  const number = (pattern) => Number(output.match(pattern)[1]);
  if (number(/number of failed transactions: (\d+)/) > 0) throw new Error(output);
  return { transactions: number(/actually processed: (\d+)/), tps: number(/tps = ([\d.]+)/), ms: number(/latency average = ([\d.]+)/) };
}

/** Кожна операція запису справді змінила свій рядок: конфліктів версій не було. */
async function verify(database, mode, operation, transactions, before) {
  const [t, l] = mode === 'jsonb' ? ['documents_as_plans', 'documents_as_locations'] : ['travel_plans', 'locations'];
  const [{ done }] = await sql(database, operation === 'add' ? `SELECT count(*)::int - ${before} AS done FROM ${l}`
    : `SELECT sum(version - 1)::int AS done FROM ${operation === 'change' ? l : t}`);
  if (done !== transactions) throw new Error(`${mode} ${operation}: змінено ${done}, а транзакцій ${transactions}`);
}

const wal = async () => (await sql('postgres', "SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0')::float8 AS bytes"))[0].bytes;

async function measure(size, plans, mode, operation, limit) {
  const { per, write } = OPERATIONS[operation];
  const base = `s${size}_${mode}`;
  const database = write ? 'work' : base;
  const total = per === 'location' ? plans * size : plans;
  if (write) {
    await copy(base, database);
    await sql('postgres', 'CHECKPOINT');
  } else await pgbench(database, mode, operation, total, ['-T', '1']); // прогрівання кешу
  const start = await wal();
  const result = await pgbench(database, mode, operation, total, limit);
  if (!write) return result;
  result.walBytes = (await wal()) - start;
  result.walPerOperation = Math.round(result.walBytes / result.transactions);
  await verify(database, mode, operation, result.transactions, plans * size);
  return result;
}

const TABLES = `SELECT relname AS table, pg_relation_size(c.oid)::float8 AS heap, pg_indexes_size(c.oid)::float8 AS indexes,
    coalesce(pg_total_relation_size(nullif(reltoastrelid, 0)), 0)::float8 AS toast, pg_total_relation_size(c.oid)::float8 AS total,
    (SELECT json_object_agg(i.indexrelid::regclass, pg_relation_size(i.indexrelid)) FROM pg_index i WHERE i.indrelid = c.oid) AS each_index
  FROM pg_class c WHERE relkind = 'r' AND relname IN ('travel_plans', 'locations', 'travel_plan_documents') ORDER BY 1`;

async function explain(size, plans, mode) {
  const lines = [];
  const database = 'work';
  await copy(`s${size}_${mode}`, database);
  const client = new pg.Client({ connectionString: `${url}/${database}` });
  await client.connect();
  for (const [name, { title }] of Object.entries(OPERATIONS)) {
    lines.push(`\n===== ${title}: ${mode}, локацій у плані ${size}, планів ${plans} =====`);
    const n = Math.ceil(plans / 2);
    const h = 10000000 + ((n * 7654321) % 89999999);
    for (const statement of await statements(mode, name)) {
      if (['BEGIN', 'COMMIT'].includes(statement)) continue;
      const text = statement.replaceAll(':h-', `${h}-`).replaceAll(':m2', String(200000000000 + n)).replaceAll(':m', String(100000000000 + n)).replace(/:v\b/g, '1');
      // Другий запуск: дані вже в пам'яті. Зміни скасовано, щоб обидва запуски були однакові
      let rows;
      for (let i = 0; i < 2; i++) {
        await client.query('BEGIN');
        ({ rows } = await client.query(`EXPLAIN (ANALYZE, BUFFERS) ${text}`));
        await client.query('ROLLBACK');
      }
      lines.push(text, ...rows.map((r) => `    ${r['QUERY PLAN']}`));
    }
  }
  await client.end();
  return lines;
}

const report = { startedAt: new Date().toISOString(), cpu: cpus()[0].model, clients: CLIENTS, seconds: SECONDS, sizes: SIZES, runs: [], wal: [], tables: {}, migration: [] };
remove();
try {
  docker(['run', '--detach', '--name', NAME, '--cpus', '4', '--memory', '1g', '--shm-size', '256m', '--env', 'POSTGRES_PASSWORD', '--publish', '127.0.0.1::5432', 'postgres:17-alpine', '-c', 'max_wal_size=2GB']);
  while (spawnSync('docker', ['exec', NAME, 'pg_isready', '-h', '127.0.0.1'], { stdio: 'ignore' }).status !== 0);
  url = `postgres://postgres:${password}@${docker(['port', NAME, '5432']).split('\n')[0]}`;
  report.version = (await sql('postgres', 'SHOW server_version'))[0].server_version;

  for (const [size, plans] of Object.entries(SIZES)) {
    progress(`дані: ${plans} планів по ${size} локацій`);
    await createBases(plans, size, `s${size}`);
    report.tables[size] = Object.fromEntries(await Promise.all(MODES.map(async (mode) => [mode, await sql(`s${size}_${mode}`, TABLES)])));
  }
  const explained = [];
  for (const [size, plans] of Object.entries(SIZES)) for (const mode of MODES) explained.push(...(await explain(size, plans, mode)));
  writeFileSync(quick ? `${process.env.TEMP ?? '/tmp'}/storage-explain.txt` : new URL('reports/storage-explain.txt', import.meta.url), `${explained.join('\n').trim()}\n`);

  for (let repeat = 1; repeat <= REPEATS; repeat++) {
    for (const [size, plans] of Object.entries(SIZES)) {
      for (const operation of Object.keys(OPERATIONS)) {
        for (const mode of repeat % 2 ? MODES : [...MODES].reverse()) {
          report.runs.push({ repeat, size: Number(size), plans, operation, mode, ...(await measure(size, plans, mode, operation, ['-T', SECONDS])) });
        }
      }
      progress(`повтор ${repeat}, ${size} локацій: готово`);
    }
  }

  // Обсяг WAL без повних копій сторінок: він не залежить від часу після контрольної точки
  await sql('postgres', 'ALTER SYSTEM SET full_page_writes = off');
  await sql('postgres', 'SELECT pg_reload_conf()');
  for (const [size, plans] of Object.entries(SIZES)) {
    for (const operation of Object.keys(OPERATIONS).filter((name) => OPERATIONS[name].write)) {
      for (const mode of MODES) {
        const { walPerOperation } = await measure(size, plans, mode, operation, ['-t', Math.min(100, Math.floor(plans / CLIENTS))]);
        report.wal.push({ size: Number(size), operation, mode, walPerOperation });
      }
    }
  }
  await sql('postgres', 'ALTER SYSTEM RESET full_page_writes');
  await sql('postgres', 'SELECT pg_reload_conf()');
  progress('WAL: готово');

  for (const [plans, locations] of VOLUMES) {
    cli('volume', 'scripts/db-init.js', '--reset');
    await sql('volume', fill(plans, locations));
    await sql('volume', 'VACUUM ANALYZE');
    const times = { 'to-jsonb': [], 'to-relational': [] };
    for (let repeat = 1; repeat <= REPEATS; repeat++) {
      await copy('volume', 'work');
      for (const command of Object.keys(times)) {
        times[command].push(Number(cli('work', 'scripts/storage/cli.js', command).match(/Done in (\d+) ms/)[1]));
      }
    }
    report.migration.push({ plans, locations: plans * locations, times });
  }
  progress('час міграції: готово');
  report.finishedAt = new Date().toISOString();
} finally {
  remove();
}

const rows = {};
for (const size of Object.keys(SIZES)) {
  for (const [name, { title }] of Object.entries(OPERATIONS)) {
    const of = (mode) => report.runs.filter((r) => r.size === Number(size) && r.operation === name && r.mode === mode).map((r) => r.tps);
    const [a, b] = MODES.map((mode) => median(of(mode)));
    rows[`${size}: ${title}`] = { 'таблиці, оп/с': a, 'JSONB, оп/с': b, 'JSONB / таблиці': Number((b / a).toFixed(2)) };
  }
}
console.table(rows);
if (!quick) writeFileSync(new URL('reports/storage-db.json', import.meta.url), `${JSON.stringify(report, null, 1)}\n`);
