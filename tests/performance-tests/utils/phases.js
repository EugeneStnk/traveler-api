/**
 * Поділ тесту на етапи. k6 показує підсумок лише за весь тест, а для звіту треба
 * знати, що було на кожному рівні навантаження. Тому кожен запит отримує тег phase,
 * а handleSummary() складає з цих тегів таблицю.
 */
import exec from 'k6/execution';
import { textSummary } from 'https://jslib.k6.io/k6-summary/0.1.0/index.js';

const LIMITS = { p95: 500, failed: 0.01 }; // межі з DEFAULT_THRESHOLDS шаблону

/**
 * @param {Array} steps - [{ target, ramp, hold, phase }], час у секундах.
 *   ramp - перехід до target користувачів, hold - утримання.
 *   phase - назва етапу; windows - поділ утримання на частини для таблиці.
 */
export function buildProfile(steps) {
  const stages = [];
  const phases = [];
  let time = 0;
  for (const { target, ramp, hold = 0, phase, windows } of steps) {
    stages.push({ duration: `${ramp}s`, target });
    time += ramp;
    if (hold > 0) stages.push({ duration: `${hold}s`, target });
    const parts = windows ?? (phase ? [{ name: phase, from: 0, to: hold }] : []);
    for (const { name, from, to } of parts) {
      const id = `p${phases.length}`; // короткий ASCII-тег, назва лише для таблиці
      phases.push({ id, name, users: target, from: time + from, to: time + to });
    }
    time += hold;
  }
  return { stages, phases };
}

export function phaseThresholds(phases) {
  const thresholds = {};
  // Умови завжди істинні: k6 рахує метрики за тегом, лише якщо для них є поріг
  for (const { id } of phases) {
    thresholds[`http_req_duration{phase:${id}}`] = ['max>=0'];
    thresholds[`http_req_duration{phase:${id},type:read}`] = ['max>=0'];
    thresholds[`http_req_duration{phase:${id},type:write}`] = ['max>=0'];
    thresholds[`http_req_failed{phase:${id}}`] = ['rate>=0'];
    thresholds[`http_reqs{phase:${id}}`] = ['count>=0'];
  }
  return thresholds;
}

/** Позначає наступні запити поточним етапом. Викликати перед кожним запитом. */
export function currentPhase(phases) {
  const seconds = (Date.now() - exec.scenario.startTime) / 1000;
  const phase = phases.find(({ from, to }) => seconds >= from && seconds < to);
  return phase ? phase.id : 'ramp';
}

export function summarize(defaultName, phases, data) {
  const testName = __ENV.RESULT || defaultName; // RESULT задає run.bat
  const rows = phases.map((phase) => {
    const { id, name, users, from, to } = phase;
    const duration = data.metrics[`http_req_duration{phase:${id}}`]?.values ?? {};
    // Реплікація впливає лише на запис, тому його показано окремо
    const byType = (type) => data.metrics[`http_req_duration{phase:${id},type:${type}}`]?.values ?? {};
    const requests = data.metrics[`http_reqs{phase:${id}}`]?.values.count ?? 0;
    const failed = data.metrics[`http_req_failed{phase:${id}}`]?.values.rate ?? 0;
    return {
      phase: name,
      users,
      requests,
      rps: requests / (to - from),
      avg: duration.avg ?? 0,
      p95: duration['p(95)'] ?? 0,
      p99: duration['p(99)'] ?? 0,
      max: duration.max ?? 0,
      // Час етапу на годиннику, якщо setup() повернув startedAt
      ...(data.setup_data?.startedAt && {
        startedAt: data.setup_data.startedAt + from * 1000,
        finishedAt: data.setup_data.startedAt + to * 1000,
      }),
      readAvg: byType('read').avg ?? 0,
      readP95: byType('read')['p(95)'] ?? 0,
      writeAvg: byType('write').avg ?? 0,
      writeP95: byType('write')['p(95)'] ?? 0,
      failed,
      ok: requests > 0 && (duration['p(95)'] ?? 0) < LIMITS.p95 && failed < LIMITS.failed,
    };
  });

  // Стандартний підсумок k6 без допоміжних метрик етапів
  const metrics = Object.fromEntries(
    Object.entries(data.metrics).filter(([key]) => !key.includes('{phase:')),
  );
  const table = formatTable(rows);
  const standard = (colors) =>
    textSummary({ ...data, metrics }, { indent: ' ', enableColors: colors });
  return {
    stdout: `${standard(true)}\n${table}\n`,
    [`reports/${testName}-summary.txt`]: `${standard(false)}\n${table}\n`,
    [`reports/${testName}-summary.json`]: `${JSON.stringify(rows, null, 2)}\n`,
  };
}

function formatTable(rows) {
  const ms = (value) => value.toFixed(1);
  const header = ['Етап', 'VU', 'Запитів', 'Запитів/с', 'avg, мс', 'p95, мс', 'p99, мс', 'max, мс', 'p95 читання', 'p95 запису', 'Помилки', 'У межах'];
  const body = rows.map((r) => [
    r.phase, String(r.users), String(r.requests), r.rps.toFixed(0),
    ms(r.avg), ms(r.p95), ms(r.p99), ms(r.max), ms(r.readP95), ms(r.writeP95),
    `${(r.failed * 100).toFixed(2)}%`, r.ok ? 'так' : 'НІ',
  ]);
  const widths = header.map((_, i) => Math.max(...[header, ...body].map((row) => row[i].length)));
  const line = (row) =>
    ' ' + row.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]) : cell.padStart(widths[i]))).join('  ');
  return [
    '',
    ` Результати за етапами (межі: p95 < ${LIMITS.p95} мс, помилки < ${LIMITS.failed * 100}%)`,
    line(header),
    ' ' + '-'.repeat(line(header).length - 1),
    ...body.map(line),
  ].join('\n');
}
