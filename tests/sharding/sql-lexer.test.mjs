// Пошук COMMIT і ROLLBACK у файлі: слово може бути частиною рядка, коментаря чи функції.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { findTransactionCommands } from '../../scripts/sharding/sql-lexer.js';

const REJECTED = [
  'SELECT 1; COMMIT;',
  'rollback',
  '/**/Commit',
  'BEGIN; SELECT 1',
  'ROLLBACK AND CHAIN',
  "COMMIT PREPARED 'x'",
  "PREPARE TRANSACTION 'x'",
  'DO $x$ BEGIN; $$ ; END $x$; END;',
  "SELECT '\\'; COMMIT; --'", // у звичайному рядку \ не є спеціальним символом
  'CREATE FUNCTION f() RETURNS int BEGIN ATOMIC SELECT CASE WHEN true THEN 1 END; END; COMMIT',
];
const ALLOWED = [
  "SELECT 'COMMIT; ROLLBACK'",
  '-- COMMIT;\nSELECT 1',
  '/* a /* COMMIT; */ ; COMMIT; */ SELECT 1',
  'DO $$ BEGIN PERFORM 1; END $$;',
  "SELECT E'\\'; COMMIT; --'",
  'SELECT 1 AS "; COMMIT;"',
  'SAVEPOINT a; ROLLBACK TO a; ROLLBACK WORK TO SAVEPOINT a; RELEASE a',
  'PREPARE q AS SELECT 1',
  'CREATE FUNCTION f() RETURNS int BEGIN ATOMIC SELECT 1; END; SELECT 2',
  'CREATE RULE r AS ON INSERT TO t DO (SELECT 1; SELECT 2)',
];

test('команди керування транзакцією знайдено', () => {
  for (const sql of REJECTED) assert.equal(findTransactionCommands(sql).length, 1, sql);
});
test('дозволений SQL не відхилено', async () => {
  const schema = await readFile(new URL('../../db/migrations/001_schema.sql', import.meta.url), 'utf8');
  for (const sql of [...ALLOWED, schema]) assert.deepEqual(findTransactionCommands(sql), [], sql);
});
