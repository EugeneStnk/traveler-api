/**
 * Перевіряє, що базу видно лише тим, кому вона потрібна.
 * Контейнери мають бути запущені без docker-compose.dev.yml:
 *   node tests/replication/security.mjs
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../../', import.meta.url));
function compose(...args) {
  const { status, stdout, stderr, error } = spawnSync('docker', ['compose', ...args], { cwd, encoding: 'utf8' });
  if (error) throw error;
  return { ok: status === 0, out: stdout.trim(), err: stderr.trim() };
}
const inside = (service, script, ...args) => compose('exec', '-T', service, 'sh', '-c', script, ...args);

const services = compose('ps', '--services').out.split(/\r?\n/).sort();
const databases = services.filter((name) => name !== 'web');

console.log('\nПорти, відкриті на комп’ютері');
const ports = Object.fromEntries(
  services.map((name) => {
    const { NetworkSettings } = JSON.parse(
      spawnSync('docker', ['inspect', compose('ps', '-q', name).out], { encoding: 'utf8' }).stdout,
    )[0];
    const open = Object.entries(NetworkSettings.Ports).flatMap(([port, hosts]) =>
      (hosts ?? []).map((host) => `${host.HostIp}:${host.HostPort} -> ${port}`),
    );
    return [name, open.join(', ')];
  }),
);
console.table(Object.fromEntries(services.map((name) => [name, { порти: ports[name] || 'немає' }])));

console.log('Правила pg_hba.conf на db');
const rules = inside('db', `psql -X -q -A -t -F '|' -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "
  SELECT type, array_to_string(database, ','), array_to_string(user_name, ','), coalesce(address, '-'), auth_method
  FROM pg_hba_file_rules ORDER BY rule_number"`).out;
console.table(
  rules.split(/\r?\n/).map((line) => {
    const [type, database, user, address, method] = line.split('|');
    return { type, database, user, address, method };
  }),
);

const connect = (service) =>
  inside('web', `node -e "
    const s = require('net').connect({ host: process.argv[1], port: 5432, timeout: 3000 });
    s.on('connect', () => process.exit(0)).on('error', () => process.exit(1)).on('timeout', () => process.exit(1));
  " "$0"`, service).ok;
// Пароль бере з контейнера сама оболонка, тому в аргументах і на екрані його немає
const login = (user, password, database) =>
  inside('replica1', `PGPASSWORD="${password}" psql -X -w -h db -U "${user}" -d "${database}" -c 'SELECT 1'`);

const checks = [
  ['web бачить db', true, () => connect('db')],
  ...databases.filter((name) => name !== 'db').map((name) => [`web бачить ${name}`, false, () => connect(name)]),
  ['користувач реплікації входить до своєї бази', true, () => login('$REPLICATION_USER', '$REPLICATION_PASSWORD', '$POSTGRES_DB').ok],
  ['він же входить до бази postgres', false, () => login('$REPLICATION_USER', '$REPLICATION_PASSWORD', 'postgres').ok],
  ['вхід з неправильним паролем', false, () => login('$POSTGRES_USER', 'wrong', '$POSTGRES_DB').ok],
  ['вхід без пароля', false, () => login('$POSTGRES_USER', '', '$POSTGRES_DB').ok],
  ['користувач реплікації змінює дані', false, () =>
    inside('replica1', `PGPASSWORD="$REPLICATION_PASSWORD" psql -X -w -h db -U "$REPLICATION_USER" -d "$POSTGRES_DB" -c 'DELETE FROM travel_plans WHERE false'`).ok],
];
let failed = databases.some((name) => ports[name]);
console.log('Спроби підключення');
console.table(
  checks.map(([check, expected, attempt]) => {
    const allowed = attempt();
    failed ||= allowed !== expected;
    return { перевірка: check, результат: allowed ? 'дозволено' : 'заборонено', висновок: allowed === expected ? 'OK' : 'ПОМИЛКА' };
  }),
);
console.log(failed ? 'Є ПРОБЛЕМИ' : 'Зайвого доступу немає');
process.exitCode = failed ? 1 : 0;
