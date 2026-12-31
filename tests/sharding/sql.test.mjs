// shard:sql: сценарій виконано в усіх 16 базах або в жодній.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { JSONB, KEYS, PLAN_TABLE, api, createPlanIn, docker, container, exec, readMap, root, shard, shardOk, sql, traces } from './lib.mjs';

let map;
before(async () => {
  map = await readMap();
});
after(() => shard(['sql', 'cleanup.sql'], { input: 'DROP TABLE IF EXISTS probe, probe2;' }));

/** Скільки баз відповідають умові. */
async function countWhere(condition) {
  const rows = await Promise.all(
    KEYS.map((key) => sql(map[key].host, map[key].database, `SELECT (${condition}) AS yes`)),
  );
  return rows.filter(([row]) => row.yes).length;
}
const tables = (name) => countWhere(`to_regclass('${name}') IS NOT NULL`);
const runSql = (input, options) => shard(['sql', 'test.sql'], { input, ...options });

test('npm run shard:sql створює таблицю в 16 базах, і вона доступна ролі app', async () => {
  // Повний шлях, як у користувача: файл на комп'ютері, а не stdin контейнера
  const dir = mkdtempSync(path.join(tmpdir(), 'shard-sql-'));
  try {
    const file = path.join(dir, 'probe.sql');
    writeFileSync(file, "CREATE TABLE probe (id serial PRIMARY KEY, note text);\nINSERT INTO probe (note) VALUES ('COMMIT;');\n");
    const result = spawnSync(process.execPath, ['scripts/shard.js', 'sql', file], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /done in 16 databases/);
  } finally {
    rmSync(dir, { recursive: true });
  }
  assert.equal(await tables('probe'), 16);
  await Promise.all(
    KEYS.map(async (key) => {
      const { host, database } = map[key];
      await exec(host, database, "INSERT INTO probe (note) VALUES ('app'); UPDATE probe SET note = 'b' WHERE id = 2; DELETE FROM probe WHERE id = 2", 'app');
      assert.equal((await sql(host, database, 'SELECT * FROM probe', 'app')).length, 1);
    }),
  );
});

test('помилка в одній базі скасовує зміни в усіх', async () => {
  // Обмеження порушує лише план, що лежить у db_7
  const plan = await createPlanIn('7', 'Only in db_7');
  const { code, output } = await runSql(
    `CREATE TABLE probe2 (id int); ALTER TABLE ${PLAN_TABLE} ADD CONSTRAINT probe
     CHECK (${JSONB ? "document ->> 'title'" : 'title'} <> 'Only in db_7');`,
  );
  assert.equal(code, 1);
  assert.match(output, /Failed in 1 of 16 databases[^]*db_7: .*violated/);
  assert.equal(await tables('probe2'), 0);
  assert.equal(await countWhere("EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'probe')"), 0);
  assert.deepEqual(await traces(), []);
  await api('DELETE', `/travel-plans/${plan.id}`);
});

test('збій PREPARE в одній базі скасовує вже підготовлені транзакції', async () => {
  const { code } = await runSql('CREATE TABLE probe2 (id int);', { failpoint: 'error:sql-prepare' });
  assert.equal(code, 1);
  assert.equal(await tables('probe2'), 0);
  assert.deepEqual(await traces(), []);
});

test('файл із COMMIT або ROLLBACK відхилено без змін', async () => {
  for (const command of ['COMMIT', 'ROLLBACK', 'END', "PREPARE TRANSACTION 'x'"]) {
    const { code, output } = await runSql(`CREATE TABLE probe2 (id int);\n${command};`);
    assert.equal(code, 1);
    assert.match(output, /test\.sql:2: \w+ is not allowed/);
  }
  // У блоці DO команду відхиляє сам PostgreSQL
  assert.equal((await runSql('CREATE TABLE probe2 (id int); DO $$ BEGIN COMMIT; END $$;')).code, 1);
  assert.equal(await tables('probe2'), 0);
});

test('процес зупинено до рішення: shard:tx скасовує підготовлені транзакції', async () => {
  const crashed = await runSql('CREATE TABLE probe2 (id int);', { failpoint: 'sql-prepared' });
  assert.equal(crashed.code, 137);
  assert.equal((await traces()).length, 16);
  assert.match((await runSql('SELECT 1')).output, /16 prepared transactions are left/);
  assert.match(await shardOk('tx', 'list'), /rollback/);
  await shardOk('tx', 'resolve');
  assert.deepEqual(await traces(), []);
  assert.equal(await tables('probe2'), 0);
});

test('процес зупинено між комітами: shard:tx завершує їх у решті баз', async () => {
  const crashed = await runSql('CREATE TABLE probe2 (id int);', { failpoint: 'sql-half-committed' });
  assert.equal(crashed.code, 137);
  assert.equal(await tables('probe2'), 8);
  assert.match(await shardOk('tx', 'list'), /'commit'/);
  await shardOk('tx', 'resolve');
  assert.equal(await tables('probe2'), 16);
  assert.deepEqual(await traces(), []);
});

test('shard:sql і shard:move не працюють одночасно', async () => {
  // Блокування утримує інший сеанс, як це робила б запущена команда
  const holder = docker(
    ...['exec', container('postgres_00'), 'psql', '-U', 'traveler', '-d', 'postgres'],
    ...['-c', 'SELECT pg_advisory_lock(5160016), pg_sleep(4)'],
  );
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const results = await Promise.all([runSql('SELECT 1'), shard(['move', 'db_5', 'postgres_02'])]);
  for (const { code, output } of results) {
    assert.equal(code, 1);
    assert.match(output, /Another shard command is running/);
  }
  await holder;
});
