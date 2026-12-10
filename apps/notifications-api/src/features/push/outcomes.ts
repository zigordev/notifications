import { addToOutbox, type Database } from '@zigordev/events';
import {
  outcomeTopicOf,
  type PushFailureReason,
  pushFailed,
  pushSent,
} from '@zigordev/notifications-events';
import type { StoredPush } from './repository.ts';

export async function addPushSentOutcome(
  db: Database,
  push: StoredPush,
  sentAt: Date,
  attempts: number
): Promise<void> {
  await addToOutbox(db, {
    topic: outcomeTopicOf(push.producer),
    event: pushSent,
    data: {
      requestId: push.requestId,
      deviceId: push.deviceId,
      sentAt: sentAt.toISOString(),
      attempts,
    },
    key: push.requestId,
  });
}

export interface PushFailure {
  readonly failedAt: Date;
  readonly attempts: number;
  readonly reason: PushFailureReason;
}

export async function addPushFailedOutcome(
  db: Database,
  push: StoredPush,
  failure: PushFailure
): Promise<void> {
  await addToOutbox(db, {
    topic: outcomeTopicOf(push.producer),
    event: pushFailed,
    data: {
      requestId: push.requestId,
      deviceId: push.deviceId,
      failedAt: failure.failedAt.toISOString(),
      attempts: failure.attempts,
      reason: failure.reason,
    },
    key: push.requestId,
  });
}
