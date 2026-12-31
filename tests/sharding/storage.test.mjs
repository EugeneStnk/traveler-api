// shard:storage: 16 баз переходять на JSONB і назад усі разом або не змінюється жодна.
// Починає і закінчує у режимі, в якому запущено стек, тому застосунок не перезапускається.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { JSONB, KEYS, LOCATIONS, PLANS, PLAN_TABLE, api, createPlanIn, readMap, shard, shardOk, sql, exec, traces } from './lib.mjs';

const [there, back] = JSONB ? ['to-relational', 'to-jsonb'] : ['to-jsonb', 'to-relational'];
const now = JSONB ? 'jsonb' : 'relational';
const other = JSONB ? 'relational' : 'jsonb';
const plans = [];
let map;

before(async () => {
  map = await readMap();
  for (const key of ['0', '7', 'f']) {
    const plan = await createPlanIn(key, `Їжак '"\\ ${key}`);
    for (const name of ['Суми', 'Київ']) await api('POST', `/travel-plans/${plan.id}/locations`, { name, latitude: 50.9077 });
    plans.push(plan.id);
  }
});
after(() => Promise.all(plans.map((id) => api('DELETE', `/travel-plans/${id}`))));

const everywhere = (query) => Promise.all(KEYS.map((key) => sql(map[key].host, map[key].database, query)));
/** Різні значення позначки в 16 базах; до першої міграції її немає. */
async function storages() {
  const marked = await everywhere("SELECT to_regclass('storage_info') IS NOT NULL AS yes");
  if (marked.every(([{ yes }]) => !yes)) return ['relational'];
  const rows = await everywhere('SELECT storage FROM storage_info');
  return [...new Set(rows.map(([row]) => row.storage))];
}
const read = () => Promise.all(plans.map(async (id) => (await api('GET', `/travel-plans/${id}`)).body));

test('розбіжність в одній базі лишає всі 16 без змін', async () => {
  const { host, database } = map['7'];
  const set = (value) => exec(host, database, JSONB
    ? `UPDATE travel_plan_documents SET document = document || '{"зайве": ${value}}' WHERE id = '${plans[1]}'`
    : `UPDATE locations SET arrival_date = ${value} WHERE travel_plan_id = '${plans[1]}'`);
  await set(JSONB ? '1' : "'0044-03-15 BC'");
  const { code, output } = await shard(['storage', there]);
  assert.equal(code, 1);
  assert.match(output, /Failed in 1 of 16 databases, nothing is changed[^]*db_7: .*differ after the migration/);
  assert.deepEqual(await storages(), [now]);
  assert.deepEqual(await traces(), []);
  if (JSONB) await exec(host, database, `UPDATE travel_plan_documents SET document = document - 'зайве'`);
  else await set('NULL');
  assert.equal((await api('GET', `/travel-plans/${plans[1]}`)).status, 200);
});

test('процес зупинено між підготовкою і рішенням: нічого не змінено', async () => {
  assert.equal((await shard(['storage', there], { failpoint: 'sql-prepared' })).code, 137);
  await shardOk('tx', 'resolve');
  assert.deepEqual(await storages(), [now]);
  assert.deepEqual(await traces(), []);
});

test('усі 16 баз туди і назад: дані ті самі, застосунок зі старим STORAGE їх не читає', async () => {
  const start = await read();
  const rows = await everywhere(`SELECT (SELECT count(*) FROM ${PLANS}) AS p, (SELECT count(*) FROM ${LOCATIONS}) AS l`);
  await shardOk('storage', there);
  assert.deepEqual(await storages(), [other]);
  assert.equal((await api('GET', `/travel-plans/${plans[0]}`)).status, 503);
  assert.equal((await api('POST', '/travel-plans', { title: 'x' })).status, 503);
  assert.match((await shard(['storage', there])).output, new RegExp(`already ${other}`));
  await shardOk('storage', back);
  assert.deepEqual(await storages(), [now]);
  assert.deepEqual(await read(), start);
  assert.deepEqual(await everywhere(`SELECT (SELECT count(*) FROM ${PLANS}) AS p, (SELECT count(*) FROM ${LOCATIONS}) AS l`), rows);
  assert.equal((await everywhere(`SELECT count(*) FROM ${PLAN_TABLE}`)).length, 16);
  assert.match(await shardOk('storage', 'status'), new RegExp(now));
});
