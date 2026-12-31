// Copies the structure of a database with pg_dump. The rights are restored separately:
// the role of the application gets them only when the data is complete.
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { admin } from './lib.js';

const run = promisify(execFile);
const env = { ...process.env, PGPASSWORD: admin.password, PGCONNECT_TIMEOUT: '5' };
const target = ({ host, port }, database) => [
  '--host', host, '--port', String(port), '--username', admin.user, '--dbname', database,
]; // prettier-ignore

/** Creates all objects on the target and returns the SQL that grants the rights. */
export async function copySchema(source, destination, database) {
  const dir = await mkdtemp(path.join(tmpdir(), 'shard-'));
  try {
    const dump = path.join(dir, 'schema.dump');
    const rights = path.join(dir, 'rights.list');
    await run(
      'pg_dump',
      [
        ...target(source, database),
        '--schema-only', '--format=custom', '--no-publications', '--no-subscriptions',
        '--file', dump,
      ],
      { env },
    ); // prettier-ignore
    await run(
      'pg_restore',
      [
        ...target(destination, database),
        '--no-privileges', '--single-transaction', '--exit-on-error', dump,
      ],
      { env },
    ); // prettier-ignore

    const { stdout: contents } = await run('pg_restore', ['--list', dump]);
    const acl = contents.split('\n').filter((line) => /^\d+; \d+ \d+ (DEFAULT )?ACL /.test(line));
    await writeFile(rights, `${acl.join('\n')}\n`);
    const { stdout: sql } = await run('pg_restore', ['--use-list', rights, '--file=-', dump]);
    return sql.replace(/^\\.*$/gm, ''); // \restrict is a command of psql, not SQL
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
