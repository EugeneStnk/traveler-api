// Real parallel requests. Hurl runs the requests of a file one after another, so it
// cannot show a true race. The server must be running (npm start).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

const HOST = process.env.TEST_HOST ?? 'http://127.0.0.1:4567';
const N = 50;
let planId;

async function api(method, path, body) {
  const res = await fetch(HOST + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const parallel = (count, fn) => Promise.all(Array.from({ length: count }, (_, i) => fn(i)));
const getPlan = async () => (await api('GET', `/api/travel-plans/${planId}`)).body;
const countStatus = (results, status) => results.filter((r) => r.status === status).length;

before(async () => {
  const { body } = await api('POST', '/api/travel-plans', { title: 'Concurrency' });
  planId = body.id;
});
after(() => api('DELETE', `/api/travel-plans/${planId}`));

test(`problem 1: ${N} parallel plan updates with one version - exactly one wins`, async () => {
  const { version } = await getPlan();
  const results = await parallel(N, (i) =>
    api('PUT', `/api/travel-plans/${planId}`, { title: `Title ${i}`, version }),
  );
  assert.equal(countStatus(results, 200), 1);
  assert.equal(countStatus(results, 409), N - 1);

  const plan = await getPlan();
  assert.equal(plan.version, version + 1);
  assert.equal(plan.title, results.find((r) => r.status === 200).body.title);
});

test(`problem 2: ${N} parallel additions get the numbers 1..${N}`, async () => {
  const results = await parallel(N, (i) =>
    api('POST', `/api/travel-plans/${planId}/locations`, { name: `Place ${i}` }),
  );
  assert.equal(countStatus(results, 201), N);
  const orders = results.map((r) => r.body.visit_order).sort((a, b) => a - b);
  assert.deepEqual(orders, Array.from({ length: N }, (_, i) => i + 1));
});

test(`problem 3: ${N} parallel updates of one location - exactly one wins`, async () => {
  const created = await api('POST', `/api/travel-plans/${planId}/locations`, {
    name: 'Shared place',
  });
  const { id, version } = created.body;
  const results = await parallel(N, (i) =>
    api('PUT', `/api/locations/${id}`, { notes: `Note ${i}`, version }),
  );
  assert.equal(countStatus(results, 200), 1);
  assert.equal(countStatus(results, 409), N - 1);

  const saved = (await getPlan()).locations.find((l) => l.id === id);
  assert.equal(saved.version, version + 1);
  assert.equal(saved.notes, results.find((r) => r.status === 200).body.notes);
});

test('reordering in parallel with additions keeps the order unique', async () => {
  const { locations } = await getPlan();
  const results = await Promise.all([
    ...locations
      .slice(0, 20)
      .map((l, i) =>
        api('PUT', `/api/locations/${l.id}`, { visit_order: N - i, version: l.version }),
      ),
    ...Array.from({ length: 20 }, (_, i) =>
      api('POST', `/api/travel-plans/${planId}/locations`, { name: `Extra ${i}` }),
    ),
  ]);
  assert.equal(countStatus(results, 500), 0);
  const orders = (await getPlan()).locations.map((l) => l.visit_order);
  assert.equal(orders.length, locations.length + 20);
  assert.equal(new Set(orders).size, orders.length);
});

test('moving a location shifts its neighbours', async () => {
  const last = (await getPlan()).locations.at(-1);
  const { status, body } = await api('PUT', `/api/locations/${last.id}`, {
    visit_order: 1,
    version: last.version,
  });
  assert.equal(status, 200);
  assert.equal(body.visit_order, 1);
  const { locations } = await getPlan();
  assert.equal(locations[0].id, last.id);
  assert.equal(new Set(locations.map((l) => l.visit_order)).size, locations.length);
});

test('cached plan is never outdated after a change is confirmed', async () => {
  // Readers constantly refill the cache while one user edits the plan
  let editing = true;
  const readers = parallel(10, async () => {
    while (editing) await getPlan();
  });
  try {
    for (let i = 0; i < 100; i++) {
      const { version } = await getPlan();
      const saved = await api('PUT', `/api/travel-plans/${planId}`, {
        title: `Edit ${i}`,
        version,
      });
      assert.equal(saved.status, 200);
      assert.equal((await getPlan()).title, `Edit ${i}`);

      const added = await api('POST', `/api/travel-plans/${planId}/locations`, {
        name: `Cached ${i}`,
      });
      const has = async () => (await getPlan()).locations.some((l) => l.id === added.body.id);
      assert.equal(await has(), true);
      await api('DELETE', `/api/locations/${added.body.id}`);
      assert.equal(await has(), false);
    }
  } finally {
    editing = false;
    await readers;
  }
});
