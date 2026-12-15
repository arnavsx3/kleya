import http from 'k6/http';
import { Counter } from 'k6/metrics';

export const BASE_URL = (__ENV.BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
export const DEADLINE = __ENV.DEADLINE || '25s';
export const CONFIG_LABEL = __ENV.CONFIG || 'unknown';

export const ON_TIME_BUDGET_MS = 2000;
export const PROBE_TIMEOUT = '25s';

// The measurement only calls 200 a success. 429 and 5xx are both excluded from
// expected_response, which is what p99-for-admitted-requests needs.
http.setResponseCallback(http.expectedStatuses(200));

const onTimeGoodput = new Counter('on_time_goodput');

export function hit(phase, timeout) {
  const response = http.get(`${BASE_URL}/work`, {
    timeout,
    tags: {
      phase,
      config: CONFIG_LABEL,
    },
  });

  if (
    response.status >= 200 &&
    response.status < 300 &&
    response.timings.duration <= ON_TIME_BUDGET_MS
  ) {
    onTimeGoodput.add(1, { phase, config: CONFIG_LABEL });
  }

  return response;
}

export function loadRequest() {
  return hit('load', DEADLINE);
}

export function probeRequest() {
  return hit('probe', PROBE_TIMEOUT);
}

export const summaryTrendStats = ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'p(99.9)', 'max'];
