import express from 'express';
import type { Express, NextFunction, Request, Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import { performance } from 'node:perf_hooks';
import type { ServiceConfig } from './config.js';
import type { Metrics } from './metrics.js';
import { logError } from './log.js';

interface AppDependencies {
  pool: Pool;
  metrics: Metrics;
  config: ServiceConfig;
  isReady: () => boolean;
}

function isPoolTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.includes('timeout exceeded when trying to connect');
}

function trackWork(metrics: Metrics, budgetMs: number) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    const startedAt = performance.now();
    let recorded = false;

    const record = (): void => {
      if (recorded) return;
      recorded = true;

      const elapsedMs = performance.now() - startedAt;
      // A disconnected client never receives a status line. Keep it out of 2xx.
      const status = res.writableFinished ? res.statusCode : 499;
      const statusLabel = String(status);

      metrics.httpRequests.inc({ status: statusLabel });
      metrics.httpDuration.observe({ status: statusLabel }, elapsedMs / 1000);
      if (status >= 200 && status < 300 && elapsedMs <= budgetMs) {
        metrics.onTimeGoodput.inc();
      }
    };

    res.on('finish', record);
    res.on('close', record);
    next();
  };
}

export function createApp({ pool, metrics, config, isReady }: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  app.set('json spaces', 0);

  // Shared across all requests. Check-and-increment happens synchronously in
  // one event-loop turn, so it is atomic without a lock.
  let inFlight = 0;

  app.get('/healthz', (_req, res) => {
    res.status(200).json({ ok: true });
  });

  app.get('/readyz', (_req, res) => {
    res.status(isReady() ? 200 : 503).json({ ready: isReady() });
  });

  app.get('/metrics', async (_req, res) => {
    try {
      res.type(metrics.registry.contentType);
      res.send(await metrics.registry.metrics());
    } catch (error) {
      logError('failed to render metrics', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({ error: 'metrics_unavailable' });
    }
  });

  app.get('/work', trackWork(metrics, config.onTimeBudgetMs), async (_req, res) => {
    if (config.mode === 'C' && inFlight >= config.poolSize) {
      res.set('Retry-After', String(config.retryAfterSeconds));
      res.status(429).json({ error: 'overloaded', retry_after_seconds: config.retryAfterSeconds });
      return;
    }

    inFlight += 1;
    metrics.inFlight.set(inFlight);

    let client: PoolClient | undefined;
    try {
      client = await pool.connect();

      // This query holds the connection for the full service time. No query
      // cancellation is wired to req 'close', so a client timeout does not
      // remove work already queued in Config A.
      await client.query({
        text: 'SELECT pg_sleep($1::double precision)',
        values: [config.handlerSleepSeconds],
      });

      // Invariant for Config C: release the connection before dropping the
      // in-flight slot, otherwise a new request can take the slot and find no
      // idle connection (and then hit the 2 ms backstop).
      client.release();
      client = undefined;

      if (!res.headersSent && !res.destroyed) {
        res.status(200).json({ ok: true });
      }
    } catch (error) {
      if (isPoolTimeout(error)) {
        metrics.poolTimeouts.inc();
      } else {
        logError('work request failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }

      if (!res.headersSent && !res.destroyed) {
        const status = isPoolTimeout(error) ? 503 : 500;
        const body = status === 503 ? { error: 'pool_timeout' } : { error: 'internal_error' };
        res.status(status).json(body);
      }
    } finally {
      if (client) {
        client.release();
        client = undefined;
      }
      inFlight -= 1;
      metrics.inFlight.set(inFlight);
    }
  });

  return app;
}
