import { desc, eq, sql } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { apiKeys, plans, tenants } from '../db/schema.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { publishInvalidation } from '../services/config-cache.js';
import { IdParams } from './plans.js';

const slug = z
  .string()
  .trim()
  .toLowerCase()
  .min(2)
  .max(48)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase letters, numbers and single dashes');

const CreateTenant = z.object({ name: z.string().trim().min(1).max(100), slug, planId: z.string().min(1).max(64) });
const UpdateTenant = z
  .object({
    name: z.string().trim().min(1).max(100),
    planId: z.string().min(1).max(64),
    status: z.enum(['ACTIVE', 'SUSPENDED']),
  })
  .partial();

const routes: FastifyPluginAsync = async (app) => {
  const { db, redis, cache, limiter, metrics } = app.ctx;
  const op = { preHandler: app.requireRole('OPERATOR') };

  const assertPlan = async (planId: string) => {
    const plan = await db.query.plans.findFirst({ where: eq(plans.id, planId) });
    if (!plan) throw badRequest('Unknown plan');
    return plan;
  };

  app.get('/', { preHandler: app.authenticate }, async () => {
    const rows = await db
      .select({
        tenant: tenants,
        plan: { id: plans.id, name: plans.name, algorithm: plans.algorithm, limit: plans.limit, windowSeconds: plans.windowSeconds },
        activeKeys: sql<number>`(select count(*)::int from ${apiKeys} k where k.tenant_id = tenants.id and k.revoked_at is null)`,
      })
      .from(tenants)
      .innerJoin(plans, eq(tenants.planId, plans.id))
      .orderBy(desc(tenants.createdAt));
    const usage = await metrics.tenantTotals(60);
    return {
      data: rows.map((r) => ({
        ...r.tenant,
        plan: r.plan,
        activeKeys: r.activeKeys,
        lastMinute: usage.get(r.tenant.id) ?? { allowed: 0, throttled: 0 },
      })),
    };
  });

  app.get('/:id', { preHandler: app.authenticate }, async (req) => {
    const { id } = IdParams.parse(req.params);
    const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, id), with: { plan: true } });
    if (!tenant) throw notFound('Tenant');
    const keys = await db
      .select({
        id: apiKeys.id,
        name: apiKeys.name,
        prefix: apiKeys.prefix,
        lastUsedAt: apiKeys.lastUsedAt,
        expiresAt: apiKeys.expiresAt,
        revokedAt: apiKeys.revokedAt,
        createdAt: apiKeys.createdAt,
      })
      .from(apiKeys)
      .where(eq(apiKeys.tenantId, id))
      .orderBy(desc(apiKeys.createdAt));
    return { tenant, keys, series: await metrics.series(300, id) };
  });

  app.post('/', op, async (req, reply) => {
    const body = CreateTenant.parse(req.body);
    await assertPlan(body.planId);
    if (await db.query.tenants.findFirst({ where: eq(tenants.slug, body.slug) })) {
      throw conflict(`Slug "${body.slug}" is already in use`);
    }
    const [created] = await db.insert(tenants).values(body).returning();
    reply.status(201);
    return { tenant: created };
  });

  app.patch('/:id', op, async (req) => {
    const { id } = IdParams.parse(req.params);
    const body = UpdateTenant.parse(req.body);
    if (body.planId) await assertPlan(body.planId);
    const [updated] = await db
      .update(tenants)
      .set({ ...body, updatedAt: new Date() })
      .where(eq(tenants.id, id))
      .returning();
    if (!updated) throw notFound('Tenant');
    // A plan change takes effect on the next request on every gateway instance.
    if (body.planId) await limiter.reset(id);
    await publishInvalidation(redis, cache);
    return { tenant: updated };
  });

  /** Clears the tenant's current rate-limit counters (e.g. after a support escalation). */
  app.post('/:id/reset-limits', op, async (req) => {
    const { id } = IdParams.parse(req.params);
    if (!(await db.query.tenants.findFirst({ where: eq(tenants.id, id) }))) throw notFound('Tenant');
    await limiter.reset(id);
    return { reset: true };
  });

  app.delete('/:id', { preHandler: app.requireRole('ADMIN') }, async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    const deleted = await db.delete(tenants).where(eq(tenants.id, id)).returning({ id: tenants.id });
    if (deleted.length === 0) throw notFound('Tenant');
    await limiter.reset(id);
    await publishInvalidation(redis, cache);
    reply.status(204);
  });
};

export default routes;
