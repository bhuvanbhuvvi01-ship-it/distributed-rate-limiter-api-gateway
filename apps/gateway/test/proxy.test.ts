import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { apiKeys } from '../src/db/schema.js';
import { bearer, createTestContext, provision, register, resetState, type TestContext } from './helpers.js';

let ctx: TestContext;
let upstream: Server;
let upstreamUrl: string;
const seen: { method: string; url: string; headers: IncomingHttpHeaders; body: string }[] = [];

beforeAll(async () => {
  ctx = await createTestContext();
  upstream = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      if (req.url?.startsWith('/boom')) return res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"boom"}');
      if (req.url?.startsWith('/slow')) return void setTimeout(() => res.writeHead(200).end('late'), 1500);
      res.writeHead(200, { 'content-type': 'application/json', 'x-upstream-header': 'yes', 'set-cookie': 'leak=1' });
      res.end(JSON.stringify({ path: req.url, method: req.method }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((r) => upstream.close(r));
  await ctx.close();
});
beforeEach(async () => {
  await resetState(ctx);
  seen.length = 0;
});

const call = (path: string, key?: string, init: { method?: 'GET' | 'POST'; payload?: string; headers?: Record<string, string> } = {}) =>
  ctx.app.inject({
    method: init.method ?? 'GET',
    url: path,
    headers: { ...(key ? { 'x-api-key': key } : {}), ...init.headers },
    payload: init.payload,
  });

describe('authentication', () => {
  it('rejects missing, malformed and unknown keys', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    await provision(ctx.app, token, { upstreamUrl });
    expect((await call('/v1/acme/x')).json().error.code).toBe('MISSING_API_KEY');
    expect((await call('/v1/acme/x', 'not-a-key')).statusCode).toBe(401);
    expect((await call('/v1/acme/x', `gk_live_${'A'.repeat(32)}`)).json().error.code).toBe('INVALID_API_KEY');
    expect(seen).toHaveLength(0);
  });

  it('accepts Bearer keys and never forwards the key upstream', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl });
    const res = await call('/v1/acme/orders', undefined, { headers: { authorization: `Bearer ${p.apiKey}` } });
    expect(res.statusCode).toBe(200);
    expect(seen[0]!.headers.authorization).toBeUndefined();
    expect(seen[0]!.headers['x-api-key']).toBeUndefined();
  });

  it('stops a revoked key immediately', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl });
    expect((await call('/v1/acme/a', p.apiKey)).statusCode).toBe(200);
    await ctx.app.inject({ method: 'POST', url: `/admin/api/keys/${p.keyId}/revoke`, headers: bearer(token) });
    expect((await call('/v1/acme/a', p.apiKey)).statusCode).toBe(401);
  });

  it('blocks suspended tenants with 403 and expired keys with 401', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl });
    const temp = await ctx.app.inject({
      method: 'POST',
      url: `/admin/api/tenants/${p.tenantId}/keys`,
      headers: bearer(token),
      payload: { name: 'temp', expiresInDays: 1 },
    });
    const tempKey = temp.json().secret as string;
    expect((await call('/v1/acme/a', tempKey)).statusCode).toBe(200);
    await ctx.handle.db.update(apiKeys).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(apiKeys.id, temp.json().apiKey.id));
    ctx.app.ctx.cache.clear();
    expect((await call('/v1/acme/a', tempKey)).statusCode).toBe(401);

    await ctx.app.inject({ method: 'PATCH', url: `/admin/api/tenants/${p.tenantId}`, headers: bearer(token), payload: { status: 'SUSPENDED' } });
    expect((await call('/v1/acme/a', p.apiKey)).json().error.code).toBe('TENANT_SUSPENDED');
  });
});

describe('routing & forwarding', () => {
  it('forwards method, path (prefix stripped), query, body and gateway headers', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl: `${upstreamUrl}/api` });
    const res = await call('/v1/acme/orders/42?expand=items', p.apiKey, {
      method: 'POST',
      payload: '{"qty":2}',
      headers: { 'content-type': 'application/json', cookie: 'session=secret' },
    });
    expect(res.statusCode).toBe(200);
    const req = seen[0]!;
    expect(req).toMatchObject({ method: 'POST', url: '/api/orders/42?expand=items', body: '{"qty":2}' });
    expect(req.headers['x-gateway-tenant']).toBe('acme');
    expect(req.headers['x-gateway-tenant-id']).toBe(p.tenantId);
    expect(req.headers['x-request-id']).toBe(res.headers['x-request-id']);
    expect(req.headers.cookie).toBeUndefined();
    expect(res.headers['x-upstream-header']).toBe('yes');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('uses the longest matching prefix and 404s unmatched paths', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl: `${upstreamUrl}/short`, pathPrefix: '/v1' });
    await ctx.app.inject({
      method: 'POST',
      url: '/admin/api/routes',
      headers: bearer(token),
      payload: { name: 'long', pathPrefix: '/v1/special', upstreamUrl: `${upstreamUrl}/long`, stripPrefix: true },
    });
    await call('/v1/special/x', p.apiKey);
    await call('/v1/other', p.apiKey);
    expect(seen.map((s) => s.url)).toEqual(['/long/x', '/short/other']);
    expect((await call('/v1x', p.apiKey)).json().error.code).toBe('ROUTE_NOT_FOUND');
    expect((await call('/nothing', p.apiKey)).statusCode).toBe(404);
  });

  it('maps upstream failures to 502 / 504 and passes 5xx through', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl, plan: { limit: 50 }, timeoutMs: 300 });
    expect((await call('/v1/acme/boom', p.apiKey)).statusCode).toBe(500);
    expect((await call('/v1/acme/slow', p.apiKey)).json().error.code).toBe('UPSTREAM_TIMEOUT');
    const dead = await provision(ctx.app, token, { upstreamUrl: 'http://127.0.0.1:9', slug: 'dead' });
    expect((await call('/v1/dead/x', dead.apiKey)).json().error.code).toBe('UPSTREAM_UNAVAILABLE');
  });
});

describe('rate limiting', () => {
  it('sets IETF RateLimit headers and returns 429 with Retry-After once the plan is exhausted', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl, plan: { algorithm: 'SLIDING_WINDOW', limit: 3, windowSeconds: 30 } });
    const codes: number[] = [];
    let last;
    for (let i = 0; i < 4; i++) {
      last = await call('/v1/acme/x', p.apiKey);
      codes.push(last.statusCode);
    }
    expect(codes).toEqual([200, 200, 200, 429]);
    expect(last!.headers['ratelimit-limit']).toBe('3');
    expect(last!.headers['ratelimit-remaining']).toBe('0');
    expect(last!.headers['ratelimit-policy']).toBe('3;w=30');
    expect(Number(last!.headers['retry-after'])).toBeGreaterThan(0);
    expect(last!.json().error.code).toBe('RATE_LIMITED');
    expect(seen).toHaveLength(3);
  });

  it('shares one budget across all of a tenant’s keys but isolates tenants', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const a = await provision(ctx.app, token, { upstreamUrl, slug: 'aaa', plan: { limit: 2 } });
    const b = await provision(ctx.app, token, { upstreamUrl, slug: 'bbb', plan: { limit: 2 } });
    const second = await ctx.app.inject({ method: 'POST', url: `/admin/api/tenants/${a.tenantId}/keys`, headers: bearer(token), payload: { name: 'k2' } });
    const a2 = second.json().secret as string;
    expect((await call('/v1/aaa/x', a.apiKey)).statusCode).toBe(200);
    expect((await call('/v1/aaa/x', a2)).statusCode).toBe(200);
    expect((await call('/v1/aaa/x', a.apiKey)).statusCode).toBe(429);
    expect((await call('/v1/bbb/x', b.apiKey)).statusCode).toBe(200);
  });

  it('charges expensive routes their configured cost', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl, plan: { limit: 10 }, cost: 4 });
    const res = await Promise.all([call('/v1/acme/x', p.apiKey), call('/v1/acme/x', p.apiKey), call('/v1/acme/x', p.apiKey)]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 200, 429]);
  });

  it('applies a plan change immediately and resets the tenant’s counters', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl, plan: { limit: 1 } });
    await call('/v1/acme/x', p.apiKey);
    expect((await call('/v1/acme/x', p.apiKey)).statusCode).toBe(429);
    const bigger = await ctx.app.inject({
      method: 'POST',
      url: '/admin/api/plans',
      headers: bearer(token),
      payload: { name: 'Bigger', algorithm: 'TOKEN_BUCKET', limit: 100, windowSeconds: 60, burst: 20 },
    });
    await ctx.app.inject({ method: 'PATCH', url: `/admin/api/tenants/${p.tenantId}`, headers: bearer(token), payload: { planId: bigger.json().plan.id } });
    const res = await call('/v1/acme/x', p.apiKey);
    expect(res.statusCode).toBe(200);
    expect(res.headers['ratelimit-policy']).toBe('100;w=60;burst=20');
  });

  it('enforces one limit across multiple gateway replicas and syncs config between them', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl, plan: { limit: 6 } });
    const replica = await createTestContext();
    try {
      const both = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          (i % 2 ? ctx.app : replica.app).inject({ method: 'GET', url: '/v1/acme/x', headers: { 'x-api-key': p.apiKey } }),
        ),
      );
      expect(both.filter((r) => r.statusCode === 200)).toHaveLength(6);

      // Revoking on replica A must take effect on replica B (pub/sub cache invalidation).
      await replica.app.inject({ method: 'POST', url: `/admin/api/tenants/${p.tenantId}/reset-limits`, headers: bearer(token) });
      expect((await replica.app.inject({ method: 'GET', url: '/v1/acme/x', headers: { 'x-api-key': p.apiKey } })).statusCode).toBe(200);
      await ctx.app.inject({ method: 'POST', url: `/admin/api/keys/${p.keyId}/revoke`, headers: bearer(token) });
      await new Promise((r) => setTimeout(r, 100));
      expect((await replica.app.inject({ method: 'GET', url: '/v1/acme/x', headers: { 'x-api-key': p.apiKey } })).statusCode).toBe(401);
    } finally {
      await replica.close();
    }
  });

  it('fails open (or closed) when Redis is unavailable', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl });
    const deadRedis = () => {
      const r = new Redis('redis://127.0.0.1:1', { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0, retryStrategy: () => null });
      r.on('error', () => undefined);
      return r;
    };
    const open = await createTestContext({ FAIL_OPEN: 'true' }, { redis: deadRedis(), listenForInvalidation: false });
    const closed = await createTestContext({ FAIL_OPEN: 'false' }, { redis: deadRedis(), listenForInvalidation: false });
    try {
      const a = await open.app.inject({ method: 'GET', url: '/v1/acme/x', headers: { 'x-api-key': p.apiKey } });
      expect(a.statusCode).toBe(200);
      expect(a.headers['x-ratelimit-degraded']).toBe('true');
      const b = await closed.app.inject({ method: 'GET', url: '/v1/acme/x', headers: { 'x-api-key': p.apiKey } });
      expect(b.statusCode).toBe(503);
    } finally {
      await open.close();
      await closed.close();
    }
  });
});

describe('metrics & simulator', () => {
  it('records allowed/throttled traffic for the dashboard', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl, plan: { limit: 2 } });
    for (let i = 0; i < 5; i++) await call('/v1/acme/x', p.apiKey);
    await call('/v1/acme/x');
    await new Promise((r) => setTimeout(r, 50));
    const res = await ctx.app.inject({ method: 'GET', url: '/admin/api/metrics/overview?seconds=30', headers: bearer(token) });
    const body = res.json();
    expect(body.totals).toMatchObject({ allowed: 2, throttled: 3, rejected: 1 });
    expect(body.series).toHaveLength(30);
    expect(body.topTenants[0]).toMatchObject({ name: 'ACME', allowed: 2, throttled: 3 });
    expect(body.recent[0].outcome).toBe('rejected');
  });

  it('runs a simulated burst through the real pipeline', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl, plan: { limit: 7 } });
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/admin/api/simulate',
      headers: bearer(token),
      payload: { apiKey: p.apiKey, path: '/v1/acme/orders', requests: 20, concurrency: 5 },
    });
    expect(res.json()).toMatchObject({ requests: 20, allowed: 7, throttled: 13 });
    expect(res.json().firstThrottledRequest).toBeGreaterThanOrEqual(8);
  });
});
