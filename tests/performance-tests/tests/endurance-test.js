/**
 * ENDURANCE TEST: стабільність під помірним навантаженням протягом 30 хвилин.
 *
 * 200 користувачів, підсумок за кожні 5 хвилин. Якщо p95 чи помилки зростають
 * від інтервалу до інтервалу, продуктивність деградує. Близько 32 хвилин.
 */
import { buildProfile, currentPhase, phaseThresholds, summarize } from '../utils/phases.js';
import { trackPhases } from '../utils/api-client.js';
import { removeSeedPlans, seedPlans, userSession } from '../utils/user-session.js';

const { stages, phases } = buildProfile([
  {
    target: 200,
    ramp: 60,
    hold: 1800,
    windows: [0, 5, 10, 15, 20, 25].map((minute) => ({
      name: `${minute}-${minute + 5} хв`,
      from: minute * 60,
      to: (minute + 5) * 60,
    })),
  },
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
  userAgent: 'K6-endurance-test/1.0',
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
  return summarize('endurance', phases, data);
}
