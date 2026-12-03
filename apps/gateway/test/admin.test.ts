import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bearer, createTestContext, provision, register, resetState, type TestContext } from './helpers.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx.close();
});
beforeEach(async () => {
  await resetState(ctx);
});

const api = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, token?: string, payload?: unknown) =>
  ctx.app.inject({ method, url: `/admin/api${url}`, headers: token ? bearer(token) : {}, payload: payload as object });

describe('health & auth', () => {
  it('reports health', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/health' });
    expect(res.json().status).toBe('ok');
  });

  it('bootstraps the first user as ADMIN and later users as VIEWER', async () => {
    expect((await register(ctx.app, 'a@x.io')).role).toBe('ADMIN');
    expect((await register(ctx.app, 'b@x.io')).role).toBe('VIEWER');
  });

  it('issues an httpOnly session cookie and rejects bad credentials', async () => {
    await register(ctx.app, 'a@x.io');
    const ok = await api('POST', '/auth/login', undefined, { email: 'a@x.io', password: 'Passw0rd!' });
    expect(ok.cookies.find((c) => c.name === 'gk_session')?.httpOnly).toBe(true);
    const bad = await api('POST', '/auth/login', undefined, { email: 'a@x.io', password: 'nope-nope-1' });
    expect(bad.statusCode).toBe(401);
    expect((await api('GET', '/plans')).statusCode).toBe(401);
  });

  it('rate-limits sign-in attempts per IP', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) {
      codes.push((await api('POST', '/auth/login', undefined, { email: 'x@x.io', password: 'whatever1' })).statusCode);
    }
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });
});

describe('RBAC', () => {
  it('lets viewers read but not change configuration', async () => {
    const admin = await register(ctx.app, 'admin@x.io');
    const viewer = await register(ctx.app, 'viewer@x.io');
    await api('POST', '/plans', admin.token, { name: 'Free', algorithm: 'FIXED_WINDOW', limit: 10, windowSeconds: 60 });
    expect((await api('GET', '/plans', viewer.token)).json().data).toHaveLength(1);
    const denied = await api('POST', '/plans', viewer.token, { name: 'X', algorithm: 'FIXED_WINDOW', limit: 1, windowSeconds: 1 });
    expect(denied.statusCode).toBe(403);
    expect((await api('GET', '/users', viewer.token)).statusCode).toBe(403);
  });

  it('lets operators manage config but reserves deletes of plans and tenants for admins', async () => {
    const admin = await register(ctx.app, 'admin@x.io');
    const op = await register(ctx.app, 'op@x.io');
    await api('PATCH', `/users/${op.userId}/role`, admin.token, { role: 'OPERATOR' });
    // Operator needs a fresh token carrying the new role.
    const login = await api('POST', '/auth/login', undefined, { email: 'op@x.io', password: 'Passw0rd!' });
    const opToken = login.json().token as string;
    const plan = await api('POST', '/plans', opToken, { name: 'Pro', algorithm: 'SLIDING_WINDOW', limit: 100, windowSeconds: 60 });
    expect(plan.statusCode).toBe(201);
    expect((await api('DELETE', `/plans/${plan.json().plan.id}`, opToken)).statusCode).toBe(403);
    expect((await api('DELETE', `/plans/${plan.json().plan.id}`, admin.token)).statusCode).toBe(204);
  });
});

describe('plans', () => {
  it('validates algorithm, limits and uniqueness', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    expect((await api('POST', '/plans', token, { name: 'Bad', algorithm: 'LEAKY', limit: 1, windowSeconds: 1 })).statusCode).toBe(400);
    expect((await api('POST', '/plans', token, { name: 'Zero', algorithm: 'FIXED_WINDOW', limit: 0, windowSeconds: 1 })).statusCode).toBe(400);
    const huge = await api('POST', '/plans', token, { name: 'Huge', algorithm: 'SLIDING_WINDOW', limit: 500_000, windowSeconds: 60 });
    expect(huge.statusCode).toBe(400);
    await api('POST', '/plans', token, { name: 'Dup', algorithm: 'FIXED_WINDOW', limit: 1, windowSeconds: 1 });
    expect((await api('POST', '/plans', token, { name: 'Dup', algorithm: 'FIXED_WINDOW', limit: 1, windowSeconds: 1 })).statusCode).toBe(409);
  });

  it('reports how many tenants use each plan and how many keys each tenant has', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const a = await provision(ctx.app, token, { upstreamUrl: 'http://127.0.0.1:9/', slug: 'aaa' });
    await provision(ctx.app, token, { upstreamUrl: 'http://127.0.0.1:9/', slug: 'bbb' });
    await api('POST', '/tenants', token, { name: 'Second on A', slug: 'ccc', planId: a.planId });
    await api('POST', `/tenants/${a.tenantId}/keys`, token, { name: 'k2' });
    await api('POST', `/keys/${a.keyId}/revoke`, token);

    const planList = (await api('GET', '/plans', token)).json().data as { id: string; tenantCount: number }[];
    expect(planList.find((p) => p.id === a.planId)?.tenantCount).toBe(2);
    expect(planList.filter((p) => p.id !== a.planId).map((p) => p.tenantCount)).toEqual([1]);

    const tenantList = (await api('GET', '/tenants', token)).json().data as { slug: string; activeKeys: number }[];
    expect(Object.fromEntries(tenantList.map((t) => [t.slug, t.activeKeys]))).toEqual({ aaa: 1, bbb: 1, ccc: 0 });
  });

  it('refuses to delete a plan that tenants still use', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl: 'http://127.0.0.1:9/' });
    const res = await api('DELETE', `/plans/${p.planId}`, token);
    expect(res.statusCode).toBe(409);
  });
});

describe('tenants & keys', () => {
  it('returns the key secret exactly once and never lists it again', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl: 'http://127.0.0.1:9/' });
    expect(p.apiKey).toMatch(/^gk_live_/);
    const detail = await api('GET', `/tenants/${p.tenantId}`, token);
    expect(detail.statusCode).toBe(200);
    expect(JSON.stringify(detail.json())).not.toContain(p.apiKey);
    expect(detail.json().keys[0].prefix).toBe(p.apiKey.slice(0, 14));
    expect(detail.json().series).toHaveLength(300);
  });

  it('rejects unknown plans and duplicate slugs; lists tenants with usage', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl: 'http://127.0.0.1:9/' });
    expect((await api('POST', '/tenants', token, { name: 'X', slug: 'x-co', planId: 'pln_missing' })).statusCode).toBe(400);
    expect((await api('POST', '/tenants', token, { name: 'Again', slug: 'acme', planId: p.planId })).statusCode).toBe(409);
    const list = await api('GET', '/tenants', token);
    expect(list.json().data[0]).toMatchObject({ slug: 'acme', activeKeys: 1, lastMinute: { allowed: 0, throttled: 0 } });
  });

  it('revokes keys once', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const p = await provision(ctx.app, token, { upstreamUrl: 'http://127.0.0.1:9/' });
    expect((await api('POST', `/keys/${p.keyId}/revoke`, token)).statusCode).toBe(200);
    expect((await api('POST', `/keys/${p.keyId}/revoke`, token)).statusCode).toBe(404);
  });
});

describe('routes', () => {
  it('validates prefixes, reserves gateway paths and normalises trailing slashes', async () => {
    const { token } = await register(ctx.app, 'admin@x.io');
    const base = { name: 'r', upstreamUrl: 'http://127.0.0.1:9000' };
    expect((await api('POST', '/routes', token, { ...base, pathPrefix: 'no-slash' })).statusCode).toBe(400);
    expect((await api('POST', '/routes', token, { ...base, pathPrefix: '/admin/x' })).statusCode).toBe(400);
    expect((await api('POST', '/routes', token, { ...base, pathPrefix: '/' })).statusCode).toBe(400);
    const ok = await api('POST', '/routes', token, { ...base, pathPrefix: '/v1/things/' });
    expect(ok.json().route.pathPrefix).toBe('/v1/things');
    expect((await api('POST', '/routes', token, { ...base, pathPrefix: '/v1/things' })).statusCode).toBe(409);
  });

  it('blocks private upstreams when SSRF protection is on', async () => {
    const strict = await createTestContext({ ALLOW_PRIVATE_UPSTREAMS: 'false' }, { listenForInvalidation: false });
    try {
      const { token } = await register(strict.app, 'admin@x.io');
      const res = await strict.app.inject({
        method: 'POST',
        url: '/admin/api/routes',
        headers: bearer(token),
        payload: { name: 'meta', pathPrefix: '/meta', upstreamUrl: 'http://169.254.169.254/latest' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toMatch(/private/);
    } finally {
      await strict.close();
    }
  });
});
