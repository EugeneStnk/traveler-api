/**
 * SPIKE TEST: раптовий сплеск зі 100 до SPIKE_VUS користувачів за 10 секунд.
 *
 * Час відновлення видно за етапами після сплеску: перший, що вкладається в межі.
 * Типово SPIKE_VUS = 2000. Близько 5 хвилин.
 */
import { buildProfile, currentPhase, phaseThresholds, summarize } from '../utils/phases.js';
import { trackPhases } from '../utils/api-client.js';
import { removeSeedPlans, seedPlans, userSession } from '../utils/user-session.js';

const { stages, phases } = buildProfile([
  { target: 100, ramp: 20, hold: 60, phase: 'до сплеску' },
  { target: Number(__ENV.SPIKE_VUS || 2000), ramp: 10, hold: 60, phase: 'сплеск' },
  {
    target: 100,
    ramp: 10,
    hold: 120,
    windows: [
      { name: 'після 0-10 с', from: 0, to: 10 },
      { name: 'після 10-20 с', from: 10, to: 20 },
      { name: 'після 20-30 с', from: 20, to: 30 },
      { name: 'після 30-60 с', from: 30, to: 60 },
      { name: 'після 60-120 с', from: 60, to: 120 },
    ],
  },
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
  userAgent: 'K6-spike-test/1.0',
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
  return summarize('spike', phases, data);
}
