import { relations } from 'drizzle-orm';
import { boolean, index, integer, pgEnum, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { newId } from '../lib/ids.js';

export const roleEnum = pgEnum('role', ['ADMIN', 'OPERATOR', 'VIEWER']);
export const algorithmEnum = pgEnum('algorithm', ['TOKEN_BUCKET', 'SLIDING_WINDOW', 'FIXED_WINDOW']);
export const tenantStatusEnum = pgEnum('tenant_status', ['ACTIVE', 'SUSPENDED']);

export type Role = (typeof roleEnum.enumValues)[number];

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** Dashboard operators (control plane). */
export const users = pgTable('users', {
  id: text('id').primaryKey().$defaultFn(() => newId('usr')),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  role: roleEnum('role').notNull().default('VIEWER'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

/** A rate-limit policy that tenants subscribe to. */
export const plans = pgTable('plans', {
  id: text('id').primaryKey().$defaultFn(() => newId('pln')),
  name: text('name').notNull().unique(),
  algorithm: algorithmEnum('algorithm').notNull(),
  limit: integer('limit').notNull(),
  windowSeconds: integer('window_seconds').notNull(),
  /** Token-bucket capacity (burst). Null = same as limit. */
  burst: integer('burst'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** A customer of the API. All of a tenant's keys share its rate limit. */
export const tenants = pgTable(
  'tenants',
  {
    id: text('id').primaryKey().$defaultFn(() => newId('ten')),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    planId: text('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'restrict' }),
    status: tenantStatusEnum('status').notNull().default('ACTIVE'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('tenants_plan_idx').on(t.planId)],
);

/** API key. Only a SHA-256 hash is stored; the plaintext is shown once at creation. */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: text('id').primaryKey().$defaultFn(() => newId('key')),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** First characters of the key, safe to display (e.g. "gk_live_ab12"). */
    prefix: text('prefix').notNull(),
    hash: text('hash').notNull().unique(),
    lastUsedAt: ts('last_used_at'),
    expiresAt: ts('expires_at'),
    revokedAt: ts('revoked_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('api_keys_tenant_idx').on(t.tenantId)],
);

/** Maps a public path prefix to an upstream service. */
export const routes = pgTable('routes', {
  id: text('id').primaryKey().$defaultFn(() => newId('rte')),
  name: text('name').notNull(),
  /** Public prefix, e.g. "/orders". Longest match wins. */
  pathPrefix: text('path_prefix').notNull().unique(),
  upstreamUrl: text('upstream_url').notNull(),
  /** Remove the prefix before forwarding (/orders/42 → /42). */
  stripPrefix: boolean('strip_prefix').notNull().default(false),
  /** Rate-limit units consumed per request (expensive endpoints cost more). */
  cost: integer('cost').notNull().default(1),
  timeoutMs: integer('timeout_ms').notNull().default(10000),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const plansRelations = relations(plans, ({ many }) => ({ tenants: many(tenants) }));
export const tenantsRelations = relations(tenants, ({ one, many }) => ({
  plan: one(plans, { fields: [tenants.planId], references: [plans.id] }),
  apiKeys: many(apiKeys),
}));
export const apiKeysRelations = relations(apiKeys, ({ one }) => ({
  tenant: one(tenants, { fields: [apiKeys.tenantId], references: [tenants.id] }),
}));

export type User = typeof users.$inferSelect;
export type Plan = typeof plans.$inferSelect;
export type Tenant = typeof tenants.$inferSelect;
export type ApiKey = typeof apiKeys.$inferSelect;
export type Route = typeof routes.$inferSelect;
