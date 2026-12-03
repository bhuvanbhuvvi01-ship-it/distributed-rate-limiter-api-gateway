import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

const SimulateBody = z.object({
  apiKey: z.string().min(1).max(200),
  path: z.string().trim().regex(/^\/[^\s]*$/, 'Path must start with "/"').max(500),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
  requests: z.number().int().min(1).max(500),
  concurrency: z.number().int().min(1).max(50).default(10),
});

/**
 * Traffic simulator: fires a burst of real requests through the full gateway pipeline
 * (key auth → rate limiter → upstream proxy) so operators can watch throttling live.
 * Requests are injected in-process, so no extra network hops or open ports are needed.
 */
const plugin: FastifyPluginAsync = async (app) => {
  app.post('/', { preHandler: app.requireRole('OPERATOR') }, async (req) => {
    const body = SimulateBody.parse(req.body);
    const root = app.ctx.rootServer();
    const statuses: Record<string, number> = {};
    const started = performance.now();
    let next = 0;
    let firstThrottleAt: number | null = null;

    const worker = async () => {
      while (next < body.requests) {
        const index = next++;
        const res = await root.inject({
          method: body.method,
          url: body.path,
          headers: { 'x-api-key': body.apiKey, 'x-simulated': 'true' },
          payload: ['GET', 'DELETE'].includes(body.method) ? undefined : { simulated: true, index },
        });
        statuses[res.statusCode] = (statuses[res.statusCode] ?? 0) + 1;
        if (res.statusCode === 429 && firstThrottleAt === null) firstThrottleAt = index + 1;
      }
    };
    await Promise.all(Array.from({ length: Math.min(body.concurrency, body.requests) }, worker));

    return {
      requests: body.requests,
      durationMs: Math.round(performance.now() - started),
      allowed: Object.entries(statuses)
        .filter(([s]) => Number(s) < 400)
        .reduce((a, [, n]) => a + n, 0),
      throttled: statuses['429'] ?? 0,
      firstThrottledRequest: firstThrottleAt,
      statuses,
    };
  });
};

export default plugin;
