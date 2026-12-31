/**
 * CAPACITY TEST: скільки запитів за секунду витримує система.
 *
 * У load користувачі роблять паузи, тому кількість запитів задає сам тест. Тут пауз немає:
 * 64 користувачі надсилають наступний запит одразу після відповіді, і швидкість обмежує
 * найповільніша частина системи. Читання плану, список і запис вимірюються окремо, по
 * 30 секунд з перервою 10 секунд. Разом близько 2 хвилин.
 */
import { sleep } from 'k6';
import { ENDPOINTS } from '../config/endpoints.js';
import { makeRequest, trackPhases } from '../utils/api-client.js';
import { generateLocation, generateTravelPlan } from '../utils/data-generator.js';
import { phaseThresholds, summarize } from '../utils/phases.js';

const USERS = 64;
const DURATION = 30;
const BREAK = 10;
const PLANS = 200; // стільки планів повертає GET списку

const phases = ['читання плану', 'список', 'запис'].map((name, i) => {
  const from = i * (DURATION + BREAK);
  return { id: `p${i}`, name, users: USERS, from, to: from + DURATION };
});
const scenario = (exec, { from }) => ({
  executor: 'constant-vus',
  exec,
  vus: USERS,
  duration: `${DURATION}s`,
  startTime: `${from}s`,
  gracefulStop: '5s',
});

export const options = {
  scenarios: {
    read: scenario('read', phases[0]),
    list: scenario('list', phases[1]),
    write: scenario('write', phases[2]),
  },
  setupTimeout: '2m',
  teardownTimeout: '2m',
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
  thresholds: { http_req_failed: ['rate<0.01'], ...phaseThresholds(phases) },
  userAgent: 'K6-capacity-test/1.0',
};

export function setup() {
  const ids = [];
  for (let i = 0; i < PLANS; i++) {
    const { id } = makeRequest('POST', ENDPOINTS.TRAVEL_PLANS, generateTravelPlan(), 201, 'write').json();
    for (let j = 0; j < 3; j++) {
      makeRequest('POST', ENDPOINTS.LOCATIONS_FOR_PLAN(id), generateLocation(), 201, 'write');
    }
    ids.push(id);
  }
  sleep(3); // база встигає завершити фонову роботу після заповнення
  return { ids, startedAt: Date.now() };
}

export function read({ ids }) {
  trackPhases(() => phases[0].id);
  makeRequest('GET', ENDPOINTS.TRAVEL_PLAN_BY_ID(ids[Math.floor(Math.random() * ids.length)]));
}

export function list() {
  trackPhases(() => phases[1].id);
  makeRequest('GET', ENDPOINTS.TRAVEL_PLANS);
}

/** Створити, змінити, видалити: розмір бази не змінюється. */
export function write() {
  trackPhases(() => phases[2].id);
  const created = makeRequest('POST', ENDPOINTS.TRAVEL_PLANS, generateTravelPlan(), 201, 'write');
  if (created.status !== 201) return;
  const { id, version } = created.json();
  const url = ENDPOINTS.TRAVEL_PLAN_BY_ID(id);
  makeRequest('PUT', url, { title: 'Updated', version }, 200, 'write');
  makeRequest('DELETE', url, null, 204, 'write');
}

export function teardown({ ids }) {
  ids.forEach((id) => makeRequest('DELETE', ENDPOINTS.TRAVEL_PLAN_BY_ID(id), null, 204, 'write'));
}

export function handleSummary(data) {
  return summarize('capacity', phases, data);
}
