import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { apiKeys, tenants } from '../db/schema.js';
import { notFound } from '../lib/errors.js';
import { generateApiKey } from '../lib/api-key.js';
import { publishInvalidation } from '../services/config-cache.js';
import { IdParams } from './plans.js';

const CreateKey = z.object({
  name: z.string().trim().min(1).max(100),
  /** Optional lifetime in days. */
  expiresInDays: z.number().int().min(1).max(3650).optional(),
});

const routes: FastifyPluginAsync = async (app) => {
  const { db, redis, cache } = app.ctx;
  const op = { preHandler: app.requireRole('OPERATOR') };

  /** Issues a key. The plaintext is returned exactly once and never stored. */
  app.post('/tenants/:id/keys', op, async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    const body = CreateKey.parse(req.body);
    if (!(await db.query.tenants.findFirst({ where: eq(tenants.id, id) }))) throw notFound('Tenant');
    const { key, prefix, hash } = generateApiKey();
    const [created] = await db
      .insert(apiKeys)
      .values({
        tenantId: id,
        name: body.name,
        prefix,
        hash,
        expiresAt: body.expiresInDays ? new Date(Date.now() + body.expiresInDays * 86_400_000) : null,
      })
      .returning({
        id: apiKeys.id,
        name: apiKeys.name,
        prefix: apiKeys.prefix,
        expiresAt: apiKeys.expiresAt,
        createdAt: apiKeys.createdAt,
      });
    reply.status(201);
    return { apiKey: created, secret: key };
  });

  /** Revocation is immediate across every gateway instance via cache invalidation. */
  app.post('/keys/:id/revoke', op, async (req) => {
    const { id } = IdParams.parse(req.params);
    const [revoked] = await db
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiKeys.id, id), isNull(apiKeys.revokedAt)))
      .returning({ id: apiKeys.id, revokedAt: apiKeys.revokedAt });
    if (!revoked) throw notFound('Active API key');
    await publishInvalidation(redis, cache);
    return { apiKey: revoked };
  });
};

export default routes;
