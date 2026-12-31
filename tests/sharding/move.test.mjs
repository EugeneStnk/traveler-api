// shard:move: перенесення, збої в кожній точці та повторний запуск.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { HOSTS, PLANS, PLAN_TABLE, TOOLS, api, createPlanIn, docker, exec, health, readMap, shard, shardOk, sql, traces, whereIs } from './lib.mjs';

let plan;
let ballast;
before(async () => {
  plan = await createPlanIn('5', 'Moving');
  await api('POST', `/travel-plans/${plan.id}/locations`, { name: 'Суми' });
  ballast = await createPlanIn('6', 'Staying');
});
after(() => Promise.all([plan, ballast].map(({ id }) => api('DELETE', `/travel-plans/${id}`))));

const location = async () => (await readMap())['5'];
const other = (host) => (host === 'postgres_01' ? 'postgres_02' : 'postgres_01');
const canRead = async (host) =>
  (await sql(host, 'db_5', `SELECT has_table_privilege('app', '${PLAN_TABLE}', 'SELECT') AS yes`))[0].yes;

/** Записує в план через API і перевіряє, що зміна справді в базі, вказаній у мапі. */
async function writeAndCheck(host = HOSTS[0]) {
  const current = (await api('GET', `/travel-plans/${plan.id}`, null, host)).body;
  const title = `Moving ${Date.now()}`;
  const saved = await api('PUT', `/travel-plans/${plan.id}`, { title, version: current.version }, host);
  assert.equal(saved.status, 200);
  const [row] = await sql((await location()).host, 'db_5', `SELECT title FROM ${PLANS} WHERE id = '${plan.id}'`);
  assert.equal(row.title, title);
}

async function checkMoved(from, to, version) {
  const now = await location();
  assert.deepEqual([now.host, now.version], [to, version]);
  assert.deepEqual(await traces(), []);
  assert.deepEqual(await whereIs('db_5'), [from, to].sort()); // стару базу не видалено
  assert.equal(await canRead(from), false);
  for (const host of HOSTS) await writeAndCheck(host);
}

async function checkUntouched(before) {
  assert.deepEqual(await location(), before);
  assert.deepEqual(await traces(), []);
  assert.deepEqual(await whereIs('db_5'), [before.host]);
  assert.equal(await canRead(before.host), true);
  await writeAndCheck();
}

const schemaOf = async (host, database) => {
  const dump = 'PGPASSWORD=$DB_PASSWORD pg_dump --schema-only -h $0 -U $DB_USER $1 | grep -v restrict';
  return docker('exec', TOOLS, 'sh', '-c', dump, host, database);
};

test('базу перенесено: дані, структура, права; обидва екземпляри це помітили', async () => {
  const { host, version } = await location();
  const to = other(host);
  const output = await shardOk('move', 'db_5', to);
  assert.match(output, /the copy is identical/);
  await checkMoved(host, to, version + 1);
  // Структура і права такі самі, як у бази, яку не переносили
  assert.equal(await schemaOf(to, 'db_5'), await schemaOf('postgres_01', 'db_6'));
  for (const web of HOSTS) {
    const { server, version: seen } = (await health(web)).database.shards.db_5;
    assert.deepEqual([server, seen], [to, version + 1]);
  }
  // Повторна команда нічого не змінює
  await shardOk('move', 'db_5', to);
  assert.equal((await location()).version, version + 1);
});

test('назад без cleanup не переносить, cleanup видаляє лише стару копію', async () => {
  const { host } = await location();
  const refused = await shard(['move', 'db_5', other(host)]);
  assert.equal(refused.code, 1);
  assert.match(refused.output, /already has a database db_5/);
  await shardOk('cleanup', 'db_5');
  assert.deepEqual(await whereIs('db_5'), [host]);
  await writeAndCheck();
  assert.match(await shardOk('cleanup', 'db_5'), /no old copies/);
});

test('помилка до зміни мапи повертає все, як було', async () => {
  const start = await location();
  for (const point of ['move-created', 'move-subscribed', 'move-before-prepare', 'move-prepared']) {
    const { code, output } = await shard(['move', 'db_5', other(start.host)], { failpoint: `error:${point}` });
    assert.equal(code, 1, point);
    assert.match(output, /the move is undone/, point);
    await checkUntouched(start);
  }
});

test('процес зупинено до зміни мапи: --abort повертає все, як було', async () => {
  const start = await location();
  for (const point of ['move-created', 'move-subscribed', 'move-before-prepare', 'move-prepared']) {
    const crashed = await shard(['move', 'db_5', other(start.host)], { failpoint: point });
    assert.equal(crashed.code, 137, point);
    assert.deepEqual(await location(), start);
    await shardOk('move', 'db_5', '--abort');
    await checkUntouched(start);
  }
});

test('процес зупинено до зміни мапи: повторний запуск переносить базу', async () => {
  const { host, version } = await location();
  const crashed = await shard(['move', 'db_5', other(host)], { failpoint: 'move-subscribed' });
  assert.equal(crashed.code, 137);
  await shardOk('move', 'db_5', other(host));
  await checkMoved(host, other(host), version + 1);
  await shardOk('cleanup', 'db_5');
});

for (const point of ['move-registry-changed', 'move-map-changed', 'move-committed']) {
  test(`процес зупинено після зміни мапи (${point}): повторний запуск завершує`, async () => {
    const { host, version } = await location();
    const to = other(host);
    const current = (await api('GET', `/travel-plans/${plan.id}`)).body;
    const crashed = await shard(['move', 'db_5', to], { failpoint: point });
    assert.equal(crashed.code, 137);

    // Запис чекає або йде в нову базу, але ніколи не потрапляє в стару
    const title = `During ${point}`;
    const writing = api('PUT', `/travel-plans/${plan.id}`, { title, version: current.version });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await shardOk('move', 'db_5', to);
    assert.equal((await writing).status, 200);
    const [saved] = await sql(to, 'db_5', `SELECT title FROM ${PLANS} WHERE id = '${plan.id}'`);
    assert.equal(saved.title, title);
    await checkMoved(host, to, version + 1);
    assert.match(await shardOk('map'), /db_5/);
    assert.doesNotMatch(await shardOk('map'), /DIFFER/);
    await shardOk('cleanup', 'db_5');
  });
}

test('довга транзакція клієнта не зупиняє інших надовго: блокування має lock_timeout', async () => {
  const start = await location();
  const long = exec(start.host, 'db_5', `BEGIN; SELECT count(*) FROM ${PLAN_TABLE}; SELECT pg_sleep(4); COMMIT`);
  await new Promise((resolve) => setTimeout(resolve, 700));
  const moving = shardOk('move', 'db_5', other(start.host));
  let slowest = 0;
  let finished = false;
  moving.finally(() => (finished = true)).catch(() => {});
  while (!finished) {
    const at = performance.now();
    assert.equal((await api('GET', `/travel-plans/${plan.id}`)).status, 200);
    slowest = Math.max(slowest, performance.now() - at);
  }
  const attempt = Number((await moving).match(/locked, attempt (\d+)/)[1]);
  await long;
  assert.ok(attempt > 1, 'блокування мало чекати на транзакцію');
  assert.ok(slowest < 2000, `найдовший запит: ${slowest} мс`);
  await shardOk('cleanup', 'db_5');
});

test('на сервері з нереплікованими чи невідомими назвами команда не працює', async () => {
  assert.equal((await shard(['move', 'db_x', 'postgres_02'])).code, 1);
  assert.equal((await shard(['move', 'db_5', 'postgres_99'])).code, 1);
  assert.deepEqual(await traces(), []);
});
