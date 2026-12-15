import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { Pool } from 'pg';
import type { ServiceConfig } from './config.js';

export interface Metrics {
  registry: Registry;
  httpRequests: Counter<'status'>;
  httpDuration: Histogram<'status'>;
  inFlight: Gauge;
  onTimeGoodput: Counter;
  poolTimeouts: Counter;
}

export function createMetrics(pool: Pool, config: ServiceConfig): Metrics {
  const registry = new Registry();

  collectDefaultMetrics({
    register: registry,
    prefix: 'kleya_',
  });

  const httpRequests = new Counter({
    name: 'http_requests_total',
    help: 'HTTP requests handled by /work, by response status.',
    labelNames: ['status'],
    registers: [registry],
  });

  const httpDuration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'End-to-end /work request duration in seconds.',
    labelNames: ['status'],
    buckets: [
      0.05, 0.1, 0.15, 0.18, 0.2, 0.21, 0.22, 0.23, 0.25, 0.3,
      0.4, 0.5, 0.75, 1, 1.5, 2, 3, 5, 7.5, 10, 15, 20, 25, 30,
    ],
    registers: [registry],
  });

  const inFlight = new Gauge({
    name: 'in_flight',
    help: 'Requests currently admitted (Config C capped at POOL_SIZE).',
    registers: [registry],
  });

  const onTimeGoodput = new Counter({
    name: 'on_time_goodput_total',
    help: `2xx responses finished within ${config.onTimeBudgetMs} ms. Use rate() for goodput per second.`,
    registers: [registry],
  });

  const poolTimeouts = new Counter({
    name: 'db_pool_timeouts_total',
    help: 'Pool checkouts that hit connectionTimeoutMillis.',
    registers: [registry],
  });

  new Gauge({
    name: 'pg_pool_total_connections',
    help: 'Connections currently held by the pool.',
    registers: [registry],
    collect() {
      this.set(pool.totalCount);
    },
  });

  new Gauge({
    name: 'pg_pool_idle_connections',
    help: 'Idle connections currently in the pool.',
    registers: [registry],
    collect() {
      this.set(pool.idleCount);
    },
  });

  new Gauge({
    name: 'pg_pool_waiting_clients',
    help: 'Clients waiting for a pool connection.',
    registers: [registry],
    collect() {
      this.set(pool.waitingCount);
    },
  });

  const poolMax = new Gauge({
    name: 'pg_pool_max_connections',
    help: 'Configured maximum pool size.',
    registers: [registry],
  });
  poolMax.set(config.poolSize);

  const info = new Gauge({
    name: 'kleya_info',
    help: 'Static process configuration.',
    labelNames: ['config', 'pool_size', 'handler_sleep_ms'],
    registers: [registry],
  });
  info.set(
    {
      config: config.mode,
      pool_size: String(config.poolSize),
      handler_sleep_ms: String(config.handlerSleepMs),
    },
    1,
  );

  return {
    registry,
    httpRequests,
    httpDuration,
    inFlight,
    onTimeGoodput,
    poolTimeouts,
  };
}
