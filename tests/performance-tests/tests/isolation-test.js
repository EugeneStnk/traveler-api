/**
 * ISOLATION TEST: як рівень ізоляції транзакцій впливає на продуктивність.
 *
 * На відміну від інших сценаріїв, користувачі одночасно змінюють одні й ті самі
 * SHARED_PLANS планів, тому їхні транзакції конфліктують. Близько 4 хвилин.
 * Рівень задає змінна DB_ISOLATION сервера. Кеш треба вимкнути (CACHE_SIZE=0),
 * щоб читання доходило до бази.
 */
import { ENDPOINTS } from '../config/endpoints.js';
import { makeRequest, thinkTime, trackPhases } from '../utils/api-client.js';
import { generateLocation } from '../utils/data-generator.js';
import { buildProfile, currentPhase, phaseThresholds, summarize } from '../utils/phases.js';

const SHARED_PLANS = 10;

const { stages, phases } = buildProfile([
  { target: 50, ramp: 10, hold: 60, phase: '50 VU' },
  { target: 100, ramp: 10, hold: 60, phase: '100 VU' },
  { target: 200, ramp: 10, hold: 60, phase: '200 VU' },
  { target: 0, ramp: 10 },
]);

export const options = {
  stages,
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
  thresholds: phaseThresholds(phases),
  userAgent: 'K6-isolation-test/1.0',
};

export function setup() {
  const ids = [];
  for (let i = 0; i < SHARED_PLANS; i++) {
    const response = makeRequest('POST', ENDPOINTS.TRAVEL_PLANS, { title: `Shared ${i}` }, 201);
    if (response.status !== 201) throw new Error('API не відповідає. Запустіть: npm start');
    ids.push(response.json().id);
  }
  return { ids };
}

export default function ({ ids }) {
  trackPhases(() => currentPhase(phases));
  const id = ids[Math.floor(Math.random() * ids.length)];
  const planUrl = ENDPOINTS.TRAVEL_PLAN_BY_ID(id);

  const added = makeRequest('POST', ENDPOINTS.LOCATIONS_FOR_PLAN(id), generateLocation(), 201, 'write');
  thinkTime(0.1, 0.3);

  const plan = makeRequest('GET', planUrl);
  if (plan.status === 200) {
    // 409 тут очікуваний: інший користувач міг змінити план раніше
    const change = { title: 'Shared', version: plan.json().version };
    makeRequest('PUT', planUrl, change, [200, 409], 'write');
  }
  thinkTime(0.1, 0.3);

  if (added.status === 201) {
    makeRequest('DELETE', ENDPOINTS.LOCATION_BY_ID(added.json().id), null, 204, 'write');
  }
  thinkTime(0.1, 0.3);
}

export function teardown({ ids }) {
  ids.forEach((id) => makeRequest('DELETE', ENDPOINTS.TRAVEL_PLAN_BY_ID(id), null, 204, 'write'));
}

export function handleSummary(data) {
  return summarize('isolation', phases, data);
}
