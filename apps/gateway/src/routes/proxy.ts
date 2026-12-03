import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { apiKeys } from '../db/schema.js';
import { extractApiKey, looksLikeApiKey } from '../lib/api-key.js';
import type { LimitDecision } from '../lib/limiter.js';
import type { Outcome } from '../services/metrics.js';

/** Request headers never forwarded upstream. */
const STRIP_REQUEST = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'expect',
  'content-length',
  'x-api-key',
  'cookie',
]);

/** Response headers never passed back (fetch already decoded the body). */
const STRIP_RESPONSE = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-encoding',
  'content-length',
  'set-cookie',
]);

function setRateLimitHeaders(reply: FastifyReply, d: LimitDecision, policy: string) {
  const resetSeconds = Math.ceil(d.resetMs / 1000);
  reply.header('ratelimit-limit', d.limit);
  reply.header('ratelimit-remaining', d.remaining);
  reply.header('ratelimit-reset', resetSeconds);
  reply.header('ratelimit-policy', policy);
  // Legacy names many clients still read.
  reply.header('x-ratelimit-limit', d.limit);
  reply.header('x-ratelimit-remaining', d.remaining);
  reply.header('x-ratelimit-reset', resetSeconds);
}

const routes: FastifyPluginAsync = async (app) => {
  const { cache, limiter, metrics, db, redis, config } = app.ctx;

  // Pass bodies through untouched, whatever their content type.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 10 * 1024 * 1024 }, (_req, body, done) => done(null, body));

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const started = performance.now();
    const url = new URL(req.url, 'http://gateway.local');
    const path = url.pathname;
    let outcome: Outcome = 'rejected';
    // Filled in as the request progresses; recorded in metrics however it ends.
    const meta: { tenantId?: string; tenantName?: string; routeName?: string; remaining?: number } = {};

    const finish = (status: number, body?: unknown) => {
      void metrics
        .record({
          id: req.id,
          time: new Date().toISOString(),
          method: req.method,
          path,
          status,
          outcome,
          latencyMs: performance.now() - started,
          ...meta,
        })
        .catch((err: Error) => req.log.warn({ err }, 'metrics write failed'));
      if (body !== undefined) return reply.status(status).send(body);
      return reply;
    };
    const fail = (status: number, code: string, message: string) =>
      finish(status, { error: { code, message, requestId: req.id } });

    reply.header('x-request-id', req.id);

    // 1. Route
    const route = await cache.matchRoute(path);
    if (!route) return fail(404, 'ROUTE_NOT_FOUND', `No route matches ${path}`);
    meta.routeName = route.name;

    // 2. Authenticate the API key
    const presented = extractApiKey(req.headers);
    if (!presented) return fail(401, 'MISSING_API_KEY', 'Provide an API key in the x-api-key header');
    const resolved = looksLikeApiKey(presented) ? await cache.resolveKey(presented) : null;
    if (!resolved || (resolved.expiresAt && resolved.expiresAt.getTime() <= Date.now())) {
      return fail(401, 'INVALID_API_KEY', 'The API key is invalid, revoked or expired');
    }
    meta.tenantId = resolved.tenant.id;
    meta.tenantName = resolved.tenant.name;
    if (resolved.tenant.status !== 'ACTIVE') {
      return fail(403, 'TENANT_SUSPENDED', 'This account is suspended');
    }

    // 3. Enforce the tenant's rate limit (shared across all its keys and gateway replicas)
    const { plan } = resolved;
    const policyHeader = `${plan.limit};w=${plan.windowSeconds}${plan.algorithm === 'TOKEN_BUCKET' ? `;burst=${plan.burst ?? plan.limit}` : ''}`;
    try {
      const decision = await limiter.consume(resolved.tenant.id, plan, route.cost);
      meta.remaining = decision.remaining;
      setRateLimitHeaders(reply, decision, policyHeader);
      if (!decision.allowed) {
        outcome = 'throttled';
        reply.header('retry-after', Math.max(1, Math.ceil(decision.retryAfterMs / 1000)));
        return fail(
          429,
          'RATE_LIMITED',
          `Rate limit exceeded for plan "${plan.name}" (${plan.limit} requests / ${plan.windowSeconds}s). Retry after ${Math.ceil(decision.retryAfterMs / 1000)}s.`,
        );
      }
    } catch (err) {
      req.log.error({ err }, 'rate limiter unavailable');
      if (!config.FAIL_OPEN) {
        outcome = 'error';
        return fail(503, 'RATE_LIMITER_UNAVAILABLE', 'Rate limiting is temporarily unavailable');
      }
      reply.header('x-ratelimit-degraded', 'true');
    }

    // Debounced "last used" tracking: at most one DB write per key per minute.
    void redis
      .set(`gk:lastused:${resolved.keyId}`, '1', 'EX', 60, 'NX')
      .then((ok) => ok && db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, resolved.keyId)))
      .catch(() => undefined);

    // 4. Forward to the upstream
    const suffix = route.stripPrefix ? path.slice(route.pathPrefix.length) || '/' : path;
    const target = `${route.upstreamUrl.replace(/\/$/, '')}${suffix.startsWith('/') ? suffix : `/${suffix}`}${url.search}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || STRIP_REQUEST.has(k)) continue;
      if (k === 'authorization' && typeof v === 'string' && /^Bearer\s+gk_/i.test(v)) continue;
      headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    }
    headers.set('x-request-id', req.id);
    headers.set('x-forwarded-for', [req.headers['x-forwarded-for'], req.ip].filter(Boolean).join(', '));
    headers.set('x-forwarded-host', req.headers.host ?? '');
    headers.set('x-forwarded-proto', req.protocol);
    headers.set('x-gateway-tenant-id', resolved.tenant.id);
    headers.set('x-gateway-tenant', resolved.tenant.slug);

    let upstream: Response;
    try {
      upstream = await fetch(target, {
        method: req.method,
        headers,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : (req.body as Buffer | undefined),
        redirect: 'manual',
        signal: AbortSignal.timeout(route.timeoutMs),
      });
    } catch (err) {
      outcome = 'error';
      const timedOut = (err as Error).name === 'TimeoutError';
      return fail(
        timedOut ? 504 : 502,
        timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE',
        timedOut ? `Upstream did not respond within ${route.timeoutMs}ms` : 'Upstream service is unreachable',
      );
    }

    outcome = upstream.status >= 500 ? 'error' : 'allowed';
    upstream.headers.forEach((value, key) => {
      if (!STRIP_RESPONSE.has(key) && !key.startsWith('ratelimit') && !key.startsWith('x-ratelimit')) reply.header(key, value);
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    reply.header('x-upstream-latency-ms', Math.round(performance.now() - started));
    return finish(upstream.status, body);
  };

  app.all('/*', handler);
  app.all('/', handler);
};

export default routes;
