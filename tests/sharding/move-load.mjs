/**
 * Переносить db_5 туди і назад, поки клієнти безперервно читають і пишуть, і доводить,
 * що нічого не втрачено і не подвоєно.
 *   node tests/sharding/run.mjs --only=load [--rows=20000]
 *
 * Кожен клієнт сам змінює власний план, тому точно знає, що має бути в базі після кожної
 * підтвердженої відповіді. Втрачена зміна, подвоєна зміна або читання зі старої бази
 * одразу дають розбіжність. Наприкінці вміст бази звіряють з журналом усіх клієнтів.
 */
import { randomUUID } from 'node:crypto';
import { HOSTS, JSONB, KEYS, LOCATIONS, PLANS, PLAN_TABLE, api, exec, readMap, shardOk, sleep, sql, traces } from './lib.mjs';

const CLIENTS = 40;
const ROWS = Number(process.env.MOVE_ROWS ?? 0); // додаткові плани в db_5
const KEY = '5';
const problems = [];
const requests = []; // { at, ms, key, ok }
const deleted = new Set();
const ledger = new Map(); // id -> { title, version, names }
let running = true;

async function call(key, method, path, body, expected) {
  const host = HOSTS[Math.floor(Math.random() * HOSTS.length)];
  const at = performance.now();
  const result = await api(method, path, body, host).catch((err) => ({ status: 0, error: err.message }));
  const ok = result.status === expected;
  requests.push({ at, ms: performance.now() - at, key, ok });
  if (!ok) problems.push(`${method} ${path}: ${result.status} ${JSON.stringify(result.body ?? result.error)}`);
  return ok ? result.body ?? {} : null;
}

/** Порівнює план з тим, що має бути після всіх підтверджених змін. */
function compare(id, plan, where) {
  const expected = ledger.get(id);
  const names = plan.locations.map((l) => l.name).sort();
  const actual = JSON.stringify([plan.title, plan.version, names]);
  if (actual !== JSON.stringify([expected.title, expected.version, [...expected.names.keys()].sort()])) {
    problems.push(`${where}: план ${id} відрізняється від журналу: ${actual}`);
  }
}

async function client(own) {
  const mine = ledger.get(own.id);
  const path = `/travel-plans/${own.id}`;
  while (running) {
    const dice = Math.random();
    if (dice < 0.4) {
      const plan = await call(own.key, 'GET', path, null, 200);
      if (plan) compare(own.id, plan, 'читання');
    } else if (dice < 0.65) {
      const title = randomUUID();
      const plan = await call(own.key, 'PUT', path, { title, version: mine.version }, 200);
      if (plan) Object.assign(mine, { title, version: mine.version + 1 });
      if (plan && plan.version !== mine.version) problems.push(`версія ${plan.version}, а не ${mine.version}`);
    } else if (dice < 0.8 || mine.names.size === 0) {
      const name = randomUUID();
      const location = await call(own.key, 'POST', `${path}/locations`, { name }, 201);
      if (location) mine.names.set(name, location.id);
    } else if (dice < 0.92) {
      const [name, id] = mine.names.entries().next().value;
      if (await call(own.key, 'DELETE', `/locations/${id}`, null, 204)) mine.names.delete(name);
    } else {
      const title = randomUUID();
      const plan = await call('?', 'POST', '/travel-plans', { title }, 201);
      if (plan) {
        requests.at(-1).key = plan.id.at(-1);
        ledger.set(plan.id, { title, version: 1, names: new Map() });
        if (Math.random() < 0.3 && (await call(plan.id.at(-1), 'DELETE', `/travel-plans/${plan.id}`, null, 204))) {
          ledger.delete(plan.id);
          deleted.add(plan.id);
        }
      }
    }
  }
}

/** 32 клієнти працюють з планами бази, яку переносять, решта - з іншими базами. */
async function preparePlans() {
  const own = [];
  while (own.filter((p) => p.key === KEY).length < 32 || own.length < CLIENTS) {
    const batch = await Promise.all(
      Array.from({ length: 32 }, () => api('POST', '/travel-plans', { title: randomUUID() })),
    );
    for (const { body } of batch) {
      ledger.set(body.id, { title: body.title, version: 1, names: new Map() });
      const key = body.id.at(-1);
      const others = own.filter((p) => p.key !== KEY).length;
      if (key === KEY ? own.length - others < 32 : others < CLIENTS - 32) own.push({ id: body.id, key });
    }
  }
  return own;
}

const map = await readMap();
const home = map[KEY].host;
const away = home === 'postgres_01' ? 'postgres_02' : 'postgres_01';
if (ROWS > 0) {
  const id = `(left(gen_random_uuid()::text, 35) || '${KEY}')::uuid`;
  await exec(home, 'db_5', JSONB
    ? `INSERT INTO travel_plan_documents (id, document) SELECT ${id}, jsonb_build_object('title', 'ballast', 'description', repeat('x', 200)) FROM generate_series(1, ${ROWS})`
    : `INSERT INTO travel_plans (id, title, description) SELECT ${id}, 'ballast', repeat('x', 200) FROM generate_series(1, ${ROWS})`);
}
const own = await preparePlans();
const working = Promise.all(own.map(client));
await sleep(3000);

const moves = [];
try {
  for (const target of [away, home]) {
    const from = performance.now();
    const output = await shardOk('move', 'db_5', target);
    moves.push({ target, from, to: performance.now(), stopped: Number(output.match(/stopped for (\d+) ms/)[1]) });
    await sleep(2000);
    await shardOk('cleanup', 'db_5');
    await sleep(1000);
  }
} finally {
  running = false;
  await working;
}

// Вміст усіх баз порівнюється з журналом напряму, без застосунку
const finalMap = await readMap();
let total = 0;
for (const key of KEYS) {
  const { host, database } = finalMap[key];
  const rows = await sql(host, database, `SELECT id, title, version,
    (SELECT coalesce(json_agg(json_build_object('name', name)), '[]') FROM ${LOCATIONS} WHERE travel_plan_id = p.id) AS locations
    FROM ${PLANS} p WHERE title <> 'ballast'`);
  for (const plan of rows) {
    if (deleted.has(plan.id)) problems.push(`видалений план ${plan.id} знову в базі`);
    else if (!ledger.has(plan.id)) problems.push(`зайвий план ${plan.id} у ${database}`);
    else compare(plan.id, plan, 'підсумок');
  }
  const expected = [...ledger.keys()].filter((id) => id.endsWith(key)).length;
  if (rows.length !== expected) problems.push(`${database}: планів ${rows.length}, а має бути ${expected}`);
  total += rows.length;
}
if (ROWS > 0) {
  const [{ count }] = await sql(finalMap[KEY].host, 'db_5', `SELECT count(*)::int FROM ${PLANS} WHERE title = 'ballast'`);
  if (count !== ROWS) problems.push(`додаткових планів ${count}, а має бути ${ROWS}`);
}
const left = await traces();
if (left.length > 0) problems.push(`лишилося після перенесень: ${left.join(', ')}`);

const max = (list) => Math.round(Math.max(0, ...list.map((r) => r.ms)));
console.log(`Клієнтів ${CLIENTS}, запитів ${requests.length}, планів у журналі ${ledger.size}, у базах ${total}, додаткових рядків ${ROWS}`);
console.table(
  moves.map(({ target, from, to, stopped }) => {
    const during = requests.filter((r) => r.at + r.ms > from && r.at < to);
    return {
      'перенесення на': target,
      'тривало, мс': Math.round(to - from),
      'запитів за цей час': during.length,
      'помилок': during.filter((r) => !r.ok).length,
      'блокування, мс': stopped,
      'найдовший запит до db_5, мс': max(during.filter((r) => r.key === KEY)),
      'до інших баз, мс': max(during.filter((r) => r.key !== KEY)),
    };
  }),
);
const calm = requests.filter((r) => !moves.some(({ from, to }) => r.at + r.ms > from && r.at < to));
console.log(`Поза перенесеннями найдовший запит: ${max(calm)} мс. Помилок клієнтів усього: ${requests.filter((r) => !r.ok).length}`);
const cleaning = [...ledger.keys()];
while (cleaning.length > 0) {
  await Promise.all(cleaning.splice(0, 50).map((id) => api('DELETE', `/travel-plans/${id}`)));
}
if (ROWS > 0) await exec(finalMap[KEY].host, 'db_5', `DELETE FROM ${PLAN_TABLE} WHERE id IN (SELECT id FROM ${PLANS} WHERE title = 'ballast')`);
if (problems.length > 0) {
  console.log(problems.slice(0, 20).join('\n'));
  console.log(`ПОМИЛКА: розбіжностей і невдалих запитів ${problems.length}`);
  process.exitCode = 1;
} else {
  console.log('OK: втрачених, подвоєних і застарілих даних немає');
}
