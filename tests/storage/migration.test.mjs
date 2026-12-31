// Міграція: туди, зміни через API, назад; збої; позначка в базі.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createDatabase, migrate, migrateOk, readAll, request, sql, startApp, stopApps, withDb } from './lib.mjs';

after(stopApps);

/** Дані з краю дозволених значень. Частину API створити не може, тому вони йдуть напряму. */
async function seed(database, app) {
  const post = async (path, body) => {
    const res = await request(app, 'POST', path, body);
    assert.equal(res.status, 201, res.text);
    return res.body;
  };
  await post('/travel-plans', { title: 'Без локацій' });
  const full = await post('/travel-plans', {
    title: `Їжак 🚆 '";\\ {"a": [1]}`, description: 'рядок\n\tдругий $1 %s \u0001', start_date: '0001-01-01', end_date: '9999-12-31', budget: 99999999.99, currency: 'UAH', is_public: true,
  });
  await post('/travel-plans', { title: 'x'.repeat(200), description: '', start_date: '2024-02-29', budget: 0 });
  for (const location of [
    { name: 'Лише назва' },
    { name: ' Ґ ', address: '', notes: '"\\"', latitude: 90, longitude: -180, budget: 0.01 },
    { name: 'Межі', latitude: -89.999999, longitude: 179.999999, budget: 99999999.99, arrival_date: '0001-01-01T00:00:00Z', departure_date: '9999-12-31T23:59:59.999999Z' },
    { name: 'Час', arrival_date: '2025-03-30T03:30:00.123456+03:00', departure_date: '2025-03-30T03:30:00.123456+03:00' },
  ]) await post(`/travel-plans/${full.id}/locations`, location);
  // Пропуск у нумерації, NULL там, де API його не дає, велика версія, багато локацій
  await sql(database, `INSERT INTO travel_plans (title, currency, is_public, version, created_at, updated_at)
    VALUES ('NULL', NULL, NULL, 2147483647, '1999-12-31 23:59:59.999999+00', '2001-01-01 00:00:00.000001+00')`);
  await sql(database, `WITH p AS (INSERT INTO travel_plans (title) VALUES ('Велика') RETURNING id)
    INSERT INTO locations (travel_plan_id, name, visit_order, latitude, notes)
    SELECT id, 'Місце ' || n, n * 3, n / 7.0, repeat('нотатка ', 10) FROM p, generate_series(1, 500) n`);
  await sql(database, `INSERT INTO travel_plans (title, budget, updated_at) SELECT 'Plan ' || n, n / 3.0, now() - n * interval '1 day' FROM generate_series(1, 300) n`);
  return full;
}

const ROWS = `SELECT (SELECT json_agg(p ORDER BY id) FROM travel_plans p)::text AS plans,
                     (SELECT json_agg(l ORDER BY id) FROM locations l)::text AS locations`;

test('туди, зміни через API, назад: нічого не втрачено', async () => {
  await createDatabase('round');
  let app = await startApp('round', 'relational');
  const full = await seed('round', app);
  const before = await readAll(app);
  const rows = await sql('round', ROWS);
  await app.stop();

  await migrateOk('round', 'to-jsonb');
  assert.deepEqual(await sql('round', ROWS), rows); // стара копія на місці
  app = await startApp('round', 'jsonb');
  assert.deepEqual(await readAll(app), before);

  // Зміни в режимі JSONB: усі види запису
  const send = async (method, path, body, status = 200) => {
    const res = await request(app, method, path, body);
    assert.equal(res.status, status, res.text);
    return res.body;
  };
  const [first, second, third] = before.plans.find(({ id }) => id === full.id).locations;
  await send('PUT', `/travel-plans/${full.id}`, { version: 1, title: 'Змінено в JSONB', budget: 0.07 });
  await send('PUT', `/locations/${third.id}`, { version: 1, visit_order: 1, notes: 'перше' });
  await send('DELETE', `/locations/${second.id}`, null, 204);
  await send('PUT', `/locations/${first.id}`, { version: 2, latitude: 0.1234565 });
  await send('POST', `/travel-plans/${full.id}/locations`, { name: 'Додано в JSONB', arrival_date: '2025-01-01T00:00:00.5Z' }, 201);
  const created = await send('POST', '/travel-plans', { title: 'Створено в JSONB' }, 201);
  await send('POST', `/travel-plans/${created.id}/locations`, { name: 'Суми' }, 201);
  await send('DELETE', `/travel-plans/${before.plans.find(({ title }) => title === 'Без локацій').id}`, null, 204);
  const changed = await readAll(app);
  assert.notDeepEqual(changed, before);
  await app.stop();

  await migrateOk('round', 'to-relational');
  app = await startApp('round', 'relational');
  assert.deepEqual(await readAll(app), changed);
  // Таблиці працюють далі: наступний номер, тригери, обмеження
  const { visit_order: next } = await send('POST', `/travel-plans/${full.id}/locations`, { name: 'Після повернення' }, 201);
  assert.equal(next, 5 + 1);
  await app.stop();

  // Ще раз туди: стара копія документів замінюється, а не доповнюється
  await migrateOk('round', 'to-jsonb');
  app = await startApp('round', 'jsonb');
  const again = await readAll(app);
  assert.equal(again.plans.length, changed.plans.length);
  await app.stop();

  // Стару копію видаляє лише окрема команда, після неї повернення теж працює
  assert.match(await migrateOk('round', 'drop-old'), /old copy is dropped/);
  assert.equal((await sql('round', "SELECT to_regclass('travel_plans') AS t"))[0].t, null);
  assert.match((await migrate('round', 'drop-old')).output, /There is no old copy/);
  await migrateOk('round', 'to-relational');
  await migrateOk('round', 'drop-old');
  assert.equal((await sql('round', "SELECT to_regclass('travel_plan_documents') AS t"))[0].t, null);
  app = await startApp('round', 'relational');
  assert.deepEqual(await readAll(app), again);
  await app.stop();
  await migrateOk('round', 'to-jsonb');
});

/** Структура і вміст: таблиці, представлення, тригери, позначка, рядки. */
const snapshot = (database) =>
  withDb(database, async (db) => {
    const one = async (text) => (await db.query(text)).rows;
    const tables = await one("SELECT relname, relkind, relfilenode FROM pg_class WHERE relnamespace = 'public'::regnamespace ORDER BY 1");
    const triggers = await one('SELECT tgrelid::regclass::text, tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2');
    const contents = {};
    for (const { relname } of tables.filter(({ relkind }) => relkind === 'r')) contents[relname] = await one(`SELECT md5(string_agg(t::text, ',' ORDER BY t::text)) FROM ${relname} t`);
    return { tables, triggers, contents };
  });

async function assertUnchanged(database, command, message) {
  const start = await snapshot(database);
  const { code, output } = await migrate(database, command);
  assert.equal(code, 1);
  assert.match(output, /Nothing is changed/);
  assert.match(output, message);
  assert.deepEqual(await snapshot(database), start);
}

test('помилка або розбіжність посередині нічого не змінює', async () => {
  await createDatabase('broken');
  await sql('broken', "INSERT INTO travel_plans (title) SELECT 'Plan ' || n FROM generate_series(1, 100) n");
  await sql('broken', "INSERT INTO locations (travel_plan_id, name) SELECT id, 'L' FROM travel_plans, generate_series(1, 3)");
  // Час до нашої ери в документ точно не записати: помилка вже після перенесення частини рядків
  await sql('broken', "UPDATE locations SET arrival_date = '0044-03-15 BC' WHERE id = (SELECT max(id::text)::uuid FROM locations)");
  await assertUnchanged('broken', 'to-jsonb', /locations differ after the migration/);
  await sql('broken', 'UPDATE locations SET arrival_date = NULL');
  await migrateOk('broken', 'to-jsonb');

  // Непомітне псування: кількість рядків та сама, а вміст інший
  const spoil = (table, change) => sql('broken', `CREATE FUNCTION spoil() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${change} RETURN NEW; END $$;
    CREATE TRIGGER zz_spoil BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION spoil()`);
  await spoil('locations', "IF NEW.visit_order = 2 THEN NEW.notes := 'зіпсовано'; END IF;");
  await assertUnchanged('broken', 'to-relational', /plans differ after the migration: 100 rows/);
  await sql('broken', 'DROP FUNCTION spoil CASCADE');
  await migrateOk('broken', 'to-relational');
  await spoil('travel_plan_documents', "NEW.document := NEW.document || '{\"budget\": 1}';");
  await assertUnchanged('broken', 'to-jsonb', /plans differ after the migration: 200 rows/);
});

test('застосунок з іншим STORAGE не стартує і пояснює причину', async () => {
  await createDatabase('marker');
  const early = await startApp('marker', 'jsonb');
  assert.equal(early.code, 1);
  assert.match(early.output, /STORAGE=jsonb, but the database "marker" keeps its data as relational/);
  assert.match(early.output, /npm run storage -- to-jsonb/);

  // Застосунок, що працював під час міграції, далі не читає і не пише стару копію
  const old = await startApp('marker', 'relational');
  const plan = (await request(old, 'POST', '/travel-plans', { title: 'Old' })).body;
  await migrateOk('marker', 'to-jsonb');
  assert.equal((await request(old, 'GET', `/travel-plans/${plan.id}`)).status, 503);
  assert.equal((await request(old, 'PUT', `/travel-plans/${plan.id}`, { title: 'Lost', version: 1 })).status, 503);
  assert.equal((await fetch(`${old.host}/health`)).status, 503);
  await assert.rejects(sql('marker', "UPDATE travel_plans SET title = 'x'"), /old copy/);
  await assert.rejects(sql('marker', 'TRUNCATE locations'), /old copy/);

  const late = await startApp('marker', 'relational');
  assert.equal(late.code, 1);
  assert.match(late.output, /Set STORAGE=jsonb/);
  assert.match((await migrate('marker', 'to-jsonb')).output, /already jsonb/);
  assert.match(await migrateOk('marker', 'status'), /jsonb/);
});

test('запис під час міграції чекає: підтверджені плани не губляться', async () => {
  await createDatabase('busy');
  await sql('busy', "INSERT INTO travel_plans (title, description) SELECT 'Plan', repeat('x', 500) FROM generate_series(1, 20000)");
  const app = await startApp('busy', 'relational');
  const confirmed = [];
  let writing = true;
  const writers = Array.from({ length: 10 }, async () => {
    while (writing) {
      const { status, body } = await request(app, 'POST', '/travel-plans', { title: 'Під час міграції' });
      if (status === 201) confirmed.push(body.id);
      else assert.ok([500, 503].includes(status), String(status));
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await migrateOk('busy', 'to-jsonb');
  writing = false;
  await Promise.all(writers);
  assert.ok(confirmed.length > 0);
  const [{ count }] = await sql('busy', 'SELECT count(*)::int FROM travel_plan_documents WHERE id = ANY($1)', [confirmed]);
  assert.equal(count, confirmed.length);
});

test('правила в базі: неправильний документ не записати навіть повз застосунок', async () => {
  await createDatabase('rules', 'jsonb');
  const insert = (document, locations = []) =>
    sql('rules', 'INSERT INTO travel_plan_documents (id, document, locations) VALUES (gen_random_uuid(), $1, $2)', [JSON.stringify(document), JSON.stringify(locations)]);
  const plan = { title: 'ok', currency: 'USD', is_public: false };
  const id = '00000000-0000-4000-8000-000000000001';
  const place = { id, name: 'ok', visit_order: 1, version: 1 };
  await insert(plan, [place]);
  for (const bad of [
    {}, { title: null }, { ...plan, title: '  ' }, { ...plan, title: 5 }, { ...plan, title: 'x'.repeat(201) }, { ...plan, currency: 'US' },
    { ...plan, is_public: 'так' }, { ...plan, budget: -1 }, { ...plan, budget: 1e8 }, { ...plan, start_date: '2025-02-02', end_date: '2025-02-01' },
  ]) await assert.rejects(insert(bad), { code: '23514' }, JSON.stringify(bad));
  for (const bad of [
    { name: ' ' }, { name: null }, { name: 'x'.repeat(201) }, { version: 0 }, { version: null }, { latitude: 90.1 }, { longitude: -181 }, { budget: -0.01 }, { visit_order: 0 },
    { visit_order: null }, { id: null }, { arrival_date: '2025-01-02T00:00:00.000000Z', departure_date: '2025-01-01T00:00:00.000000Z' },
  ]) await assert.rejects(insert(plan, [{ ...place, ...bad }]), { code: '23514' }, JSON.stringify(bad));
  await assert.rejects(insert(plan, [place, { ...place, name: 'той самий номер' }]), { constraint: 'check_location_order' });
  await assert.rejects(insert(plan, { a: 1 }), { code: '23514' });
});
