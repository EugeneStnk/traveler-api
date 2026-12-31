/**
 * Графіки docs/images/jsonb/*.svg зі збережених результатів reports/storage-db.json,
 * capacity-docker-storage-* і load-docker-storage-*. Нічого не вимірює.
 *   node storage-charts.mjs
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';

const read = (name) => JSON.parse(readFileSync(new URL(`reports/${name}`, import.meta.url), 'utf8'));
const out = new URL('../../docs/images/jsonb/', import.meta.url);
mkdirSync(out, { recursive: true });

const INK = '#191919';
const MUTED = '#666666';
const MODES = { relational: { name: 'таблиці', color: '#257de0' }, jsonb: { name: 'JSONB', color: '#f47230' } };
const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const number = (v) => (v >= 100 ? Math.round(v).toLocaleString('uk-UA') : v.toLocaleString('uk-UA', { maximumFractionDigits: v < 10 ? 2 : 1 }));
const text = (x, y, value, { size = 12, color = INK, anchor = 'start', weight = 400 } = {}) =>
  `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-size="${size}" fill="${color}" text-anchor="${anchor}" font-weight="${weight}">${String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</text>`;
/** Стовпчик із заокругленим верхом, що стоїть на осі. */
function bar(x, y, w, h, color) {
  const r = Math.min(4, h, w / 2);
  return `<path d="M${x} ${y + h}V${y + r}q0 ${-r} ${r} ${-r}h${w - 2 * r}q${r} 0 ${r} ${r}V${y + h}z" fill="${color}"/>`;
}
const legend = (x, y, items) => {
  let at = x;
  return items.map(({ name, color }) => {
    const item = `<rect x="${at}" y="${y - 10}" width="12" height="12" rx="2" fill="${color}"/>${text(at + 18, y, name)}`;
    at += 34 + name.length * 7.5;
    return item;
  }).join('');
};
const save = (name, width, height, title, subtitle, body, items = Object.values(MODES)) =>
  writeFileSync(new URL(`${name}.svg`, out), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="Segoe UI, Arial, sans-serif" role="img" aria-label="${title}">
<rect width="100%" height="100%" fill="#ffffff"/>${text(24, 32, title, { size: 17, weight: 600 })}${text(24, 52, subtitle, { color: MUTED })}${legend(24, 78, items)}${body}</svg>\n`);

/** Панель: групи по два стовпчики з підписаними медіанами, крапки - окремі повтори. */
function panel(x, y, width, height, title, groups) {
  const top = Math.max(...groups.flatMap((g) => Object.values(g.values).flat())) * 1.12;
  const scale = (v) => (v / top) * height;
  const step = width / groups.length;
  const w = Math.min(38, step / 2 - 8);
  let body = text(x, y - 12, title, { size: 13, weight: 600 });
  body += `<line x1="${x}" x2="${x + width}" y1="${y + height}" y2="${y + height}" stroke="#cccccc"/>`;
  groups.forEach((group, i) => {
    const center = x + step * (i + 0.5);
    Object.keys(MODES).forEach((mode, j) => {
      const list = [group.values[mode]].flat();
      const value = median(list);
      const left = center + (j ? 1 : -w - 1);
      body += bar(left, y + height - scale(value), w, scale(value), MODES[mode].color);
      if (list.length > 1) for (const v of list) body += `<circle cx="${left + w / 2}" cy="${y + height - scale(v)}" r="3" fill="${INK}" stroke="#ffffff" stroke-width="1.5"/>`;
      body += text(left + w / 2, y + height - scale(Math.max(...list)) - 7, number(value), { size: 11, anchor: 'middle' });
    });
    group.label.split('\n').forEach((line, k) => (body += text(center, y + height + 16 + k * 14, line, { size: 11, color: MUTED, anchor: 'middle' })));
  });
  return body;
}

// ---- База ----

const db = read('storage-db.json');
const SIZES = Object.keys(db.sizes).map(Number);
const OPERATIONS = { read: 'Прочитати план', list: 'Отримати список', add: 'Додати локацію', change: 'Змінити локацію', rename: 'Змінити назву плану' };
const tps = (size, operation, mode) => db.runs.filter((r) => r.size === size && r.operation === operation && r.mode === mode).map((r) => r.tps);
const both = (fn) => Object.fromEntries(Object.keys(MODES).map((mode) => [mode, fn(mode)]));

save('db-tps', 1080, 560, 'Швидкість операцій у базі, операцій за секунду', 'pgbench, 8 клієнтів. Стовпчик - медіана, крапки - 3 повтори. Вісь у кожної операції своя. Підпис - локацій у плані (для списку - планів)',
  Object.entries(OPERATIONS).map(([op, title], i) =>
    panel(24 + (i % 3) * 356, 130 + Math.floor(i / 3) * 225, 320, 145, title, SIZES.map((size) => ({ label: op === 'list' ? `${number(db.sizes[size])} планів` : String(size), values: both((mode) => tps(size, op, mode)) })))).join(''));

save('wal', 1080, 330, 'Обсяг WAL на одну операцію запису, КіБ', 'full_page_writes=off, щоб результат не залежав від контрольних точок. Вісь у кожної панелі своя',
  SIZES.map((size, i) => panel(24 + i * 356, 130, 320, 140, `${size} локацій у плані`, ['add', 'change', 'rename'].map((op) => ({
    label: OPERATIONS[op].toLowerCase(), values: both((mode) => db.wal.find((w) => w.size === size && w.operation === op && w.mode === mode).walPerOperation / 1024),
  })))).join(''));

const PARTS = { heap: { name: 'рядки', color: '#257de0' }, indexes: { name: 'індекси', color: '#f47230' }, toast: { name: 'TOAST', color: '#00b894' } };
{
  const MiB = (size, mode, part) => db.tables[size][mode].reduce((sum, t) => sum + t[part], 0) / 1024 ** 2;
  const total = (size, mode) => Object.keys(PARTS).reduce((sum, part) => sum + MiB(size, mode, part), 0);
  const top = Math.max(...SIZES.flatMap((s) => Object.keys(MODES).map((m) => total(s, m))));
  let body = '';
  SIZES.forEach((size, i) => {
    const y = 110 + i * 92;
    body += text(24, y + 8, `${number(db.sizes[size])} планів по ${size} локацій`, { size: 13, weight: 600 });
    Object.keys(MODES).forEach((mode, j) => {
      let x = 110;
      const at = y + 18 + j * 28;
      body += text(102, at + 15, MODES[mode].name, { color: MUTED, anchor: 'end' });
      for (const [part, { color }] of Object.entries(PARTS)) {
        const w = (MiB(size, mode, part) / top) * 720;
        if (w < 1) continue;
        body += `<rect x="${x}" y="${at}" width="${Math.max(1, w - 2)}" height="20" fill="${color}"/>`;
        if (w > 44) body += text(x + w / 2 - 1, at + 14, number(MiB(size, mode, part)), { size: 11, color: part === 'indexes' || part === 'toast' ? INK : '#ffffff', anchor: 'middle' });
        x += w;
      }
      body += text(x + 6, at + 15, `${number(total(size, mode))} МіБ`, { weight: 600 });
    });
  });
  save('size', 940, 400, 'Розмір на диску одразу після заповнення, МіБ', 'Однакові дані. Для JSONB - після drop-old', body, Object.values(PARTS));
}

{
  const colors = { 'to-jsonb': { name: 'у JSONB', color: MODES.jsonb.color }, 'to-relational': { name: 'назад у таблиці', color: MODES.relational.color } };
  const groups = db.migration.map(({ plans, locations, times }) => ({
    label: `${number(plans)} планів\n${number(locations)} локацій`,
    values: { jsonb: times['to-jsonb'].map((t) => t / 1000), relational: times['to-relational'].map((t) => t / 1000) },
  }));
  save('migration', 900, 340, 'Час міграції, с', 'Увесь цей час запис заблоковано. Стовпчик - медіана, крапки - 3 повтори. Разом зі звіркою вмісту', panel(24, 120, 850, 165, '', groups), Object.values(colors).reverse());
}

// ---- Застосунок ----

const files = (pattern) => readdirSync(new URL('reports/', import.meta.url)).filter((f) => pattern.test(f)).map(read);
const capacity = both((mode) => files(new RegExp(`^capacity-docker-storage-${mode}-\\d-summary\\.json$`)));
save('capacity', 1080, 330, 'k6 capacity: запитів за секунду, 64 користувачі без пауз', `Стовпчик - медіана, крапки - запуски (таблиці - ${capacity.relational.length}, JSONB - ${capacity.jsonb.length}). Вісь у кожної операції своя`,
  capacity.relational[0].map(({ phase }, i) => panel(24 + i * 356, 130, 320, 150, phase[0].toUpperCase() + phase.slice(1), [{ label: ['3 локації у плані', '200 планів', 'створити, змінити, видалити план'][i], values: both((mode) => capacity[mode].map((run) => run[i].rps)) }])).join(''));

{
  const load = both((mode) => read(`load-docker-storage-${mode}-summary.json`));
  const [x, y, width, height] = [60, 110, 740, 210];
  const top = 20;
  const px = (users) => x + (users / 1000) * width;
  const py = (ms) => y + height - (ms / top) * height;
  let body = '';
  for (const tick of [0, 5, 10, 15, 20]) body += `<line x1="${x}" x2="${x + width}" y1="${py(tick)}" y2="${py(tick)}" stroke="${tick ? '#e8e8e8' : '#cccccc'}"/>${text(x - 8, py(tick) + 4, tick, { size: 11, color: MUTED, anchor: 'end' })}`;
  for (const { users } of load.jsonb) body += text(px(users), y + height + 18, users, { size: 11, color: MUTED, anchor: 'middle' });
  body += text(x + width / 2, y + height + 38, 'користувачів', { size: 11, color: MUTED, anchor: 'middle' });
  Object.entries(MODES).forEach(([mode, { color, name }]) => {
    const points = load[mode].map((p) => [px(p.users), py(p.p95)]);
    body += `<polyline points="${points.map((p) => p.map((v) => v.toFixed(1)).join(',')).join(' ')}" fill="none" stroke="${color}" stroke-width="2"/>`;
    for (const [cx, cy] of points) body += `<circle cx="${cx}" cy="${cy}" r="4.5" fill="${color}" stroke="#ffffff" stroke-width="2"/>`;
    const last = load[mode].at(-1).p95;
    body += text(points.at(-1)[0] + 12, points.at(-1)[1] + (mode === 'jsonb' ? 10 : 0), `${name}: ${number(last)}`);
  });
  save('load', 940, 380, 'k6 load: p95 часу відповіді, мс', 'Одна база, CACHE_SIZE=0, по одному запуску на режим: невеликі відмінності можуть бути випадковими', body);
}
