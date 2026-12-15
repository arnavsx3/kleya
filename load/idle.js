import { hit, summaryTrendStats } from './lib.js';

const DURATION_SECONDS = Number(__ENV.DURATION_SECONDS || 120);

export const options = {
  discardResponseBodies: true,
  summaryTrendStats,
  scenarios: {
    idle: {
      executor: 'constant-arrival-rate',
      rate: 5,
      timeUnit: '1s',
      duration: `${DURATION_SECONDS}s`,
      preAllocatedVUs: 10,
      maxVUs: 200,
      gracefulStop: '0s',
      exec: 'idle',
    },
  },
  thresholds: {
    dropped_iterations: ['count==0'],
  },
};

export function idle() {
  hit('idle', '25s');
}
