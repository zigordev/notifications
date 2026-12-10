import type { Database } from '@zigordev/events';
import type { PushRequestedEvent } from '@zigordev/notifications-events';
import type { Logger } from '@zigordev/otel';
import { sql } from 'drizzle-orm';
import { type DrizzleTransactionLike, fromDrizzle, type PgBoss } from 'pg-boss';
import type { PushAcceptOutcome, PushMetrics } from '../../metrics.ts';
import type { Producer } from '../../producers.ts';
import { addPushFailedOutcome } from './outcomes.ts';
import type { PushProvider } from './provider.ts';
import { type PushJob, type PushRetryPolicy, pushQueue, pushSendOptions } from './queues.ts';
import { insertPush } from './repository.ts';

export interface PushAcceptDependencies {
  readonly boss: Pick<PgBoss, 'send'>;
  readonly provider: Pick<PushProvider, 'canSend'>;
  readonly metrics: PushMetrics;
  readonly logger: Logger;
  readonly retryPolicy: PushRetryPolicy;
  readonly now?: () => Date;
}

export async function acceptPush(
  tx: Database,
  producer: Producer,
  event: PushRequestedEvent,
  deps: PushAcceptDependencies
): Promise<PushAcceptOutcome> {
  const now = deps.now ?? (() => new Date());
  const request = event.data;
  const fields = { requestId: event.id, producer: producer.app };
  const configured = deps.provider.canSend(producer.app, request.device.platform);
  const failedAt = now();
  const stored = await insertPush(tx, {
    producer: producer.app,
    requestId: event.id,
    deviceId: request.device.id,
    platform: request.device.platform,
    tags: request.tags,
    ...(configured
      ? {
          token: request.device.token,
          title: request.title,
          body: request.body,
          data: request.data,
        }
      : { status: 'failed', failedAt, failureReason: 'not_configured' }),
  });
  if (stored === undefined) {
    deps.metrics.accepted(producer.app, 'replayed');
    deps.logger.info({ event: 'push.replayed', ...fields });
    return 'replayed';
  }

  if (!configured) {
    await addPushFailedOutcome(tx, stored, { failedAt, attempts: 0, reason: 'not_configured' });
    deps.metrics.accepted(producer.app, 'not_configured');
    deps.metrics.delivered(producer.app, 'not_configured');
    deps.logger.warn({
      event: 'push.not_configured',
      pushId: stored.id,
      platform: request.device.platform,
      ...fields,
    });
    return 'not_configured';
  }

  const job: PushJob = { pushId: stored.id };
  const jobId = await deps.boss.send(pushQueue, job, {
    ...pushSendOptions(deps.retryPolicy),
    db: fromDrizzle(tx as DrizzleTransactionLike, sql),
  });
  if (jobId === null) {
    throw new Error(`pg-boss refused the delivery job for push ${stored.id}`);
  }
  deps.metrics.accepted(producer.app, 'created');
  deps.logger.info({ event: 'push.accepted', pushId: stored.id, ...fields });
  return 'created';
}
