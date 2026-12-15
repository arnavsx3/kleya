import { createApp } from './app.js';
import { config } from './config.js';
import { createPool, installRuntimePoolTimeout, warmPool } from './db.js';
import { logError, logInfo } from './log.js';
import { createMetrics } from './metrics.js';

async function main(): Promise<void> {
  const pool = createPool(config);

  try {
    await warmPool(pool, config.poolSize);
    installRuntimePoolTimeout(pool, config.connectionTimeoutMillis);
  } catch (error) {
    logError('failed to warm postgres pool', {
      error: error instanceof Error ? error.message : String(error),
    });
    await pool.end().catch(() => undefined);
    process.exit(1);
  }

  let ready = true;
  const metrics = createMetrics(pool, config);
  const app = createApp({
    pool,
    metrics,
    config,
    isReady: () => ready,
  });

  const server = app.listen(config.port, config.host, () => {
    logInfo('kleya listening', {
      config: config.mode,
      address: `${config.host}:${config.port}`,
      poolSize: config.poolSize,
      handlerSleepMs: config.handlerSleepMs,
      connectionTimeoutMillis: config.connectionTimeoutMillis,
      retryAfterSeconds: config.retryAfterSeconds,
    });
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    ready = false;
    logInfo('shutting down', { signal });

    const force = setTimeout(() => {
      logError('graceful shutdown timed out');
      process.exit(1);
    }, 20_000);
    force.unref();

    server.close((serverError) => {
      void (async () => {
        try {
          await pool.end();
        } catch (error) {
          logError('shutdown failed', {
            error: error instanceof Error ? error.message : String(error),
          });
          process.exit(1);
        }
        clearTimeout(force);
        if (serverError) {
          logError('http server closed with error', { error: serverError.message });
          process.exit(1);
        }
        logInfo('shutdown complete');
        process.exit(0);
      })();
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    logError('unhandled rejection', {
      error: reason instanceof Error ? reason.message : String(reason),
    });
  });
}

void main();
