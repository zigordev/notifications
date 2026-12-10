import type { Database } from '@zigordev/events';
import { isDeviceGone, type PushFailureReason } from '@zigordev/notifications-events';
import type { Logger } from '@zigordev/otel';
import type { JobResultStatus } from 'pg-boss';
import type { PushMetrics } from '../../metrics.ts';
import { addPushFailedOutcome, addPushSentOutcome } from './outcomes.ts';
import type { OutgoingPush, PushProvider, PushSendFailure, SentPush } from './provider.ts';
import { maxPushAttempts } from './queues.ts';
import {
  countPushAttempts,
  findPush,
  lastPushAttempt,
  markPushFailed,
  markPushSent,
  type PushRow,
  recordPushAttempt,
} from './repository.ts';

export interface PushDeliveryDependencies {
  readonly db: Database;
  readonly provider: PushProvider;
  readonly logger: Logger;
  readonly metrics: PushMetrics;
  readonly now?: () => Date;
}

const noText: PushSendFailure = {
  kind: 'rejected',
  statusCode: undefined,
  errorCode: undefined,
  detail: 'The push has no token, title or body left to send',
};

export function toOutgoingPush(push: PushRow): OutgoingPush | undefined {
  if (push.token === null || push.title === null || push.body === null) {
    return undefined;
  }
  return {
    platform: push.platform,
    token: push.token,
    title: push.title,
    body: push.body,
    data: push.data ?? {},
  };
}

async function send(
  provider: PushProvider,
  push: PushRow
): Promise<{ sent: SentPush } | { failure: PushSendFailure }> {
  const outgoing = toOutgoingPush(push);
  if (outgoing === undefined) {
    return { failure: noText };
  }
  try {
    return { sent: await provider.send(push.producer, outgoing) };
  } catch (error) {
    return { failure: provider.classify(error) };
  }
}

export async function deliverPush(
  pushId: string,
  deps: PushDeliveryDependencies
): Promise<JobResultStatus> {
  const now = deps.now ?? (() => new Date());
  const push = await findPush(deps.db, pushId);
  if (push === undefined || push.status !== 'queued') {
    return 'completed';
  }
  const startedAt = performance.now();
  const result = await send(deps.provider, push);
  const durationMs = Math.round(performance.now() - startedAt);
  const fields = { pushId, producer: push.producer };

  if ('sent' in result) {
    const sentAt = now();
    const attempts = await deps.db.transaction(async (tx) => {
      await recordPushAttempt(tx, {
        pushId,
        outcome: 'sent',
        provider: deps.provider.name,
        statusCode: 200,
        errorCode: undefined,
        providerMessageId: result.sent.messageId,
        detail: undefined,
        durationMs,
      });
      const counts = await countPushAttempts(tx, pushId);
      const marked = await markPushSent(tx, pushId, sentAt);
      if (marked !== undefined) {
        await addPushSentOutcome(tx, marked, sentAt, counts.total);
      }
      return counts.total;
    });
    deps.metrics.attempted(push.producer, 'sent');
    deps.metrics.delivered(push.producer, 'sent');
    deps.metrics.deliveryDuration(
      push.producer,
      (sentAt.getTime() - push.createdAt.getTime()) / 1000
    );
    deps.logger.info({ event: 'push.sent', ...fields, attempt: attempts, durationMs });
    return 'completed';
  }

  const { failure } = result;
  await recordPushAttempt(deps.db, {
    pushId,
    outcome: failure.kind,
    provider: deps.provider.name,
    statusCode: failure.statusCode,
    errorCode: failure.errorCode,
    providerMessageId: undefined,
    detail: failure.detail,
    durationMs,
  });
  deps.metrics.attempted(push.producer, failure.kind);

  if (failure.kind !== 'deferred') {
    return 'deadletter';
  }
  const attempts = await countPushAttempts(deps.db, pushId);
  if (attempts.deferred >= maxPushAttempts) {
    return 'deadletter';
  }
  deps.logger.warn({
    event: 'push.retry_scheduled',
    ...fields,
    attempt: attempts.total,
    statusCode: failure.statusCode,
    errorCode: failure.errorCode,
  });
  return 'failed';
}

export async function failPushDeadLetter(
  pushId: string,
  deps: PushDeliveryDependencies
): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const failedAt = now();
  const failed = await deps.db.transaction(async (tx) => {
    const last = await lastPushAttempt(tx, pushId);
    const counts = await countPushAttempts(tx, pushId);
    const reason: PushFailureReason =
      last !== undefined && last !== 'sent' && last !== 'deferred'
        ? last
        : counts.deferred >= maxPushAttempts
          ? 'attempts_exhausted'
          : 'retry_limit_reached';
    const marked = await markPushFailed(tx, pushId, failedAt, reason);
    if (marked === undefined) {
      return undefined;
    }
    await addPushFailedOutcome(tx, marked, { failedAt, attempts: counts.total, reason });
    return { producer: marked.producer, reason };
  });
  if (failed === undefined) {
    return;
  }
  deps.metrics.delivered(failed.producer, failed.reason);
  const line = {
    event: 'push.dead_lettered',
    pushId,
    producer: failed.producer,
    reason: failed.reason,
  };
  if (isDeviceGone(failed.reason)) {
    deps.logger.info(line);
  } else {
    deps.logger.error(line);
  }
}
