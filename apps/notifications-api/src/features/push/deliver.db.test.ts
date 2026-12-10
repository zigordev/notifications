import { randomUUID } from 'node:crypto';
import { metrics } from '@opentelemetry/api';
import { outcomeTopicOf } from '@zigordev/notifications-events';
import { createLogger } from '@zigordev/otel';
import { type CapturedLogs, captureLogs } from '@zigordev/test/app';
import { useTestDatabase } from '@zigordev/test/postgres';
import { eq, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eventsOutbox, pushAttempts, pushes } from '../../db/schema.ts';
import { createPushMetrics } from '../../metrics.ts';
import { deliverPush, failPushDeadLetter, type PushDeliveryDependencies } from './deliver.ts';
import type {
  OutgoingPush,
  PushFailureKind,
  PushProvider,
  PushSendFailure,
  SentPush,
} from './provider.ts';
import { findPush, insertPush, recordPushAttempt } from './repository.ts';

const database = useTestDatabase();
const producer = 'shop-api';
const token = 'fcm-token-that-must-stay-private';
const title = 'A title that must stay private';
const body = 'A body that must stay private';
let pool: pg.Pool;
let db: NodePgDatabase<Record<string, unknown>>;
let logs: CapturedLogs;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: database.url, max: 3 });
  db = drizzle({ client: pool, casing: 'snake_case' });
});

afterAll(async () => {
  await pool?.end();
});

function failure(kind: PushFailureKind): PushSendFailure {
  return { kind, statusCode: 503, errorCode: 'UNAVAILABLE', detail: `${kind} for a test` };
}

class Scripted implements PushProvider {
  readonly name = 'fcm';
  readonly sent: OutgoingPush[] = [];
  readonly #answers: Array<SentPush | PushSendFailure>;

  constructor(...answers: Array<SentPush | PushSendFailure>) {
    this.#answers = answers;
  }

  canSend(): boolean {
    return true;
  }

  async send(_app: string, push: OutgoingPush): Promise<SentPush> {
    this.sent.push(push);
    const next = this.#answers.shift() ?? { messageId: `projects/x/messages/${randomUUID()}` };
    if ('kind' in next) {
      throw next;
    }
    return next;
  }

  classify(error: unknown): PushSendFailure {
    return error as PushSendFailure;
  }
}

function dependencies(provider: PushProvider): PushDeliveryDependencies {
  logs = captureLogs();
  return {
    db,
    provider,
    logger: createLogger({ service: 'notifications-api', level: 'debug', destination: logs }),
    metrics: createPushMetrics(metrics.getMeter('notifications-api-test'), [producer]),
  };
}

async function queued(): Promise<{ id: string; requestId: string; deviceId: string }> {
  const requestId = randomUUID();
  const deviceId = `phone-${randomUUID()}`;
  const stored = await insertPush(db, {
    producer,
    requestId,
    deviceId,
    platform: 'android',
    token,
    title,
    body,
    data: { orderId: '42' },
  });
  if (stored === undefined) {
    throw new Error('the push was not stored');
  }
  return { id: stored.id, requestId, deviceId };
}

async function outcomesOf(requestId: string) {
  const rows = await db
    .select({ topic: eventsOutbox.topic, key: eventsOutbox.key, value: eventsOutbox.value })
    .from(eventsOutbox)
    .where(sql`${eventsOutbox.value} -> 'data' ->> 'requestId' = ${requestId}`);
  return rows.map((row) => ({ ...row, value: row.value as Record<string, unknown> }));
}

async function attemptsOf(pushId: string) {
  return db
    .select({
      outcome: pushAttempts.outcome,
      provider: pushAttempts.provider,
      statusCode: pushAttempts.statusCode,
      providerMessageId: pushAttempts.providerMessageId,
    })
    .from(pushAttempts)
    .where(eq(pushAttempts.pushId, pushId))
    .orderBy(pushAttempts.createdAt, pushAttempts.id);
}

async function deferred(pushId: string, times: number): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await recordPushAttempt(db, {
      pushId,
      outcome: 'deferred',
      provider: 'fcm',
      statusCode: 503,
      errorCode: 'UNAVAILABLE',
      providerMessageId: undefined,
      detail: 'busy',
      durationMs: 5,
    });
  }
}

function leaked(): boolean {
  const text = JSON.stringify(logs.lines);
  return text.includes(token) || text.includes(title) || text.includes(body);
}

describe('deliverPush', () => {
  it('sends a queued push, and adds push.sent to the outbox in the same step', async () => {
    const provider = new Scripted({ messageId: 'projects/x/messages/1' });
    const push = await queued();

    expect(await deliverPush(push.id, dependencies(provider))).toBe('completed');

    expect(provider.sent).toEqual([
      { platform: 'android', token, title, body, data: { orderId: '42' } },
    ]);
    expect((await findPush(db, push.id))?.status).toBe('sent');
    expect(await attemptsOf(push.id)).toEqual([
      {
        outcome: 'sent',
        provider: 'fcm',
        statusCode: 200,
        providerMessageId: 'projects/x/messages/1',
      },
    ]);
    expect(await outcomesOf(push.requestId)).toEqual([
      {
        topic: outcomeTopicOf(producer),
        key: push.requestId,
        value: expect.objectContaining({
          type: 'push.sent',
          version: 1,
          data: {
            requestId: push.requestId,
            deviceId: push.deviceId,
            sentAt: expect.any(String),
            attempts: 1,
          },
        }),
      },
    ]);
    expect(logs.find('push.sent')).toEqual([
      expect.objectContaining({ pushId: push.id, producer, attempt: 1 }),
    ]);
    expect(leaked()).toBe(false);
  });

  it('counts the earlier attempts in the outcome', async () => {
    const push = await queued();
    await deferred(push.id, 2);

    await deliverPush(push.id, dependencies(new Scripted()));

    expect((await outcomesOf(push.requestId))[0]?.value).toMatchObject({
      data: { attempts: 3 },
    });
  });

  it('does nothing for a push that is gone or already final', async () => {
    const provider = new Scripted();
    const push = await queued();
    await deliverPush(push.id, dependencies(provider));

    expect(await deliverPush(push.id, dependencies(provider))).toBe('completed');
    expect(await deliverPush(randomUUID(), dependencies(provider))).toBe('completed');
    expect(provider.sent).toHaveLength(1);
  });

  it('asks for another try when FCM is busy, and says so', async () => {
    const push = await queued();

    expect(await deliverPush(push.id, dependencies(new Scripted(failure('deferred'))))).toBe(
      'failed'
    );

    expect((await findPush(db, push.id))?.status).toBe('queued');
    expect(await attemptsOf(push.id)).toEqual([
      expect.objectContaining({ outcome: 'deferred', statusCode: 503 }),
    ]);
    expect(logs.find('push.retry_scheduled')).toEqual([
      expect.objectContaining({ pushId: push.id, attempt: 1, statusCode: 503 }),
    ]);
    expect(await outcomesOf(push.requestId)).toEqual([]);
  });

  it('gives up on the fifth busy answer', async () => {
    const push = await queued();
    await deferred(push.id, 4);

    expect(await deliverPush(push.id, dependencies(new Scripted(failure('deferred'))))).toBe(
      'deadletter'
    );
  });

  it.each(['rejected', 'unregistered', 'invalid_token', 'not_configured'] as const)(
    'gives up at once on a push FCM calls %s',
    async (kind) => {
      const push = await queued();

      expect(await deliverPush(push.id, dependencies(new Scripted(failure(kind))))).toBe(
        'deadletter'
      );
      expect(await attemptsOf(push.id)).toEqual([expect.objectContaining({ outcome: kind })]);
    }
  );

  it('gives up on a push whose token and texts the retention job already deleted', async () => {
    const provider = new Scripted();
    const push = await queued();
    await db
      .update(pushes)
      .set({ token: null, title: null, body: null })
      .where(eq(pushes.id, push.id));

    expect(await deliverPush(push.id, dependencies(provider))).toBe('deadletter');
    expect(provider.sent).toEqual([]);
    expect(await attemptsOf(push.id)).toEqual([expect.objectContaining({ outcome: 'rejected' })]);
  });
});

describe('failPushDeadLetter', () => {
  it('fails the push with the reason of its last attempt, and tells the product', async () => {
    const push = await queued();
    await deliverPush(push.id, dependencies(new Scripted(failure('unregistered'))));

    await failPushDeadLetter(push.id, dependencies(new Scripted()));

    expect(await findPush(db, push.id)).toMatchObject({
      status: 'failed',
      failureReason: 'unregistered',
    });
    expect(await outcomesOf(push.requestId)).toEqual([
      {
        topic: outcomeTopicOf(producer),
        key: push.requestId,
        value: expect.objectContaining({
          type: 'push.failed',
          data: {
            requestId: push.requestId,
            deviceId: push.deviceId,
            failedAt: expect.any(String),
            attempts: 1,
            reason: 'unregistered',
          },
        }),
      },
    ]);
    expect(logs.find('push.dead_lettered')).toEqual([
      expect.objectContaining({ level: 'info', reason: 'unregistered' }),
    ]);
  });

  it('calls five busy answers attempts_exhausted, and logs it as an error', async () => {
    const push = await queued();
    await deferred(push.id, 5);

    await failPushDeadLetter(push.id, dependencies(new Scripted()));

    expect((await findPush(db, push.id))?.failureReason).toBe('attempts_exhausted');
    expect(logs.find('push.dead_lettered')).toEqual([
      expect.objectContaining({ level: 'error', reason: 'attempts_exhausted' }),
    ]);
  });

  it('calls a push that pg-boss gave up on before its fifth try retry_limit_reached', async () => {
    const push = await queued();

    await failPushDeadLetter(push.id, dependencies(new Scripted()));

    expect(await findPush(db, push.id)).toMatchObject({
      status: 'failed',
      failureReason: 'retry_limit_reached',
    });
    expect((await outcomesOf(push.requestId))[0]?.value).toMatchObject({
      data: { attempts: 0, reason: 'retry_limit_reached' },
    });
  });

  it('leaves a push that is already final as it is', async () => {
    const push = await queued();
    await deliverPush(push.id, dependencies(new Scripted()));

    await failPushDeadLetter(push.id, dependencies(new Scripted()));

    expect((await findPush(db, push.id))?.status).toBe('sent');
    expect(logs.find('push.dead_lettered')).toEqual([]);
    expect(await outcomesOf(push.requestId)).toHaveLength(1);
  });
});
