/**
 * LOAD TEST: як система працює під очікуваним навантаженням.
 *
 * Кількість користувачів зростає сходинками до 1000 (вимога лабораторної роботи 1).
 * Кожна сходинка триває 2 хвилини. Разом близько 13 хвилин.
 */
import { buildProfile, currentPhase, phaseThresholds, summarize } from '../utils/phases.js';
import { trackPhases } from '../utils/api-client.js';
import { removeSeedPlans, seedPlans, userSession } from '../utils/user-session.js';

const { stages, phases } = buildProfile([
  { target: 100, ramp: 30, hold: 120, phase: '100 VU' },
  { target: 250, ramp: 30, hold: 120, phase: '250 VU' },
  { target: 500, ramp: 30, hold: 120, phase: '500 VU' },
  { target: 750, ramp: 30, hold: 120, phase: '750 VU' },
  { target: 1000, ramp: 30, hold: 120, phase: '1000 VU' },
  { target: 0, ramp: 30 },
]);

export const options = {
  stages,
  setupTimeout: '2m',
  teardownTimeout: '2m',
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
  thresholds: {
    http_req_duration: ['p(95)<500'],
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    ...phaseThresholds(phases),
  },
  userAgent: 'K6-load-test/1.0',
};

export function setup() {
  return seedPlans();
}

export default function (data) {
  trackPhases(() => currentPhase(phases));
  userSession(data);
}

export function teardown(data) {
  removeSeedPlans(data);
}

export function handleSummary(data) {
  return summarize('load', phases, data);
}
