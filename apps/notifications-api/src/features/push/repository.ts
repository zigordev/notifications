import type { Database } from '@zigordev/events';
import type { PushFailureReason } from '@zigordev/notifications-events';
import { and, count, eq, sql } from 'drizzle-orm';
import { type PushAttemptOutcome, pushAttempts, pushes } from '../../db/schema.ts';

export type PushRow = typeof pushes.$inferSelect;
export type NewPush = typeof pushes.$inferInsert;

export interface StoredPush {
  readonly id: string;
  readonly producer: string;
  readonly requestId: string;
  readonly deviceId: string;
}

const storedColumns = {
  id: pushes.id,
  producer: pushes.producer,
  requestId: pushes.requestId,
  deviceId: pushes.deviceId,
};

export async function insertPush(db: Database, push: NewPush): Promise<StoredPush | undefined> {
  const [created] = await db
    .insert(pushes)
    .values(push)
    .onConflictDoNothing({ target: [pushes.producer, pushes.requestId] })
    .returning(storedColumns);
  return created;
}

export async function findPush(db: Database, id: string): Promise<PushRow | undefined> {
  const [push] = await db.select().from(pushes).where(eq(pushes.id, id));
  return push;
}

export interface NewPushAttempt {
  readonly pushId: string;
  readonly outcome: PushAttemptOutcome;
  readonly provider: string;
  readonly statusCode: number | undefined;
  readonly errorCode: string | undefined;
  readonly providerMessageId: string | undefined;
  readonly detail: string | undefined;
  readonly durationMs: number;
}

export async function recordPushAttempt(db: Database, attempt: NewPushAttempt): Promise<void> {
  await db.insert(pushAttempts).values({ ...attempt });
}

export interface PushAttemptCounts {
  readonly total: number;
  readonly deferred: number;
}

export async function countPushAttempts(db: Database, pushId: string): Promise<PushAttemptCounts> {
  const [counts = { total: 0, deferred: 0 }] = await db
    .select({
      total: count(),
      deferred: count(sql`case when ${pushAttempts.outcome} = 'deferred' then 1 end`),
    })
    .from(pushAttempts)
    .where(eq(pushAttempts.pushId, pushId));
  return counts;
}

export async function lastPushAttempt(
  db: Database,
  pushId: string
): Promise<PushAttemptOutcome | undefined> {
  const [row] = await db
    .select({ outcome: pushAttempts.outcome })
    .from(pushAttempts)
    .where(eq(pushAttempts.pushId, pushId))
    .orderBy(sql`${pushAttempts.createdAt} desc`, sql`${pushAttempts.id} desc`)
    .limit(1);
  return row?.outcome;
}

export async function markPushSent(
  db: Database,
  id: string,
  sentAt: Date
): Promise<StoredPush | undefined> {
  const [row] = await db
    .update(pushes)
    .set({ status: 'sent', sentAt })
    .where(and(eq(pushes.id, id), eq(pushes.status, 'queued')))
    .returning(storedColumns);
  return row;
}

export async function markPushFailed(
  db: Database,
  id: string,
  failedAt: Date,
  reason: PushFailureReason
): Promise<StoredPush | undefined> {
  const [row] = await db
    .update(pushes)
    .set({ status: 'failed', failedAt, failureReason: reason })
    .where(and(eq(pushes.id, id), eq(pushes.status, 'queued')))
    .returning(storedColumns);
  return row;
}
