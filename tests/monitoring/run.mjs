/**
 * Тести моніторингу в окремих проєктах Compose traveler-monitoring-single і
 * traveler-monitoring-sharded: власні томи, порти і випадкові паролі.
 *   npm run test:monitoring
 *   npm run test:monitoring -- --mode=sharded     лише один режим
 *   npm run test:monitoring -- --storage=jsonb    після міграції на JSONB
 *   npm run test:monitoring -- --keep             не видаляти контейнери після тестів
 *   npm run test:monitoring -- --outage=3         замість тестів тричі зупинити базу, виміряти
 *                                                 час сповіщення і зберегти знімок
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { root } from './lib.mjs';

const MODES = {
  single: { base: 'docker-compose.yml', monitoring: 'docker-compose.monitoring.yml', ports: [4580, 9190, 3100] },
  sharded: { base: 'docker-compose.sharded.yml', monitoring: 'docker-compose.monitoring.sharded.yml', ports: [4581, 9191, 3101] },
};
const { values } = parseArgs({ options: { mode: { type: 'string' }, keep: { type: 'boolean' }, outage: { type: 'string' }, storage: { type: 'string' } } });
const modes = values.mode ? [values.mode] : Object.keys(MODES);
if (!modes.every((mode) => MODES[mode])) throw new Error(`--mode=${Object.keys(MODES).join('|')}`);

function run(command, args, env) {
  const { status, error } = spawnSync(command, args, { cwd: root, env, stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) throw new Error(`${command} ${args.join(' ')}: код ${status}`);
}

function promtool(...args) {
  const files = `${root}monitoring/prometheus`.replaceAll('\\', '/');
  run('docker', ['run', '--rm', '-v', `${files}:/etc/prometheus:ro`, '-w', '/etc/prometheus', '--entrypoint', 'promtool', 'prom/prometheus:v3.17.0', ...args], process.env);
}

function testMode(mode) {
  const { base, monitoring, ports } = MODES[mode];
  const password = () => randomBytes(18).toString('hex');
  const env = {
    ...process.env,
    MODE: mode,
    COMPOSE_PROJECT_NAME: `traveler-monitoring-${mode}`,
    COMPOSE_PATH_SEPARATOR: ',',
    COMPOSE_FILE: `${base},${monitoring}`,
    COMPOSE_PROFILES: '',
    DB_NAME: 'traveler',
    DB_USER: 'traveler',
    DB_PASSWORD: password(),
    APP_DB_USER: 'app',
    APP_DB_PASSWORD: password(),
    REPLICATION_USER: 'repuser',
    REPLICATION_PASSWORD: password(),
    MONITORING_DB_USER: 'monitoring',
    MONITORING_DB_PASSWORD: password(),
    GRAFANA_ADMIN_PASSWORD: password(),
    MONITORING_TARGETS: 'single',
    CACHE_SIZE: '1000',
    STORAGE: 'relational',
    DB_POOL_SIZE: '20',
    SHARD_POOL_SIZE: '5',
    APP_PORT: ports[0],
    PROMETHEUS_PORT: ports[1],
    GRAFANA_PORT: ports[2],
  };
  const compose = (...args) => run('docker', ['compose', '--progress', 'quiet', ...args], env);
  console.log(`\n===== Моніторинг: ${mode} =====`);
  try {
    compose('down', '--volumes');
    // Спершу стек без моніторингу: роль експортера має з'явитися на вже наявних томах
    run('docker', ['compose', '--progress', 'quiet', '-f', base, 'up', '--build', '--detach', '--wait'], env);
    if (values.storage === 'jsonb') {
      run(process.execPath, mode === 'sharded' ? ['scripts/shard.js', 'storage', 'to-jsonb'] : ['scripts/storage/docker.js', 'to-jsonb'], env);
      env.STORAGE = 'jsonb';
    }
    compose('up', '--detach', '--wait');
    compose('run', '--rm', '--no-deps', 'monitoring-init'); // повторний запуск нічого не змінює
    if (values.outage) {
      const server = mode === 'sharded' ? 'postgres_01' : 'db';
      run(process.execPath, ['tests/monitoring/outage.mjs', server, values.outage, `${mode === 'sharded' ? 'sharding' : 'single'}-`], env);
    } else run(process.execPath, ['--test', '--test-reporter=spec', 'tests/monitoring/monitoring.test.mjs'], env);
  } catch (err) {
    if (process.env.CI) compose('logs', '--tail', '40');
    throw err;
  } finally {
    if (!values.keep) compose('down', '--volumes');
  }
}

promtool('check', 'config', 'prometheus.yml');
promtool('check', 'rules', '--lint=all', '--lint-fatal', 'rules.yml');
promtool('test', 'rules', 'rules.test.yml');
modes.forEach(testMode);
console.log(values.outage ? '\nДослід завершено' : '\nТести моніторингу: усі пройдено');
