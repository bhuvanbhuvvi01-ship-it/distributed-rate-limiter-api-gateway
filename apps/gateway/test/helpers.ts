import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { createDb, type DbHandle } from '../src/db/client.js';
import { TEST_DATABASE_URL } from './global-setup.js';

export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15';

export interface TestContext {
  app: FastifyInstance;
  config: Config;
  handle: DbHandle;
  redis: Redis;
  close: () => Promise<void>;
}

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: TEST_DATABASE_URL,
    REDIS_URL: TEST_REDIS_URL,
    JWT_SECRET: 'test-secret-test-secret-test-secret-123',
    ALLOW_PRIVATE_UPSTREAMS: 'true',
    LOG_LEVEL: 'silent',
    ...overrides,
  });
}

export async function createTestContext(
  overrides: Record<string, string> = {},
  opts: { redis?: Redis; listenForInvalidation?: boolean } = {},
): Promise<TestContext> {
  const config = testConfig(overrides);
  const handle = createDb(config.DATABASE_URL, 5);
  const redis = opts.redis ?? new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });
  const app = await buildApp({ config, db: handle.db, redis, listenForInvalidation: opts.listenForInvalidation });
  await app.ready();
  return {
    app,
    config,
    handle,
    redis,
    close: async () => {
      await app.close();
      await redis.quit().catch(() => undefined);
      await handle.pool.end();
    },
  };
}

export async function resetState(ctx: TestContext): Promise<void> {
  await ctx.handle.db.execute(sql`TRUNCATE api_keys, tenants, plans, routes, users CASCADE`);
  await ctx.redis.flushdb();
  ctx.app.ctx.cache.clear();
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** Registers a user; the first one in a fresh database becomes ADMIN. */
export async function register(app: FastifyInstance, email: string, password = 'Passw0rd!') {
  const res = await app.inject({
    method: 'POST',
    url: '/admin/api/auth/register',
    payload: { email, name: email.split('@')[0], password },
  });
  if (res.statusCode !== 201) throw new Error(`register failed: ${res.statusCode} ${res.body}`);
  const json = res.json() as { token: string; user: { id: string; role: string } };
  return { token: json.token, userId: json.user.id, role: json.user.role };
}

/** Creates plan → tenant → key → route through the admin API; returns everything needed to call the proxy. */
export async function provision(
  app: FastifyInstance,
  token: string,
  opts: {
    plan?: { algorithm?: string; limit?: number; windowSeconds?: number; burst?: number };
    upstreamUrl: string;
    pathPrefix?: string;
    cost?: number;
    stripPrefix?: boolean;
    slug?: string;
    timeoutMs?: number;
  },
) {
  const h = bearer(token);
  const slug = opts.slug ?? 'acme';
  const plan = await app.inject({
    method: 'POST',
    url: '/admin/api/plans',
    headers: h,
    payload: { name: `plan-${slug}`, algorithm: 'FIXED_WINDOW', limit: 5, windowSeconds: 60, ...opts.plan },
  });
  if (plan.statusCode !== 201) throw new Error(`plan: ${plan.body}`);
  const tenant = await app.inject({
    method: 'POST',
    url: '/admin/api/tenants',
    headers: h,
    payload: { name: slug.toUpperCase(), slug, planId: plan.json().plan.id },
  });
  if (tenant.statusCode !== 201) throw new Error(`tenant: ${tenant.body}`);
  const key = await app.inject({
    method: 'POST',
    url: `/admin/api/tenants/${tenant.json().tenant.id}/keys`,
    headers: h,
    payload: { name: 'test' },
  });
  if (key.statusCode !== 201) throw new Error(`key: ${key.body}`);
  const prefix = opts.pathPrefix ?? `/v1/${slug}`;
  const existing = await app.inject({ method: 'GET', url: '/admin/api/routes', headers: h });
  if (!existing.json().data.some((r: { pathPrefix: string }) => r.pathPrefix === prefix)) {
    const route = await app.inject({
      method: 'POST',
      url: '/admin/api/routes',
      headers: h,
      payload: {
        name: `route ${prefix}`,
        pathPrefix: prefix,
        upstreamUrl: opts.upstreamUrl,
        stripPrefix: opts.stripPrefix ?? true,
        cost: opts.cost ?? 1,
        timeoutMs: opts.timeoutMs ?? 2000,
      },
    });
    if (route.statusCode !== 201) throw new Error(`route: ${route.body}`);
  }
  return {
    planId: plan.json().plan.id as string,
    tenantId: tenant.json().tenant.id as string,
    keyId: key.json().apiKey.id as string,
    apiKey: key.json().secret as string,
    prefix,
  };
}
