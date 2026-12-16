import { loadRequest, probeRequest, summaryTrendStats, DEADLINE } from './lib.js';

const RATE = Number(__ENV.RATE);
if (!Number.isFinite(RATE) || RATE <= 0) {
  throw new Error('RATE is required, e.g. -e RATE=375');
}

const LOAD_SECONDS = 90;
const PROBE_SECONDS = LOAD_SECONDS + 120;
const deadlineSeconds = Number.parseFloat(DEADLINE) || 25;
const preAllocatedVUs = Number(
  __ENV.PRE_VUS || Math.min(Math.ceil(RATE * Math.min(deadlineSeconds, 2)) + 100, 1000),
);
const defaultMaxVUs = Math.ceil(RATE * Math.min(deadlineSeconds, 12)) + 500;
const maxVUs = Number(__ENV.MAX_VUS || defaultMaxVUs);

export const options = {
  discardResponseBodies: true,
  summaryTrendStats,
  scenarios: {
    load: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: `${LOAD_SECONDS}s`,
      preAllocatedVUs,
      maxVUs,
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
