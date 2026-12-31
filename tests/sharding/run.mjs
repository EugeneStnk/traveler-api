/**
 * Тести секціонування в окремому проєкті Compose traveler-sharded-test: власні томи,
 * випадкові паролі та копія mapping.json, тому основний стек і файли проєкту не змінюються.
 *   npm run test:sharding
 *   npm run test:sharding -- --only=move,registry
 *   npm run test:sharding -- --only=load --rows=20000
 *   npm run test:sharding -- --storage=jsonb   ті самі тести після міграції на JSONB
 *   npm run test:sharding -- --keep     не видаляти контейнери після тестів
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { PROJECT, TOOLS, root } from './lib.mjs';

const { values } = parseArgs({
  options: { only: { type: 'string' }, rows: { type: 'string' }, keep: { type: 'boolean' }, storage: { type: 'string' } },
});
const only = values.only?.split(',');
const wanted = (name) => !only || only.includes(name);
const config = mkdtempSync(path.join(tmpdir(), 'shard-config-'));
chmodSync(config, 0o755); // у Linux папку має прочитати й користувач контейнера
copyFileSync(path.join(root, 'config/sharding/mapping.json'), path.join(config, 'mapping.json'));

const password = () => randomBytes(18).toString('hex');
const [port, port2] = [process.env.APP_PORT ?? '4570', process.env.APP2_PORT ?? '4571'];
const env = {
  ...process.env,
  COMPOSE_PROJECT_NAME: PROJECT,
  COMPOSE_FILE: 'docker-compose.sharded.yml',
  COMPOSE_PROFILES: 'two-web',
  DB_USER: 'traveler',
  DB_PASSWORD: password(),
  APP_DB_USER: 'app',
  APP_DB_PASSWORD: password(),
  REPLICATION_USER: 'repuser',
  REPLICATION_PASSWORD: password(),
  SHARD_CONFIG_DIR: config,
  CACHE_SIZE: '0', // екземпляри застосунку не бачать кешу одне одного
  APP_PORT: port,
  APP2_PORT: port2,
  TEST_HOST: `http://127.0.0.1:${port}`,
  TEST_HOST2: `http://127.0.0.1:${port2}`,
  MOVE_ROWS: values.rows ?? '0',
  STORAGE: 'relational',
};

/** Запускає команду; з label вивід збирається і друкується разом. */
function run(command, args, { extra, label, quiet, allowFailure } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env: { ...env, ...extra },
      stdio: label ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    let output = '';
    child.stdout?.on('data', (data) => (output += data));
    child.stderr?.on('data', (data) => (output += data));
    child.on('error', reject);
    child.on('close', (code) => {
      if (label && !quiet) console.log(`\n===== ${label} =====\n${output}`);
      if (code === 0 || allowFailure) resolve();
      else reject(new Error(`${label ?? [command, ...args].join(' ')}: код ${code}`));
    });
  });
}
const compose = (...args) => run('docker', ['compose', '--progress', 'quiet', ...args]);
const node = (label, ...args) => run(process.execPath, args, { label });
const suite = (name) => node(name, '--test', `tests/sharding/${name}.test.mjs`);

/** Тести, спільні для режиму з однією базою; hurl викликаємо напряму, щоб змінити адресу. */
const functional = (mode) =>
  Promise.all([
    run(process.execPath, ['node_modules/@orangeopensource/hurl/hurl.js', '--test', '--variable', `host=${env.TEST_HOST}`, '--variable', 'timeout=5000', 'tests/'], { label: `hurl, ${mode}` }),
    run(process.execPath, ['--test', 'tests/concurrency.test.js'], { label: `concurrency, ${mode}`, extra: { TEST_HOST: env.TEST_HOST2 } }),
  ]);

const removeTools = () => run('docker', ['rm', '--force', TOOLS], { label: 'tools', quiet: true, allowFailure: true });

let failed = true;
try {
  await removeTools();
  await compose('down', '--volumes');
  await compose('up', '--build', '--detach', '--wait');
  const user = process.getuid ? ['--user', `${process.getuid()}:${process.getgid()}`] : [];
  await compose('run', '--detach', '--name', TOOLS, ...user, 'tools', 'sleep', 'infinity');
  if (values.storage === 'jsonb') {
    await run('docker', ['exec', TOOLS, 'node', 'scripts/sharding/cli.js', 'storage', 'to-jsonb']);
    env.STORAGE = 'jsonb';
    await compose('up', '--detach', '--wait', '--no-deps', 'web', 'web2');
  }
  if (wanted('storage')) await suite('storage');

  if (wanted('functional')) await Promise.all([functional('реєстр'), suite('sql-lexer')]);
  // По черзі: команди shard:* не працюють одночасно, а registry зупиняє сервер
  for (const name of ['placement', 'sql', 'move', 'registry']) {
    if (wanted(name)) await suite(name);
  }
  if (wanted('load')) await node('перенесення під навантаженням', 'tests/sharding/move-load.mjs');
  if (wanted('file')) {
    // Той самий стек, але застосунок читає mapping.json
    await run('docker', ['compose', '--progress', 'quiet', 'up', '--detach', '--wait', '--no-deps', 'web', 'web2'], { extra: { SHARD_MAP: 'file' } });
    await functional('mapping.json');
    await node('перенесення під навантаженням, mapping.json', 'tests/sharding/move-load.mjs');
  }
  failed = false;
} catch (err) {
  console.error(`\n${err.message}`);
  await compose('logs', '--tail', '40', 'web', 'web2', 'init').catch(() => {});
} finally {
  if (values.keep) {
    console.log(`Контейнери ${PROJECT} не видалено, mapping.json: ${config}`);
  } else {
    await removeTools();
    await compose('down', '--volumes').catch((err) => console.error(err.message));
    rmSync(config, { recursive: true, force: true });
  }
}
console.log(failed ? '\nТести секціонування: Є ПОМИЛКИ' : '\nТести секціонування: усі пройдено');
process.exitCode = failed ? 1 : 0;
