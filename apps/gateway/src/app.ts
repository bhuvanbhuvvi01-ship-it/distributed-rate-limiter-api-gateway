import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { ZodError } from 'zod';
import type { Config } from './config.js';
import type { Database } from './db/client.js';
import { AppError } from './lib/errors.js';
import { RateLimiter } from './lib/limiter.js';
import authPlugin from './plugins/auth.js';
import authRoutes from './routes/auth.js';
import keyRoutes from './routes/keys.js';
import metricsRoutes from './routes/metrics.js';
import planRoutes from './routes/plans.js';
import proxyRoutes from './routes/proxy.js';
import routeRoutes from './routes/routes.js';
import simulateRoutes from './routes/simulate.js';
import tenantRoutes from './routes/tenants.js';
import userRoutes from './routes/users.js';
import { ConfigCache } from './services/config-cache.js';
import { Metrics } from './services/metrics.js';

export interface AppContext {
  config: Config;
  db: Database;
  redis: Redis;
  limiter: RateLimiter;
  cache: ConfigCache;
  metrics: Metrics;
  /** The root Fastify instance (used by the simulator to inject requests through the full pipeline). */
  rootServer: () => FastifyInstance;
}

declare module 'fastify' {
  interface FastifyInstance {
    ctx: AppContext;
  }
}

export interface BuildOptions {
  config: Config;
  db: Database;
  redis: Redis;
  /** Subscribe to cross-instance cache invalidation (disable in unit tests). */
  listenForInvalidation?: boolean;
}

export async function buildApp(opts: BuildOptions): Promise<FastifyInstance> {
  const { config, db, redis } = opts;
  const cache = new ConfigCache(db, config.CONFIG_CACHE_TTL_MS);
  if (opts.listenForInvalidation !== false) await cache.listen(redis);
  const holder: { root?: FastifyInstance } = {};
  const ctx: AppContext = {
    config,
    db,
    redis,
    cache,
    limiter: new RateLimiter(redis),
    metrics: new Metrics(redis),
    rootServer: () => {
      if (!holder.root) throw new Error('Server not ready');
      return holder.root;
    },
  };

  const app = Fastify({
    logger:
      config.NODE_ENV === 'test'
        ? false
        : {
            level: config.LOG_LEVEL,
            redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]'],
          },
    trustProxy: true,
    bodyLimit: 1024 * 1024,
    requestIdHeader: 'x-request-id',
    genReqId: () => crypto.randomUUID(),
  });
  holder.root = app;
  app.decorate('ctx', ctx);
  app.addHook('onClose', async () => cache.close());

  app.setErrorHandler((err: FastifyError | AppError | ZodError, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
    }
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const status = err.statusCode ?? 500;
    if (status >= 500) req.log.error({ err }, 'unhandled error');
    return reply
      .status(status)
      .send({ error: { code: err.code ?? 'INTERNAL_ERROR', message: status >= 500 ? 'Internal server error' : err.message } });
  });

  app.get('/health', async () => {
    await db.execute(sql`select 1`);
    await redis.ping();
    return { status: 'ok', time: new Date().toISOString() };
  });

  // Control plane: /admin/api/*
  await app.register(
    async (admin) => {
      await admin.register(cors, { origin: config.CORS_ORIGINS.split(',').map((o) => o.trim()), credentials: true });
      await admin.register(authPlugin, { secret: config.JWT_SECRET, secureCookies: config.NODE_ENV === 'production' });

      // The gateway rate-limits its own admin API with the same Redis limiter (dogfooding).
      admin.addHook('onRequest', async (req, reply) => {
        const decision = await ctx.limiter
          .consume(`admin:${req.ip}`, { algorithm: 'FIXED_WINDOW', limit: config.ADMIN_RATE_LIMIT_PER_MINUTE, windowSeconds: 60 })
          .catch(() => null);
        if (decision && !decision.allowed) {
          reply.header('retry-after', Math.ceil(decision.retryAfterMs / 1000));
          throw new AppError(429, 'RATE_LIMITED', 'Too many requests to the admin API');
        }
      });

      await admin.register(authRoutes, { prefix: '/auth' });
      await admin.register(userRoutes, { prefix: '/users' });
      await admin.register(planRoutes, { prefix: '/plans' });
      await admin.register(tenantRoutes, { prefix: '/tenants' });
      await admin.register(keyRoutes);
      await admin.register(routeRoutes, { prefix: '/routes' });
      await admin.register(metricsRoutes, { prefix: '/metrics' });
      await admin.register(simulateRoutes, { prefix: '/simulate' });
      admin.setNotFoundHandler((req, reply) => {
        reply.status(404).send({ error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.url} not found` } });
      });
    },
    { prefix: '/admin/api' },
  );

  // Data plane: everything else is proxied.
  await app.register(proxyRoutes);

  return app;
}
