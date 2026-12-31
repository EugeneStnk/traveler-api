// Де лежать дані: план і його локації в одній базі, усі 16 баз використовуються.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { HOSTS, KEYS, LOCATIONS, PLANS, PLAN_TABLE, api, container, docker, exec, health, readMap, sql } from './lib.mjs';

const COUNT = 320; // імовірність, що хоча б одна база лишиться порожньою, - 2 на 100 млн
const plans = [];
let map;

before(async () => {
  map = await readMap();
  await Promise.all(
    Array.from({ length: COUNT }, async (_, i) => {
      const { body: plan } = await api('POST', '/travel-plans', { title: `Placement ${i}` });
      const { body: location } = await api('POST', `/travel-plans/${plan.id}/locations`, { name: 'Суми' });
      plans.push({ id: plan.id, location: location.id });
    }),
  );
});
after(() => Promise.all(plans.map(({ id }) => api('DELETE', `/travel-plans/${id}`))));

test('план і його локації лежать лише в базі свого останнього символу', async () => {
  const perDatabase = await Promise.all(
    KEYS.map(async (key) => {
      const { host, database } = map[key];
      const rows = await sql(
        host,
        database,
        `SELECT p.id, l.id AS location, right(p.id::text, 1) AS last, right(l.id::text, 1) AS last_l
         FROM ${PLANS} p JOIN ${LOCATIONS} l ON l.travel_plan_id = p.id
         WHERE p.title LIKE 'Placement %'`,
      );
      assert.ok(rows.length > 0, `${database} порожня`);
      for (const row of rows) assert.deepEqual([row.last, row.last_l], [key, key]);
      return rows;
    }),
  );
  console.log(`Планів у базах: ${perDatabase.map((rows, i) => `${KEYS[i]}=${rows.length}`).join(' ')}`);
  const stored = perDatabase.flat().map(({ id, location }) => ({ id, location }));
  const byId = (a, b) => a.id.localeCompare(b.id);
  assert.deepEqual(stored.sort(byId), [...plans].sort(byId));
});

test('список містить плани всіх баз один раз і відсортований за updated_at', async () => {
  const { body: list } = await api('GET', '/travel-plans');
  const ids = list.map((plan) => plan.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const { id } of plans) assert.ok(ids.includes(id));
  const times = list.map((plan) => Date.parse(plan.updated_at));
  assert.ok(times.every((time, i) => i === 0 || times[i - 1] >= time));
  assert.ok(list.every((plan) => typeof plan.location_count === 'number'));
});

test('id у верхньому регістрі веде до тієї самої бази', async () => {
  const plan = plans.find(({ id }) => /[a-f]$/.test(id));
  assert.equal((await api('GET', `/travel-plans/${plan.id.toUpperCase()}`)).status, 200);
  const path = `/locations/${plan.location.toUpperCase()}`;
  assert.equal((await api('PUT', path, { notes: 'x', version: 1 })).status, 200);
});

test('/health показує всі 16 баз', async () => {
  for (const host of HOSTS) {
    const { status, database } = await health(host);
    assert.equal(status, 'healthy');
    assert.equal(Object.keys(database.shards).length, 16);
  }
});

test('роль app не суперкористувач, не власник і не може змінювати структуру', async () => {
  const { host, database } = map['0'];
  const [role] = await sql(host, database, "SELECT * FROM pg_roles WHERE rolname = 'app'");
  assert.deepEqual(
    [role.rolsuper, role.rolcreatedb, role.rolcreaterole, role.rolreplication],
    [false, false, false, false],
  );
  const owned = await sql(host, database, "SELECT 1 FROM pg_class WHERE pg_get_userbyid(relowner) = 'app'");
  assert.equal(owned.length, 0);
  for (const command of [`TRUNCATE ${PLAN_TABLE}`, `DROP TABLE ${PLAN_TABLE}`, 'CREATE TABLE x (id int)']) {
    await assert.rejects(exec(host, database, command, 'app'), /permission denied|must be owner/);
  }
  await assert.rejects(exec('postgres_00', 'registry', 'DELETE FROM shard_map', 'app'), /permission denied/);
});

test('порти баз не відкриті, а пароль адміністратора застосунку невідомий', async () => {
  for (const service of ['postgres_00', 'postgres_01', 'postgres_02', 'postgres_03']) {
    assert.equal((await docker('port', container(service))).trim(), '');
  }
  const variables = await docker('exec', container('web'), 'env');
  assert.doesNotMatch(variables, /^(DB_PASSWORD|REPLICATION_PASSWORD|DATABASE_URL)=/m);
});
