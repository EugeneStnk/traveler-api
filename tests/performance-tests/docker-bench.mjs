/**
 * Запускає k6-тест для застосунку в контейнерах і паралельно записує docker stats.
 *
 *   node docker-bench.mjs <тест> [мітка] [--replication=none|logical|physical|sync]
 *   node docker-bench.mjs load                          -> reports/load-docker-*.{txt,json,html}
 *   node docker-bench.mjs load limited                  -> reports/load-docker-limited-*
 *   node docker-bench.mjs load --replication=physical   -> reports/load-docker-physical-*
 *
 * Без --replication працює лише головна база, інакше - вона та одна репліка.
 *
 * Кожен тест починається з чистої бази в окремому проєкті Compose, тому дані
 * основного стеку (docker compose up) не змінюються. Порт 4567 має бути вільним.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const TESTS = ['smoke', 'load', 'stress', 'spike', 'endurance'];
const MODES = {
  none: { files: ['docker-compose.yml'], env: { DB_WAL_LEVEL: 'replica' } }, // як у звичайного PostgreSQL
  logical: { files: ['docker-compose.yml'] },
  physical: { files: ['docker-compose.yml', 'docker-compose.physical.yml'] },
  sync: { files: ['docker-compose.yml', 'docker-compose.physical.yml', 'docker-compose.sync.yml'] },
};
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { replication: { type: 'string' } },
});
const mode = MODES[values.replication ?? 'none'];
const [test, label = values.replication] = positionals;
if (!TESTS.includes(test) || !mode || (label && !/^[\w-]+$/.test(label))) {
  console.error(
    `Використання: node docker-bench.mjs <${TESTS.join('|')}> [мітка] [--replication=${Object.keys(MODES).join('|')}]`,
  );
  process.exit(1);
}

const here = fileURLToPath(new URL('.', import.meta.url));
const root = fileURLToPath(new URL('../../', import.meta.url));
const result = `${test}-docker${label ? `-${label}` : ''}`;
const replicated = (values.replication ?? 'none') !== 'none';
const SERVICES = ['web', 'db', ...(replicated ? ['replica1'] : [])];
const env = {
  ...process.env,
  ...mode.env,
  COMPOSE_PROJECT_NAME: 'traveler-bench',
  COMPOSE_PATH_SEPARATOR: ',',
  COMPOSE_FILE: mode.files.join(','),
};

function docker(...args) {
  const { status, error } = spawnSync('docker', args, { cwd: root, env, stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) throw new Error(`docker ${args.join(' ')}: код ${status}`);
}

const UNITS = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 };
function toMiB(text) {
  const [, number, unit] = text.trim().match(/^([\d.]+)\s*(\w+)$/);
  return (number * UNITS[unit]) / UNITS.MiB;
}

const run = promisify(execFile);
async function sampleStats(started) {
  const { stdout } = await run('docker', ['stats', '--no-stream', '--format', '{{json .}}'], { env });
  const rows = stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const sample = { second: Math.round((Date.now() - started) / 1000) };
  for (const service of SERVICES) {
    const row = rows.find((r) => r.Name === `traveler-bench-${service}-1`);
    if (!row) return null; // контейнер перезапускається
    // 100% CPU - одне повністю завантажене ядро
    sample[service] = { cpu: parseFloat(row.CPUPerc), memory: toMiB(row.MemUsage.split('/')[0]) };
  }
  return sample;
}

/** На скільки репліка відстає від головної бази: обсяг журналу і час. */
async function sampleLag() {
  const query = `SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn),
    coalesce(extract(epoch FROM replay_lag) * 1000, 0) FROM pg_stat_replication WHERE application_name = 'replica1'`;
  const psql = 'psql -X -q -A -t -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$0"';
  const { stdout } = await run('docker', ['compose', 'exec', '-T', 'db', 'sh', '-c', psql, query], { cwd: root, env });
  if (!stdout.trim()) return null; // репліка ще не під'єдналася
  const [bytes, ms] = stdout.trim().split('|').map(Number);
  return { kib: bytes / 1024, ms };
}

function summarize(samples) {
  const stat = (values) => ({
    avg: Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(1)),
    max: Number(Math.max(...values).toFixed(1)),
  });
  const lags = samples.map((s) => s.lag).filter(Boolean);
  const summary = Object.fromEntries(
    SERVICES.map((service) => [
      service,
      {
        cpuPercent: stat(samples.map((s) => s[service].cpu)),
        memoryMiB: stat(samples.map((s) => s[service].memory)),
      },
    ]),
  );
  if (lags.length > 0) summary.lag = { kib: stat(lags.map((l) => l.kib)), ms: stat(lags.map((l) => l.ms)) };
  return summary;
}

let k6Code = 1;
try {
  docker('compose', 'down', '--volumes');
  docker('compose', 'up', '--build', '--detach', '--wait', ...SERVICES);

  const started = Date.now();
  const samples = [];
  let running = true;
  const watching = (async () => {
    while (running) {
      const sample = await sampleStats(started).catch(() => null);
      if (sample && replicated) sample.lag = await sampleLag().catch(() => null);
      if (sample && running) samples.push(sample);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  })();

  k6Code = await new Promise((resolve, reject) => {
    const k6 = spawn('k6', ['run', `tests/${test}-test.js`], {
      cwd: here,
      stdio: 'inherit',
      env: {
        ...process.env,
        RESULT: result,
        K6_WEB_DASHBOARD: 'true',
        K6_WEB_DASHBOARD_EXPORT: `reports/${result}-report.html`,
        ...(test === 'smoke' && { K6_WEB_DASHBOARD_PERIOD: '1s' }),
        ...(test === 'spike' && { K6_WEB_DASHBOARD_PERIOD: '2s' }),
      },
    });
    k6.on('error', reject);
    k6.on('close', resolve);
  });
  running = false;
  await watching;

  docker('compose', 'ps');
  if (samples.length > 0) {
    const summary = summarize(samples);
    writeFileSync(`${here}reports/${result}-stats.json`, `${JSON.stringify({ summary, samples })}\n`);
    console.log('\nСпоживання ресурсів за час тесту (docker stats, 100% CPU = одне ядро)');
    console.table(
      Object.fromEntries(
        SERVICES.map((service) => {
          const { cpuPercent, memoryMiB } = summary[service];
          return [
            service,
            {
              'CPU avg, %': cpuPercent.avg,
              'CPU max, %': cpuPercent.max,
              'RAM avg, MiB': memoryMiB.avg,
              'RAM max, MiB': memoryMiB.max,
            },
          ];
        }),
      ),
    );
    if (summary.lag) {
      const { kib, ms } = summary.lag;
      console.log(`Відставання репліки: у середньому ${ms.avg} мс (${kib.avg} КіБ), найбільше ${ms.max} мс (${kib.max} КіБ)`);
    }
  }
  // Після навантаження на репліці мають бути ті самі дані
  if (replicated) {
    const { status } = spawnSync(process.execPath, ['tests/replication/check.mjs', '--brief'], { cwd: root, env, stdio: 'inherit' });
    if (status !== 0) throw new Error('Дані на репліці відрізняються від головної бази');
  }
} finally {
  docker('compose', 'down', '--volumes');
}
process.exitCode = k6Code; // 99 - перевищено поріг k6
