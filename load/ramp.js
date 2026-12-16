import { loadRequest, probeRequest, summaryTrendStats } from './lib.js';

const LOAD_SECONDS = 150;
const PROBE_SECONDS = LOAD_SECONDS + 120;
const preAllocatedVUs = Number(__ENV.PRE_VUS || 100);
const maxVUs = Number(__ENV.MAX_VUS || 3000);

export const options = {
  discardResponseBodies: true,
  summaryTrendStats,
  scenarios: {
    load: {
      executor: 'ramping-arrival-rate',
      startRate: 10,
      timeUnit: '1s',
      preAllocatedVUs,
      maxVUs,
      stages: [
        { target: 10, duration: '10s' },
        { target: 200, duration: '120s' },
        { target: 200, duration: '20s' },
      ],
      gracefulStop: '0s',
      exec: 'load',
    },
    probe: {
      executor: 'constant-arrival-rate',
      rate: 5,
      timeUnit: '1s',
      duration: `${PROBE_SECONDS}s`,
      preAllocatedVUs: 200,
      maxVUs: 200,
      gracefulStop: '0s',
      exec: 'probe',
    },
  },
  thresholds: {
    dropped_iterations: ['count==0'],
  },
};

export function load() {
  loadRequest();
}

export function probe() {
  probeRequest();
}
