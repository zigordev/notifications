import { metrics } from '@opentelemetry/api';
import { createEnvelope, type Database } from '@zigordev/events';
import { type PushRequest, pushRequested } from '@zigordev/notifications-events';
import { createLogger } from '@zigordev/otel';
import { type CapturedLogs, captureLogs } from '@zigordev/test/app';
import { useTestDatabase } from '@zigordev/test/postgres';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPushMetrics } from '../../metrics.ts';
import { createProducers, type Producer } from '../../producers.ts';
import { acceptPush, type PushAcceptDependencies } from './service.ts';

const database = useTestDatabase();
const producers = createProducers([{ app: 'shop-api', senders: ['shop@zigordev.test'] }]);
const shop = producers.all[0] as Producer;
let pool: pg.Pool;
let db: Database;
let logs: CapturedLogs;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: database.url, max: 2 });
  db = drizzle({ client: pool, casing: 'snake_case' });
});

afterAll(async () => {
  await pool.end();
});

function dependencies(
  send: PushAcceptDependencies['boss']['send'],
  configured = true
): PushAcceptDependencies {
  logs = captureLogs();
  return {
    boss: { send },
    provider: { canSend: () => configured },
    metrics: createPushMetrics(metrics.getMeter('notifications-api-test'), ['shop-api']),
    logger: createLogger({ service: 'notifications-api', destination: logs }),
    retryPolicy: { retryDelaySeconds: 60, retryDelayMaxSeconds: 300 },
  };
}

function envelope(change: Partial<PushRequest> = {}) {
  return createEnvelope(pushRequested, {
    device: { id: 'phone-1', platform: 'android', token: 'fcm-token' },
    title: 'Hello',
    body: 'World',
    ...change,
  });
}

async function count(table: 'pushes' | 'events_outbox', requestId: string): Promise<number> {
  const where = table === 'pushes' ? 'request_id = $1' : "value -> 'data' ->> 'requestId' = $1";
  const { rows } = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM ${table} WHERE ${where}`,
    [requestId]
  );
  return rows[0]?.count ?? 0;
}

describe('acceptPush', () => {
  it('stores the push and queues its delivery in the same step', async () => {
    const event = envelope({ data: { orderId: '42' }, tags: { kind: 'order' } });
    const queued: unknown[][] = [];
    const deps = dependencies((async (...args: unknown[]) => {
      queued.push(args);
      return 'job';
    }) as PushAcceptDependencies['boss']['send']);

    expect(await db.transaction((tx) => acceptPush(tx, shop, event, deps))).toBe('created');

    expect(queued).toEqual([
      [
        'push-deliveries',
        { pushId: expect.any(String) },
        expect.objectContaining({
          retryLimit: 20,
          retryDelay: 60,
          retryBackoff: true,
          retryDelayMax: 300,
          expireInSeconds: 60,
        }),
      ],
    ]);
    const { rows } = await pool.query(
      'SELECT device_id, platform, token, title, body, data, tags, status FROM pushes WHERE request_id = $1',
      [event.id]
    );
    expect(rows).toEqual([
      {
        device_id: 'phone-1',
        platform: 'android',
        token: 'fcm-token',
        title: 'Hello',
        body: 'World',
        data: { orderId: '42' },
        tags: { kind: 'order' },
        status: 'queued',
      },
    ]);
    expect(logs.find('push.accepted')).toEqual([
      expect.objectContaining({ requestId: event.id, producer: 'shop-api' }),
    ]);
  });

  it('fails the whole step when the queue refuses the delivery job', async () => {
    const event = envelope();
    const deps = dependencies(async () => null);

    await expect(db.transaction((tx) => acceptPush(tx, shop, event, deps))).rejects.toThrow(
      'pg-boss refused the delivery job for push'
    );
    expect(await count('pushes', event.id)).toBe(0);
  });

  it('accepts a request once, however often it comes', async () => {
    const event = envelope();
    const deps = dependencies(async () => 'job');

    const first = await db.transaction((tx) => acceptPush(tx, shop, event, deps));
    const second = await db.transaction((tx) => acceptPush(tx, shop, event, deps));

    expect([first, second]).toEqual(['created', 'replayed']);
    expect(logs.find('push.replayed')).toEqual([
      expect.objectContaining({ requestId: event.id, producer: 'shop-api' }),
    ]);
  });

  it('answers a push it has no key for once, with push.failed, however often it comes', async () => {
    const event = envelope();
    let queued = 0;
    const deps = dependencies(async () => {
      queued += 1;
      return 'job';
    }, false);

    const first = await db.transaction((tx) => acceptPush(tx, shop, event, deps));
    const second = await db.transaction((tx) => acceptPush(tx, shop, event, deps));

    expect([first, second]).toEqual(['not_configured', 'replayed']);
    expect(queued).toBe(0);
    expect(await count('events_outbox', event.id)).toBe(1);
    const { rows } = await pool.query(
      'SELECT token, title, body, data, status, failure_reason FROM pushes WHERE request_id = $1',
      [event.id]
    );
    expect(rows).toEqual([
      {
        token: null,
        title: null,
        body: null,
        data: null,
        status: 'failed',
        failure_reason: 'not_configured',
      },
    ]);
  });
});
