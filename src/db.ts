import pg from 'pg';
import type { Pool, PoolClient } from 'pg';
import type { ServiceConfig } from './config.js';
import { logInfo } from './log.js';

export function createPool(config: ServiceConfig): Pool {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.poolSize,
    connectionTimeoutMillis: config.bootConnectionTimeoutMillis,
    idleTimeoutMillis: 0,
    keepAlive: true,
    application_name: `kleya-${config.mode}`,
  });

  pool.on('error', (error) => {
    // An idle client died. pg-pool will replace it, but log it because it
    // changes the warm-pool assumption.
    process.stderr.write(
      `${JSON.stringify({ time: new Date().toISOString(), level: 'error', message: 'idle postgres client error', error: error.message })}\n`,
    );
  });

  return pool;
}

/**
 * Open every connection up front and keep it. Without this, Config C's 2 ms
 * checkout backstop fires on cold TCP connects and produces false 429s/5xxs.
 */
export async function warmPool(pool: Pool, poolSize: number): Promise<void> {
  const connectionResults = await Promise.allSettled(
    Array.from({ length: poolSize }, () => pool.connect()),
  );

  const clients = connectionResults.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : [],
  );

  try {
    if (clients.length !== poolSize) {
      const failures = connectionResults
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map((result) => result.reason);
      throw new AggregateError(failures, `warm pool: only ${clients.length}/${poolSize} connections opened`);
    }

    const queryResults = await Promise.allSettled(
      clients.map((client: PoolClient) => client.query('SELECT 1')),
    );
    const queryFailures = queryResults
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason);
    if (queryFailures.length > 0) {
      throw new AggregateError(queryFailures, 'warm pool: SELECT 1 failed');
    }
  } finally {
    for (const client of clients) client.release();
  }

  if (pool.totalCount !== poolSize || pool.idleCount !== poolSize) {
    throw new Error(
      `warm pool: expected ${poolSize} idle connections, got total=${pool.totalCount} idle=${pool.idleCount}`,
    );
  }

  logInfo('postgres pool warmed', {
    connections: pool.totalCount,
    idle: pool.idleCount,
    idleTimeoutMillis: 0,
    keepAlive: true,
  });
}

/**
 * pg-pool's connectionTimeoutMillis also caps cold TCP connection creation.
 * Config C wants a 2 ms checkout backstop, which is impossible to boot with;
 * install it only after the pool is fully warm.
 */
export function installRuntimePoolTimeout(pool: Pool, timeoutMillis: number): void {
  pool.options.connectionTimeoutMillis = timeoutMillis;
  logInfo('postgres pool runtime timeout installed', { connectionTimeoutMillis: timeoutMillis });
}
