import { inArray } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { tenants } from '../db/schema.js';

const OverviewQuery = z.object({ seconds: z.coerce.number().int().min(10).max(3600).default(120) });

const plugin: FastifyPluginAsync = async (app) => {
  const { db, metrics } = app.ctx;
  const openStreams = new Set<() => void>();
  app.addHook('onClose', async () => {
    for (const close of openStreams) close();
  });

  const snapshot = async (seconds: number) => {
    const [series, perTenant, recent] = await Promise.all([
      metrics.series(seconds),
      metrics.tenantTotals(60),
      metrics.recent(30),
    ]);
    const ids = [...perTenant.keys()];
    const names = ids.length
      ? await db.select({ id: tenants.id, name: tenants.name }).from(tenants).where(inArray(tenants.id, ids))
      : [];
    const nameOf = new Map(names.map((n) => [n.id, n.name]));
    const last60 = series.slice(-60);
    const sum = (f: 'allowed' | 'throttled' | 'rejected' | 'error') => last60.reduce((a, p) => a + p[f], 0);
    const lat = last60.filter((p) => p.avgLatencyMs !== null);
    const total = sum('allowed') + sum('throttled') + sum('rejected') + sum('error');
    return {
      totals: {
        requestsLastMinute: total,
        allowed: sum('allowed'),
        throttled: sum('throttled'),
        rejected: sum('rejected'),
        errors: sum('error'),
        throttleRate: total ? Math.round((sum('throttled') / total) * 1000) / 10 : 0,
        currentRps: series.at(-2) ? series.at(-2)!.allowed + series.at(-2)!.throttled + series.at(-2)!.rejected + series.at(-2)!.error : 0,
        avgLatencyMs: lat.length ? Math.round(lat.reduce((a, p) => a + (p.avgLatencyMs ?? 0), 0) / lat.length) : null,
      },
      series,
      topTenants: [...perTenant.entries()]
        .map(([id, v]) => ({ id, name: nameOf.get(id) ?? id, ...v }))
        .sort((a, b) => b.allowed + b.throttled - (a.allowed + a.throttled))
        .slice(0, 8),
      recent,
    };
  };

  app.get('/overview', { preHandler: app.authenticate }, async (req) => {
    const { seconds } = OverviewQuery.parse(req.query);
    return snapshot(seconds);
  });

  /** Server-Sent Events: pushes a fresh snapshot every second for the live dashboard. */
  app.get('/stream', { preHandler: app.authenticate }, async (req, reply) => {
    const { seconds } = OverviewQuery.parse(req.query);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    let closed = false;
    const send = async () => {
      if (closed) return;
      try {
        res.write(`event: snapshot\ndata: ${JSON.stringify(await snapshot(seconds))}\n\n`);
      } catch (err) {
        req.log.warn({ err }, 'metrics stream tick failed');
      }
    };
    await send();
    const timer = setInterval(() => void send(), 1000);
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      openStreams.delete(close);
      res.end();
    };
    openStreams.add(close);
    req.raw.on('close', close);
  });
};

export default plugin;
