// Однакові запити до обох способів зберігання дають однакові відповіді, крім id і часу запису.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createDatabase, request, startApp, stopApps } from './lib.mjs';

const apps = [];
const ids = [[], []]; // id з відповідей: за порядком появи вони відповідають один одному
before(async () => {
  await Promise.all([createDatabase('same_relational'), createDatabase('same_jsonb', 'jsonb')]);
  apps.push(...(await Promise.all([startApp('same_relational', 'relational'), startApp('same_jsonb', 'jsonb')])));
});
after(stopApps);

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;
/** Замінює id номером, а час створення і зміни - позначкою; решта тексту лишається як є. */
function normalize(text, known) {
  return text
    .replace(UUID, (id) => {
      if (!known.includes(id)) known.push(id);
      return `#${known.indexOf(id)}`;
    })
    .replace(/"(created_at|updated_at|timestamp)":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"/g, '"$1":"time"');
}

/** path і body можуть містити #0, #1... - номери id, що вже були у відповідях. */
async function both(method, path, body) {
  const results = [];
  for (const i of [0, 1]) {
    const substitute = (text) => text.replace(/#(\d+)/g, (_, n) => ids[i][n]);
    const res = await request(apps[i], method, substitute(path), body && (typeof body === 'string' ? body : JSON.stringify(body)));
    results.push({ status: res.status, type: res.type, text: normalize(res.text, ids[i]), body: res.body });
  }
  const [a, b] = results.map(({ status, type, text }) => ({ status, type, text }));
  assert.deepEqual(b, a, `${method} ${path} ${JSON.stringify(body)}`);
  return results[0];
}
const number = (id) => `#${ids[0].indexOf(id)}`;
const newPlan = async (data) => number((await both('POST', '/travel-plans', data)).body.id);
const newLocation = async (plan, data) => number((await both('POST', `/travel-plans/${plan}/locations`, data)).body.id);

const TEXTS = ['Їжак із Ґрунту 🚆', `'";\\ -- %s $1 {"a":[1]}`, 'рядок\n\tдругий\u0001', '  пробіли  ', '\u00a0', 'x'.repeat(200)];
const MONEY = [0, 0.01, 1.1, 0.07, 1234.5, 99999999.99, null];
const DATES = ['0001-01-01', '2024-02-29', '9999-12-31', null];
const TIMES = ['2025-06-01T10:00:00Z', '2025-03-30T03:30:00+03:00', '2025-06-01T10:00:00.123456Z', '0001-01-01T00:00:00Z', '9999-12-31T23:59:59.999Z', '1969-12-31T23:59:59.5-11:30', null];
const DEGREES = [0, -0, 50.9077, 0.1234565, -0.0000004, 1e-7, 49.99999951, 90, -90, null];

test('плани: межі значень, порожні поля, спецсимволи', async () => {
  for (const text of TEXTS) await both('POST', '/travel-plans', { title: text, description: text });
  for (const budget of MONEY) await both('GET', `/travel-plans/${await newPlan({ title: 'm', budget })}`);
  for (const date of DATES) {
    const id = await newPlan({ title: 'd', start_date: date, end_date: date, currency: 'UAH', is_public: true });
    await both('GET', `/travel-plans/${id}`);
  }
  await both('GET', `/travel-plans/${await newPlan({ title: 'Empty', description: '' })}`);
});

test('локації: координати, час, гроші, порядок', async () => {
  const plan = await newPlan({ title: 'Locations' });
  for (const value of DEGREES) {
    const id = await newLocation(plan, { name: 'g', latitude: value, longitude: value });
    await both('PUT', `/locations/${id}`, { version: 1, latitude: value, longitude: value });
  }
  await newLocation(plan, { name: 'g', latitude: 1, longitude: 180 });
  for (const time of TIMES) await newLocation(plan, { name: 't', arrival_date: time, departure_date: time });
  for (const budget of MONEY) await newLocation(plan, { name: 'b', budget });
  for (const text of TEXTS) await newLocation(plan, { name: text, address: text, notes: text });
  await both('GET', `/travel-plans/${plan}`);
});

test('помилки: коди і тексти', async () => {
  const plan = await newPlan({ title: 'Errors', start_date: '2025-05-10', end_date: '2025-05-20' });
  const early = await both('POST', `/travel-plans/${plan}/locations`, { name: 'A', arrival_date: '2025-05-10T10:00:00Z', departure_date: '2025-05-10T12:00:00+03:00' });
  assert.equal(early.status, 400); // з урахуванням поясу від'їзд раніше за приїзд
  const id = await newLocation(plan, { name: 'A', arrival_date: '2025-05-10T10:00:00Z', departure_date: '2025-05-11T10:00:00Z' });
  const missing = '00000000-0000-4000-8000-000000000000';
  // Перше відхиляє перевірка запиту, друге бачить лише база: інша дата вже збережена
  assert.equal((await both('PUT', `/travel-plans/${plan}`, { version: 1, title: 'x', start_date: '2025-06-01' })).status, 400);
  assert.equal((await both('PUT', `/travel-plans/${plan}`, { version: 1, title: 'x', start_date: '2025-06-01', end_date: '2025-05-20' })).status, 400);
  assert.equal((await both('PUT', `/locations/${id}`, { version: 1, arrival_date: '2025-06-01T00:00:00Z' })).status, 400);
  assert.equal((await both('PUT', `/travel-plans/${plan}`, { version: 1, title: 'a\u0000b' })).status, 400);
  assert.equal((await both('POST', `/travel-plans/${plan}/locations`, { name: 'a\u0000b' })).status, 400);
  assert.equal((await both('PUT', `/travel-plans/${plan}`, { version: 7, title: 'x' })).status, 409);
  assert.equal((await both('PUT', `/locations/${id}`, { version: 7, name: 'x' })).status, 409);
  assert.equal((await both('PUT', `/locations/${id}`, { version: 7, visit_order: 1 })).status, 409);
  for (const path of [`/travel-plans/${missing}`, `/locations/${missing}`]) {
    for (const body of [{ version: 1, title: 'x' }, { version: 1, title: 'x', visit_order: 5 }]) assert.equal((await both('PUT', path, body)).status, 404);
    assert.equal((await both('DELETE', path)).status, 404);
  }
  assert.equal((await both('GET', `/travel-plans/${missing}`)).status, 404);
  assert.equal((await both('POST', `/travel-plans/${missing}/locations`, { name: 'x' })).status, 404);
  await both('POST', '/travel-plans', '{"title":');
  await both('POST', '/travel-plans', { title: ' ', budget: -1, currency: 'usd', start_date: '2025-02-30' });
  await both('PUT', `/travel-plans/${plan}`, { title: 'x' });
  await both('POST', `/travel-plans/${plan}/locations`, { name: 'x', latitude: 91, budget: 1.234 });
  await both('PUT', `/locations/${id}`, { version: 2147483648 });
  await both('PUT', `/travel-plans/${plan}`, { version: 2147483648, title: 'x' });
  await both('DELETE', '/locations/not-a-uuid');
  for (const time of ['0001-01-01T00:00:00+05:00', '9999-12-31T23:59:59-05:00']) {
    assert.equal((await both('POST', `/travel-plans/${plan}/locations`, { name: 'x', arrival_date: time })).status, 400);
  }
  assert.equal((await both('PUT', `/travel-plans/${plan}`, { version: 1, title: 'Лише назва' })).status, 200);
  await both('PUT', `/locations/${id}`, { version: 1 });
  await both('PUT', `/travel-plans/${plan}`, { version: 2, title: 'x', end_date: null, start_date: '2025-06-01', description: null });
  await both('GET', `/travel-plans/${plan}`);
});

test('600 випадкових змін: відповіді й стан однакові після кожної', async () => {
  let seed = 20261231;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const pick = (list) => list[random(list.length)];
  const plans = [];
  for (let i = 0; i < 4; i++) plans.push(await newPlan({ title: `Random ${i}` }));
  for (let i = 0; i < 600; i++) {
    const plan = pick(plans);
    const { body } = await both('GET', `/travel-plans/${plan}`);
    const location = body.locations.length > 0 ? pick(body.locations) : null;
    const dice = random(100);
    if (!location || dice < 30) await newLocation(plan, { name: pick(TEXTS.slice(0, 4)), latitude: pick(DEGREES), budget: pick(MONEY) });
    else if (dice < 60) {
      // Зайняте місце, вільне, те саме, далеко за кінцем; інколи застаріла версія
      const visit_order = pick([1, location.visit_order, 1 + random(12), 1 + random(12), 40 + random(5)]);
      await both('PUT', `/locations/${number(location.id)}`, { visit_order, version: location.version + (random(10) === 0 ? 1 : 0), ...(random(2) && { notes: pick(TEXTS) }) });
    } else if (dice < 72) await both('PUT', `/locations/${number(location.id)}`, { version: location.version, arrival_date: pick(TIMES), departure_date: pick(TIMES) });
    else if (dice < 85) await both('PUT', `/travel-plans/${plan}`, { version: body.version, title: pick(TEXTS.slice(0, 4)), budget: pick(MONEY), start_date: pick(DATES), end_date: pick(DATES) });
    else await both('DELETE', `/locations/${number(location.id)}`);
  }
  for (const plan of plans) await both('GET', `/travel-plans/${plan}`);
  await both('DELETE', `/travel-plans/${plans[0]}`);
  await both('GET', `/travel-plans/${plans[0]}`);
  await both('GET', '/travel-plans');
});
