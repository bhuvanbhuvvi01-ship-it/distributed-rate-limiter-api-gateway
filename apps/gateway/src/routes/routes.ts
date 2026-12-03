import { asc, eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { routes as routeTable } from '../db/schema.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { assertSafeDestination } from '../lib/url-guard.js';
import { publishInvalidation } from '../services/config-cache.js';
import { IdParams } from './plans.js';

const pathPrefix = z
  .string()
  .trim()
  .max(200)
  .regex(/^\/[A-Za-z0-9\-._~/]*$/, 'Path prefix must start with "/" and contain only URL-safe characters')
  .refine((p) => !p.startsWith('/admin') && p !== '/health', 'This prefix is reserved by the gateway')
  .refine((p) => p !== '/', 'Use a specific prefix, not "/"')
  .transform((p) => (p.length > 1 ? p.replace(/\/+$/, '') : p));

const RouteFields = z.object({
  name: z.string().trim().min(1).max(100),
  pathPrefix,
  upstreamUrl: z.string().trim().url().max(2048),
  stripPrefix: z.boolean().default(false),
  cost: z.number().int().min(1).max(1000).default(1),
  timeoutMs: z.number().int().min(100).max(60_000).default(10_000),
  isActive: z.boolean().default(true),
});

const plugin: FastifyPluginAsync = async (app) => {
  const { db, redis, cache, config } = app.ctx;
  const op = { preHandler: app.requireRole('OPERATOR') };

  const checkUpstream = async (url: string) => {
    try {
      await assertSafeDestination(url, config.ALLOW_PRIVATE_UPSTREAMS);
    } catch (err) {
      throw badRequest((err as Error).message);
    }
  };

  app.get('/', { preHandler: app.authenticate }, async () => ({
    data: await db.select().from(routeTable).orderBy(asc(routeTable.pathPrefix)),
  }));

  app.post('/', op, async (req, reply) => {
    const body = RouteFields.parse(req.body);
    await checkUpstream(body.upstreamUrl);
    if (await db.query.routes.findFirst({ where: eq(routeTable.pathPrefix, body.pathPrefix) })) {
      throw conflict(`A route for ${body.pathPrefix} already exists`);
    }
    const [created] = await db.insert(routeTable).values(body).returning();
    await publishInvalidation(redis, cache);
    reply.status(201);
    return { route: created };
  });

  app.patch('/:id', op, async (req) => {
    const { id } = IdParams.parse(req.params);
    const body = RouteFields.partial().parse(req.body);
    if (body.upstreamUrl) await checkUpstream(body.upstreamUrl);
    const [updated] = await db
      .update(routeTable)
      .set({ ...body, updatedAt: new Date() })
      .where(eq(routeTable.id, id))
      .returning()
      .catch((err: { code?: string }) => {
        if (err.code === '23505') throw conflict('Another route already uses that path prefix');
        throw err;
      });
    if (!updated) throw notFound('Route');
    await publishInvalidation(redis, cache);
    return { route: updated };
  });

  app.delete('/:id', op, async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    const deleted = await db.delete(routeTable).where(eq(routeTable.id, id)).returning({ id: routeTable.id });
    if (deleted.length === 0) throw notFound('Route');
    await publishInvalidation(redis, cache);
    reply.status(204);
  });
};

export default plugin;
