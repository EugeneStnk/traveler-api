/**
 * Тести зберігання: PostgreSQL в окремому контейнері без тому, застосунок - на цьому комп'ютері.
 *   npm run test:storage
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const NAME = 'traveler-storage-test';
const root = fileURLToPath(new URL('../../', import.meta.url));
const password = randomBytes(18).toString('hex');
const docker = (...args) => {
  const { status, stdout, stderr } = spawnSync('docker', args, { encoding: 'utf8', env: { ...process.env, POSTGRES_PASSWORD: password } });
  if (status !== 0) throw new Error(`docker ${args[0]}: ${stderr}`);
  return stdout.trim();
};
const remove = () => spawnSync('docker', ['rm', '--force', '--volumes', NAME], { stdio: 'ignore' });

/** Вивід паралельних перевірок збирається і друкується разом. */
const run = (label, args, env) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (output += data));
    child.on('close', (code) => {
      console.log(`\n===== ${label} =====\n${output}`);
      resolve(code === 0);
    });
  });

remove();
let ok = false;
try {
  docker('run', '--detach', '--name', NAME, '--env', 'POSTGRES_PASSWORD', '--tmpfs', '/var/lib/postgresql/data',
    '--publish', '127.0.0.1::5432', 'postgres:17-alpine', '-c', 'max_connections=300', '-c', 'fsync=off');
  while (spawnSync('docker', ['exec', NAME, 'pg_isready', '-h', '127.0.0.1'], { stdio: 'ignore' }).status !== 0);
  const PG_URL = `postgres://postgres:${password}@${docker('port', NAME, '5432').split('\n')[0]}`;
  const suite = (name, FIRST_PORT) => run(name, ['--test', `tests/storage/${name}.test.mjs`], { PG_URL, FIRST_PORT });
  const results = await Promise.all([
    suite('same-answers', 4600),
    suite('migration', 4620),
    suite('api', 4640),
  ]);
  ok = results.every(Boolean);
} catch (err) {
  console.error(err.message);
} finally {
  remove();
}
console.log(ok ? 'Тести зберігання: усі пройдено' : 'Тести зберігання: Є ПОМИЛКИ');
process.exitCode = ok ? 0 : 1;
