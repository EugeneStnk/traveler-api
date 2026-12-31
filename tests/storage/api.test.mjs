// Наявні тести (Hurl і паралельні запити) у режимі JSONB, для кожного рівня ізоляції.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createDatabase, script, sql, startApp, stopApps } from './lib.mjs';

before(() => createDatabase('api_jsonb', 'jsonb'));
after(stopApps);

test('Hurl у режимі JSONB', async () => {
  const app = await startApp('api_jsonb', 'jsonb', { CACHE_SIZE: 1000 });
  const hurl = ['node_modules/@orangeopensource/hurl/hurl.js', '--test', '--variable', `host=${app.host}`, '--variable', 'timeout=5000', 'tests/'];
  const { code, output } = await script(hurl);
  assert.equal(code, 0, output);
});

for (const isolation of ['read committed', 'repeatable read', 'serializable']) {
  test(`паралельні запити в режимі JSONB, ${isolation}`, async () => {
    const app = await startApp('api_jsonb', 'jsonb', { DB_ISOLATION: isolation, CACHE_SIZE: 1000 });
    // Без змінної node:test вкладений запуск друкує звичайний звіт
    const { code, output } = await script(['--test', 'tests/concurrency.test.js'], { TEST_HOST: app.host, NODE_TEST_CONTEXT: undefined });
    assert.equal(code, 0, output);
    assert.match(output, /pass 6/);
  });
}

test('пошук плану за id локації використовує індекс GIN', async () => {
  await sql('api_jsonb', `INSERT INTO travel_plan_documents (id, document, locations)
    SELECT gen_random_uuid(), '{"title": "x", "currency": "USD", "is_public": false}',
      (SELECT jsonb_agg(jsonb_build_object('id', gen_random_uuid(), 'name', 'n' || p, 'visit_order', n, 'version', 1)) FROM generate_series(1, 3) n)
    FROM generate_series(1, 5000) p`);
  await sql('api_jsonb', 'ANALYZE travel_plan_documents');
  const [{ id }] = await sql('api_jsonb', 'SELECT location_ids[1] AS id FROM travel_plan_documents LIMIT 1');
  const plan = await sql('api_jsonb', `EXPLAIN UPDATE travel_plan_documents SET locations = locations - 0 WHERE location_ids @> ARRAY['${id}'::uuid]`);
  assert.match(JSON.stringify(plan), /Bitmap Index Scan on idx_documents_location_ids/);
});
