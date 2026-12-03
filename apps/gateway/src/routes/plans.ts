import { asc, count, eq, sql } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { plans, tenants } from '../db/schema.js';
import { conflict, notFound } from '../lib/errors.js';
import { publishInvalidation } from '../services/config-cache.js';

export const IdParams = z.object({ id: z.string().min(1).max(64) });

const PlanFields = z.object({
  name: z.string().trim().min(1).max(60),
  algorithm: z.enum(['TOKEN_BUCKET', 'SLIDING_WINDOW', 'FIXED_WINDOW']),
  limit: z.number().int().min(1).max(1_000_000),
  windowSeconds: z.number().int().min(1).max(86_400),
  burst: z.number().int().min(1).max(10_000_000).nullable().optional(),
});

const CreatePlan = PlanFields.refine((p) => p.algorithm !== 'SLIDING_WINDOW' || p.limit <= 100_000, {
  message: 'Sliding window log is exact but stores one entry per request; keep limit ≤ 100,000',
  path: ['limit'],
});
const UpdatePlan = PlanFields.partial();

const routes: FastifyPluginAsync = async (app) => {
  const { db, redis, cache } = app.ctx;
  const op = { preHandler: app.requireRole('OPERATOR') };

  app.get('/', { preHandler: app.authenticate }, async () => {
    const rows = await db
      .select({
        plan: plans,
        tenantCount: sql<number>`(select count(*)::int from ${tenants} t where t.plan_id = plans.id)`,
      })
      .from(plans)
      .orderBy(asc(plans.limit));
    return { data: rows.map((r) => ({ ...r.plan, tenantCount: r.tenantCount })) };
  });

  app.post('/', op, async (req, reply) => {
    const body = CreatePlan.parse(req.body);
    const exists = await db.query.plans.findFirst({ where: eq(plans.name, body.name) });
    if (exists) throw conflict(`A plan named "${body.name}" already exists`);
    const [created] = await db.insert(plans).values(body).returning();
    reply.status(201);
    return { plan: created };
  });

  app.patch('/:id', op, async (req) => {
    const { id } = IdParams.parse(req.params);
    const body = UpdatePlan.parse(req.body);
    const [updated] = await db
      .update(plans)
      .set({ ...body, updatedAt: new Date() })
      .where(eq(plans.id, id))
      .returning();
    if (!updated) throw notFound('Plan');
    await publishInvalidation(redis, cache);
    return { plan: updated };
  });

  app.delete('/:id', { preHandler: app.requireRole('ADMIN') }, async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    const [{ inUse }] = (await db.select({ inUse: count() }).from(tenants).where(eq(tenants.planId, id))) as [{ inUse: number }];
    if (inUse > 0) throw conflict(`Plan is used by ${inUse} tenant(s); move them to another plan first`);
    const deleted = await db.delete(plans).where(eq(plans.id, id)).returning({ id: plans.id });
    if (deleted.length === 0) throw notFound('Plan');
    reply.status(204);
  });
};

export default routes;
