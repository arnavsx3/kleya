export type ServiceMode = 'A' | 'C';

export interface ServiceConfig {
  mode: ServiceMode;
  port: number;
  host: string;
  databaseUrl: string;
  poolSize: number;
  handlerSleepMs: number;
  handlerSleepSeconds: number;
  onTimeBudgetMs: number;
  retryAfterSeconds: number;
  connectionTimeoutMillis: number;
  bootConnectionTimeoutMillis: number;
}

function positiveInt(name: string, fallback: number, { allowZero = false } = {}): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;

  const value = Number(raw);
  const minimum = allowZero ? 0 : 1;
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function parseMode(): ServiceMode {
  const raw = (process.env.CONFIG ?? 'C').trim().toUpperCase();
  if (raw !== 'A' && raw !== 'C') {
    throw new Error(`CONFIG must be A or C, got ${JSON.stringify(raw)}`);
  }
  return raw;
}

const mode = parseMode();
const poolSize = positiveInt('POOL_SIZE', 25);
if (poolSize > 100) {
  throw new Error('POOL_SIZE must be <= 100 (Postgres max_connections default is 100)');
}

const handlerSleepMs = positiveInt('HANDLER_SLEEP_MS', 200);

export const config: ServiceConfig = {
  mode,
  port: positiveInt('PORT', 3000),
  host: process.env.HOST ?? '0.0.0.0',
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://kleya:kleya@localhost:5433/kleya',
  poolSize,
  handlerSleepMs,
  handlerSleepSeconds: handlerSleepMs / 1000,
  onTimeBudgetMs: positiveInt('ON_TIME_BUDGET_MS', 2000),
  retryAfterSeconds: positiveInt('RETRY_AFTER_SECONDS', 1),
  connectionTimeoutMillis: mode === 'A' ? 10_000 : 2,
  // pg-pool applies connectionTimeoutMillis to brand-new TCP connections too,
  // not just queue waits. Warming uses a boot-sized timeout; the runtime
  // timeout is installed after all 25 connections are established.
  bootConnectionTimeoutMillis: 10_000,
};
