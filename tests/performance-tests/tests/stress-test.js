/**
 * STRESS TEST: межа системи та відновлення після перевантаження.
 *
 * Навантаження зростає до MAX_VUS користувачів (типово 3000), потім падає до 100.
 * Порогів за швидкістю немає: мета тесту саме вийти за межі. Близько 12 хвилин.
 * Якщо межі не досягнуто: k6 run -e MAX_VUS=5000 tests/stress-test.js
 */
import { buildProfile, currentPhase, phaseThresholds, summarize } from '../utils/phases.js';
import { trackPhases } from '../utils/api-client.js';
import { removeSeedPlans, seedPlans, userSession } from '../utils/user-session.js';

const { stages, phases } = buildProfile([
  ...[0.25, 0.4, 0.55, 0.7, 0.85, 1].map((share) => {
    const target = Math.round(Number(__ENV.MAX_VUS || 3000) * share);
    return { target, ramp: 30, hold: 60, phase: `${target} VU` };
  }),
  { target: 100, ramp: 20, hold: 120, phase: 'відновлення' },
  { target: 0, ramp: 10 },
]);

export const options = {
  stages,
  setupTimeout: '2m',
  teardownTimeout: '2m',
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
  thresholds: {
    // лише допоміжні пороги етапів
    ...phaseThresholds(phases),
  },
  userAgent: 'K6-stress-test/1.0',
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
  return summarize('stress', phases, data);
}
