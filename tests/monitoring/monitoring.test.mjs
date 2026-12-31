// Перевірки моніторингу. Стек запускає run.mjs, режим - у змінній MODE.
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { before, test } from 'node:test';
import {
  API, DASHBOARDS, GRAFANA, compose, grafanaAuth, prometheus, query, readMetrics, request, root, sleep, sumOf, waitFor,
} from './lib.mjs';
import { outage } from './outage.mjs';

const { env } = process;
const sharded = env.MODE === 'sharded';
const SERVERS = sharded ? ['postgres_00', 'postgres_01', 'postgres_02', 'postgres_03'] : ['db', 'replica1', 'replica2'];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const TITLE = 'Секретна назва плану';
const secrets = ['DB_PASSWORD', 'REPLICATION_PASSWORD', 'APP_DB_PASSWORD', 'MONITORING_DB_PASSWORD', 'GRAFANA_ADMIN_PASSWORD'].map((name) => env[name]);
let started;

const psql = (server, user, sql) =>
  compose('exec', '-T', server, 'psql', '-X', '-q', '-A', '-t', '-U', user, '-d', sharded ? 'postgres' : 'traveler', '-c', sql);

/** Один користувач: створити, прочитати двічі, змінити, отримати конфлікт і 404, видалити. */
async function scenario() {
  const { body: plan } = await request('POST', '/api/travel-plans', { title: TITLE });
  const url = `/api/travel-plans/${plan.id}`;
  await request('POST', `${url}/locations`, { name: 'Київ' });
  await request('GET', url);
  await request('GET', `${url}?x=1`);
  await request('PUT', url, { title: TITLE, version: 1 });
  await request('PUT', url, { title: TITLE, version: 1 });
  await request('DELETE', url);
  await request('GET', url);
  await request('GET', '/api/travel-plans');
  await request('GET', `/невідомий/${plan.id}`);
}
const EXPECTED = [
  ['POST', '/api/travel-plans', 201, 1],
  ['POST', '/api/travel-plans/:id/locations', 201, 1],
  ['GET', '/api/travel-plans/:id', 200, 2],
  ['PUT', '/api/travel-plans/:id', 200, 1],
  ['PUT', '/api/travel-plans/:id', 409, 1],
  ['DELETE', '/api/travel-plans/:id', 204, 1],
  ['GET', '/api/travel-plans/:id', 404, 1],
  ['GET', '/api/travel-plans', 200, 1],
  ['GET', 'other', 404, 1],
];

before(async () => {
  started = Date.now();
  await waitFor('усі цілі up', async () => (await query('up == 0 or absent(up{job="web"}) or absent(up{job="postgres"})')).length === 0);
});

test('усі цілі Prometheus у стані up', async () => {
  const { activeTargets } = await prometheus('targets', { state: 'active' });
  const names = activeTargets.map((t) => t.labels.server ?? t.labels.job).sort();
  assert.deepEqual(names, [...SERVERS, 'prometheus', 'web'].sort());
  for (const target of activeTargets) assert.equal(target.health, 'up', target.lastError);
  const up = await query('pg_up == 1');
  assert.deepEqual(up.map((r) => r.metric.server).sort(), [...SERVERS].sort());
});

test('лічильники збігаються з кількістю надісланих запитів', async () => {
  const count = (metrics, [method, route, status]) => sumOf(metrics, 'http_requests_total', { method, route, status });
  const all = (metrics) => sumOf(metrics, 'http_request_duration_seconds_count') - sumOf(metrics, 'http_request_duration_seconds_count', { route: '/health' });
  const before = await readMetrics();
  const users = 20;
  await Promise.all(Array.from({ length: users }, scenario));
  const after = await readMetrics();
  for (const item of EXPECTED) {
    assert.equal(count(after, item) - count(before, item), item[3] * users, item.join(' '));
  }
  assert.equal(all(after) - all(before), users * 10, 'гістограма');
  // Те саме бачить Prometheus
  const total = sumOf(after, 'http_requests_total', { route: '/api/travel-plans', method: 'POST' });
  await waitFor('Prometheus прочитав лічильники', async () => {
    const [row] = await query('http_requests_total{route="/api/travel-plans", method="POST", status="201"}');
    return Number(row?.value[1]) === total;
  });
});

test('час запитів до баз і стан пулів мають правильні мітки', async () => {
  const metrics = await readMetrics();
  const databases = new Set([...metrics.matchAll(/^db_operation_duration_seconds_count\{database="([^"]*)"/gm)].map((m) => m[1]));
  const expected = sharded ? [...'0123456789abcdef'].map((key) => `db_${key}`) : ['traveler'];
  assert.deepEqual([...databases].sort(), expected);
  for (const state of ['used', 'idle', 'waiting']) {
    assert.equal(metrics.match(new RegExp(`^db_pool_connections\\{.*state="${state}"`, 'gm')).length, expected.length);
  }
  assert.equal(sumOf(metrics, 'db_pool_size'), sharded ? 16 * 5 : 20);
  assert.equal(metrics.match(/^shard_map_version\{/gm)?.length ?? 0, sharded ? 16 : 0);
});

test('у мітках немає id, назв, SQL і паролів', async () => {
  const metrics = await readMetrics();
  assert.doesNotMatch(metrics, UUID);
  assert.ok(!metrics.includes(TITLE));
  assert.doesNotMatch(metrics, /SELECT|INSERT|postgres:\/\//);
  const { yaml } = await prometheus('status/config');
  const series = JSON.stringify(await prometheus('series', { 'match[]': '{job=~"web|postgres"}' }));
  assert.doesNotMatch(series, UUID);
  for (const secret of secrets) {
    for (const text of [metrics, yaml, series, JSON.stringify(DASHBOARDS)]) assert.ok(!text.includes(secret));
  }
  // Невідомі адреси не створюють нових рядів
  const count = (text) => text.match(/^http_requests_total\{/gm).length;
  await Promise.all(Array.from({ length: 30 }, (_, i) => request('GET', `/api/unknown-${i}`)));
  assert.equal(count(await readMetrics()), count(metrics));
});

test('порти: метрики недоступні з комп’ютера, решта - лише на 127.0.0.1', async () => {
  assert.equal((await fetch(`${API}/metrics`)).status, 404);
  const isOpen = (port) =>
    new Promise((resolve) => {
      const socket = connect({ host: '127.0.0.1', port });
      socket.on('connect', () => resolve(true)).on('error', () => resolve(false));
      socket.on('close', () => socket.destroy());
    });
  assert.equal(await isOpen(9464), false);
  assert.equal(await isOpen(9187), false);
  const containers = (await compose('ps', '--format', 'json')).trim().split('\n').flatMap((line) => JSON.parse(line));
  const open = {};
  for (const { Service, Publishers } of containers) {
    for (const { URL: address, TargetPort, PublishedPort } of Publishers ?? []) {
      if (!PublishedPort) continue;
      assert.equal(address, '127.0.0.1', Service);
      open[Service] = TargetPort;
    }
  }
  assert.deepEqual(open, { web: 4567, prometheus: 9090, grafana: 3000 });
});

test('роль експортера бачить статистику, але не дані', async () => {
  for (const server of SERVERS) {
    const attributes = await psql(server, 'monitoring', `
      SELECT rolsuper, rolcreaterole, rolcreatedb, rolreplication, pg_has_role('pg_monitor', 'MEMBER')
      FROM pg_roles WHERE rolname = current_user`);
    assert.equal(attributes.trim(), 'f|f|f|f|t', server);
    // Роль створено на наявних томах; повторний запуск не додає рядків
    const rules = await psql(server, 'traveler', "SELECT count(*) FROM pg_hba_file_rules WHERE 'monitoring' = ANY (user_name)");
    assert.equal(rules.trim(), '1', server);
  }
  if (!sharded) await assert.rejects(psql('db', 'monitoring', `SELECT * FROM ${env.STORAGE === 'jsonb' ? 'travel_plan_documents' : 'travel_plans'}`), /permission denied/);
});

test('Grafana: вхід лише з паролем, джерело даних і дашборди з файлів', async () => {
  const get = async (path, authorization) => {
    const res = await fetch(`${GRAFANA}/api${path}`, { headers: authorization ? { authorization } : {} });
    return { status: res.status, body: await res.json() };
  };
  assert.equal((await get('/search')).status, 401);
  assert.equal((await get('/search', `Basic ${Buffer.from('admin:admin').toString('base64')}`)).status, 401);
  const found = (await get('/search?type=dash-db', grafanaAuth())).body.map((d) => d.title).sort();
  assert.deepEqual(found, ['Бази', 'Огляд']);
  const source = await get('/datasources/uid/prometheus/health', grafanaAuth());
  assert.equal(source.body.status, 'OK', JSON.stringify(source.body));
});

test('кожна панель виконує запит і має дані після навантаження', async () => {
  const until = Date.now() + 30_000;
  await Promise.all(Array.from({ length: 5 }, async () => {
    while (Date.now() < until) await scenario();
  }));
  await sleep(6000); // останнє читання метрик
  // Порожньо, якщо секціонування вимкнено
  const mayBeEmpty = sharded ? [] : ['Де розташовані бази', 'Запити за серверами', 'Перечитування мапи і переадресації'];
  const problems = [];
  for (const dashboard of DASHBOARDS) {
    for (const panel of dashboard.panels.filter((p) => p.targets)) {
      const queries = panel.targets.map(({ legendFormat, ...target }) => ({
        ...target,
        expr: target.expr.replaceAll('$server', '.*'),
        intervalMs: 5000,
        maxDataPoints: 500,
      }));
      const res = await fetch(`${GRAFANA}/api/ds/query`, {
        method: 'POST',
        headers: { authorization: grafanaAuth(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ queries, from: String(started), to: String(Date.now()) }),
      });
      const { results = {}, message } = await res.json();
      const name = `${dashboard.title} / ${panel.title}`;
      for (const { refId, expr } of queries) {
        const { error, frames = [] } = results[refId] ?? { error: message ?? 'немає відповіді' };
        if (error) problems.push(`${name}: ${error}`);
        // Перша колонка - час, у решті має бути хоча б одне число
        const hasData = frames.some(({ data }) => data.values.slice(1).some((column) => column.some((v) => v !== null)));
        if (!hasData && !mayBeEmpty.includes(panel.title)) problems.push(`${name}: немає даних, ${expr}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('правила завантажено, кожне має for, опис і підказку', async () => {
  const { groups } = await prometheus('rules');
  const rules = groups.flatMap((g) => g.rules);
  assert.deepEqual(rules.map((r) => r.name).sort(), ['ApiDown', 'DatabaseDown', 'EventLoopLag', 'HighErrorRate', 'HighLatency', 'PoolExhausted']);
  for (const rule of rules) {
    assert.equal(rule.health, 'ok', rule.lastError);
    assert.ok(rule.duration > 0, rule.name);
    for (const field of ['summary', 'description', 'action']) assert.ok(rule.annotations[field], `${rule.name}: ${field}`);
  }
});

test('зупинка бази: сповіщення спрацьовує і зникає після запуску', async (t) => {
  const server = sharded ? 'postgres_01' : 'db';
  const result = await outage(server);
  t.diagnostic(`${server}, секунди: ${JSON.stringify(result)}`);
  assert.ok(result.firing >= 14 && result.firing < 60, `firing через ${result.firing} с`);
});
