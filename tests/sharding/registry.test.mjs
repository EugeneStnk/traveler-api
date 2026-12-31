// Реєстр: копії на всіх серверах і робота без postgres_00.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { HOSTS, SERVERS, api, container, createPlanIn, docker, health, readMap, shardOk, sleep, sql } from './lib.mjs';

let plan;
let started;
before(async () => {
  plan = await createPlanIn('9', 'Registry');
  started = await Promise.all(['web', 'web2'].map(startedAt));
});
after(async () => {
  await docker('start', container('postgres_00'));
  for (let i = 0; i < 60 && (await health(HOSTS[1])).status !== 'healthy'; i++) await sleep(500);
  await api('DELETE', `/travel-plans/${plan.id}`);
});
const startedAt = (service) => docker('inspect', '-f', '{{.State.StartedAt}}', container(service));

async function copies() {
  const maps = await Promise.all(
    SERVERS.map((s) => sql(s, 'registry', 'SELECT shard, host, version FROM shard_map ORDER BY shard')),
  );
  return maps.map((map) => JSON.stringify(map));
}

test('перенесення помічають обидва екземпляри без перезапуску, копії реєстру однакові', async () => {
  const { host, version } = (await readMap())['9'];
  const to = host === 'postgres_03' ? 'postgres_02' : 'postgres_03';
  await shardOk('move', 'db_9', to);
  for (const web of HOSTS) {
    const { body } = await api('GET', `/travel-plans/${plan.id}`, null, web);
    const saved = await api('PUT', `/travel-plans/${plan.id}`, { title: web, version: body.version }, web);
    assert.equal(saved.status, 200);
    const shard = (await health(web)).database.shards.db_9;
    assert.deepEqual([shard.server, shard.version], [to, version + 1]);
  }
  assert.deepEqual(await Promise.all(['web', 'web2'].map(startedAt)), started);

  for (let i = 0; i < 50 && new Set(await copies()).size > 1; i++) await sleep(100);
  assert.equal(new Set(await copies()).size, 1);
  await shardOk('cleanup', 'db_9');
});

test('postgres_00 зупинено: новий процес читає мапу з копій, решта баз працює', async () => {
  await docker('stop', container('postgres_00'));
  await docker('restart', container('web2')); // мапи в пам'яті вже немає
  let state;
  for (let i = 0; i < 60 && !state; i++) state = await health(HOSTS[1]).catch(() => sleep(300));
  assert.equal(state.status, 'degraded');
  const broken = Object.entries(state.database.shards).filter(([, s]) => s.status !== 'healthy');
  assert.deepEqual(broken.map(([name]) => name).sort(), ['db_0', 'db_1', 'db_2', 'db_3']);

  for (const web of HOSTS) {
    const { status, body } = await api('GET', `/travel-plans/${plan.id}`, null, web);
    assert.equal(status, 200);
    const saved = await api('PUT', `/travel-plans/${plan.id}`, { title: 'No 00', version: body.version }, web);
    assert.equal(saved.status, 200);
  }
  // Неповний список не видають за повний, недоступний план - 503, а не 404
  assert.equal((await api('GET', '/travel-plans')).status, 503);
  assert.equal((await api('GET', `/travel-plans/${plan.id.slice(0, -1)}0`)).status, 503);
});
