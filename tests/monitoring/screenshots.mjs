/**
 * Знімки дашбордів Grafana і сторінок Prometheus у прихованому Chrome або Edge з окремим
 * тимчасовим профілем. Стек має бути запущено, пароль - у GRAFANA_ADMIN_PASSWORD.
 *   node tests/monitoring/screenshots.mjs <префікс> <сторінки> [від, мс] [до, мс]
 *   node tests/monitoring/screenshots.mjs single- overview,databases,targets,alerts
 * Знімки: docs/images/monitoring/<префікс><сторінка>.png. Інший браузер: змінна BROWSER.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DASHBOARDS, GRAFANA, PROMETHEUS, grafanaAuth, root, sleep, waitFor } from './lib.mjs';

const BROWSERS = [
  process.env.BROWSER,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

function pageOf(name, from, to) {
  const dashboard = DASHBOARDS.find((d) => d.uid === `traveler-${name}`);
  if (!dashboard) return { url: `${PROMETHEUS}/${name}`, height: 1000 };
  // Висота, за якої видно всі панелі: рядок сітки Grafana - 38 пікселів
  const rows = Math.max(...dashboard.panels.map(({ gridPos }) => gridPos.y + gridPos.h));
  const range = `from=${from}&to=${to}&timezone=browser`;
  return { url: `${GRAFANA}/d/${dashboard.uid}?${range}&refresh=&kiosk&theme=light`, height: rows * 38 + 90, grafana: true };
}

export async function capture(prefix, names, from = 'now-15m', to = 'now') {
  const browser = BROWSERS.find((file) => file && existsSync(file));
  if (!browser) throw new Error('Не знайдено Chrome або Edge, вкажіть шлях у BROWSER');
  const folder = `${root}docs/images/monitoring/`;
  mkdirSync(folder, { recursive: true });
  const profile = mkdtempSync(path.join(tmpdir(), 'traveler-browser-'));
  const child = spawn(browser, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--hide-scrollbars', '--lang=uk', 'about:blank',
  ], { stdio: 'ignore' });
  const exited = new Promise((resolve) => child.on('close', resolve));
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    const port = await waitFor('браузер', () => existsSync(portFile) && readFileSync(portFile, 'utf8').split('\n')[0]);
    for (const name of names) {
      const { url, height, grafana } = pageOf(name, from, to);
      const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
      const send = await openSession(target.webSocketDebuggerUrl);
      await send('Emulation.setDeviceMetricsOverride', { width: 1600, height, deviceScaleFactor: 1, mobile: false });
      if (grafana) {
        await send('Network.enable');
        await send('Network.setExtraHTTPHeaders', { headers: { Authorization: grafanaAuth() } });
      }
      await send('Page.navigate', { url });
      const evaluate = async (expression) => (await send('Runtime.evaluate', { expression })).result.value;
      await waitFor(name, () =>
        evaluate(grafana
          ? `document.querySelectorAll('section[data-testid*="Panel header"]').length > 5 && !document.querySelector('[aria-label="Panel loading bar"]')`
          : `document.body.innerText.includes('${name === 'alerts' ? 'DatabaseDown' : 'exporter-'}')`));
      if (name === 'alerts') {
        // Розгорнути сповіщення, які спрацювали
        await evaluate(`document.querySelectorAll('button[aria-expanded="false"]').forEach((b) => /firing/i.test(b.innerText) && b.click())`);
      }
      await sleep(4000); // графіки домальовуються
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(`${folder}${prefix}${name}.png`, Buffer.from(data, 'base64'));
      console.log(`docs/images/monitoring/${prefix}${name}.png`);
      await send('Page.close');
    }
  } finally {
    child.kill();
    await exited;
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

/** Команди протоколу Chrome DevTools через WebSocket, вбудований у Node.js. */
async function openSession(address) {
  const socket = new WebSocket(address);
  const waiting = new Map();
  let id = 0;
  socket.onmessage = ({ data }) => {
    const { id: answered, result, error } = JSON.parse(data);
    const request = waiting.get(answered);
    waiting.delete(answered);
    if (error) request?.reject(new Error(error.message));
    else request?.resolve(result);
  };
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('Немає зв’язку з браузером'));
  });
  return (method, params = {}) =>
    new Promise((resolve, reject) => {
      waiting.set(++id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [prefix, names, from, to] = process.argv.slice(2);
  await capture(prefix, names.split(','), from, to);
}
