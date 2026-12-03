import bcrypt from 'bcryptjs';
import { count, eq } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { users, type User } from '../db/schema.js';
import { AppError, conflict, notFound, unauthorized } from '../lib/errors.js';
import { SESSION_COOKIE, type SessionUser } from '../plugins/auth.js';

const RegisterBody = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  name: z.string().trim().min(1).max(100),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128)
    .regex(/[A-Za-z]/, 'Password must contain a letter')
    .regex(/[0-9]/, 'Password must contain a number'),
});

const LoginBody = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1).max(128),
});

/** Valid hash compared against when an email is unknown, so response timing doesn't leak which emails exist. */
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser-not-a-real-password', 12);

export function publicUser(u: User) {
  return { id: u.id, email: u.email, name: u.name, role: u.role, createdAt: u.createdAt };
}

const routes: FastifyPluginAsync = async (app) => {
  const { db, config } = app.ctx;
  // Brute-force protection: 10 attempts per minute per IP (sliding window, exact).
  const authLimit = {
    preHandler: async (req: FastifyRequest) => {
      const d = await app.ctx.limiter
        .consume(`auth:${req.ip}`, { algorithm: 'SLIDING_WINDOW', limit: 10, windowSeconds: 60 })
        .catch(() => null);
      if (d && !d.allowed) throw new AppError(429, 'RATE_LIMITED', 'Too many sign-in attempts, try again shortly');
    },
  };

  const issueSession = async (reply: FastifyReply, u: User) => {
    const payload: SessionUser = { sub: u.id, email: u.email, name: u.name, role: u.role };
    const token = await reply.jwtSign(payload);
    reply.setCookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.NODE_ENV === 'production',
      path: '/',
      maxAge: 12 * 60 * 60,
    });
    return { token, user: publicUser(u) };
  };

  app.post('/register', authLimit, async (req, reply) => {
    const body = RegisterBody.parse(req.body);
    const existing = await db.query.users.findFirst({ where: eq(users.email, body.email) });
    if (existing) throw conflict('An account with this email already exists');
    // The very first account bootstraps the gateway as ADMIN; later sign-ups are VIEWERs
    // until an admin grants more access.
    const [{ total }] = (await db.select({ total: count() }).from(users)) as [{ total: number }];
    const [created] = await db
      .insert(users)
      .values({
        email: body.email,
        name: body.name,
        passwordHash: await bcrypt.hash(body.password, 12),
        role: total === 0 ? 'ADMIN' : 'VIEWER',
      })
      .returning();
    reply.status(201);
    return issueSession(reply, created!);
  });

  app.post('/login', authLimit, async (req, reply) => {
    const body = LoginBody.parse(req.body);
    const u = await db.query.users.findFirst({ where: eq(users.email, body.email) });
    // Compare against a dummy hash when the user doesn't exist to keep timing uniform.
    const ok = await bcrypt.compare(body.password, u?.passwordHash ?? DUMMY_HASH);
    if (!u || !ok) throw unauthorized('Invalid email or password');
    return issueSession(reply, u);
  });

  app.post('/logout', async (_req, reply) => {
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/me', { preHandler: app.authenticate }, async (req) => {
    const u = await db.query.users.findFirst({ where: eq(users.id, req.user.sub) });
    if (!u) throw notFound('User');
    return { user: publicUser(u) };
  });
};

export default routes;
