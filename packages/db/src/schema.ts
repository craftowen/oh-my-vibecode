import { relations } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { account, session, user } from "./auth-schema";

/** Better Auth's own tables. Generated — the only hand edits allowed in
 * auth-schema.ts are additive indexes backed by query/cost tests (see
 * AGENTS.md → Constraints). */
export * from "./auth-schema";

/**
 * Rate-limit counters.
 *
 * The shape matches what Better Auth expects from `rateLimit.storage: "database"`,
 * so the same table backs both its own /api/auth/* limiter and the limiter this
 * kit applies to its login/signup actions (`app/lib/rate-limit.server.ts`).
 * Workers isolates are short-lived and not shared, so in-memory counting would
 * reset constantly — this has to live in D1.
 */
export const rateLimit = sqliteTable("rateLimit", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: integer("lastRequest").notNull(),
}, (table) => [index("rateLimit_lastRequest_idx").on(table.lastRequest)]);

/** Lets Better Auth load a session with its user (every signed-in request) and
 * a user with their accounts (every sign-in) in one query instead of two — see
 * `advanced.database.joins` in auth.server.ts. Not part of the SQL schema. */
export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, { fields: [session.userId], references: [user.id] }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, { fields: [account.userId], references: [user.id] }),
}));
