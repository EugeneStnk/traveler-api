/**
 * Запускає k6-тест для застосунку в контейнерах і паралельно записує docker stats.
 *
 *   node docker-bench.mjs <тест> [мітка]
 *   node docker-bench.mjs load           -> reports/load-docker-*.{txt,json,html}
 *   node docker-bench.mjs load limited   -> reports/load-docker-limited-*
 *
 * Кожен тест починається з чистої бази в окремому проєкті Compose, тому дані
 * основного стеку (docker compose up) не змінюються. Порт 4567 має бути вільним.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const TESTS = ['smoke', 'load', 'stress', 'spike', 'endurance'];
const [test, label] = process.argv.slice(2);
if (!TESTS.includes(test) || (label && !/^[\w-]+$/.test(label))) {
  console.error(`Використання: node docker-bench.mjs <${TESTS.join('|')}> [мітка]`);
  process.exit(1);
}

const here = fileURLToPath(new URL('.', import.meta.url));
const root = fileURLToPath(new URL('../../', import.meta.url));
const result = `${test}-docker${label ? `-${label}` : ''}`;
const SERVICES = ['web', 'db'];
const env = { ...process.env, COMPOSE_PROJECT_NAME: 'traveler-bench' };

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

function summarize(samples) {
  const stat = (values) => ({
    avg: Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(1)),
    max: Number(Math.max(...values).toFixed(1)),
  });
  return Object.fromEntries(
    SERVICES.map((service) => [
      service,
      {
        cpuPercent: stat(samples.map((s) => s[service].cpu)),
        memoryMiB: stat(samples.map((s) => s[service].memory)),
      },
    ]),
  );
}

let k6Code = 1;
try {
  docker('compose', 'down', '--volumes');
  docker('compose', 'up', '--build', '--detach', '--wait');

  const started = Date.now();
  const samples = [];
  let running = true;
  const watching = (async () => {
    while (running) {
      const sample = await sampleStats(started).catch(() => null);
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
  }
} finally {
  docker('compose', 'down', '--volumes');
}
process.exitCode = k6Code; // 99 - перевищено поріг k6
