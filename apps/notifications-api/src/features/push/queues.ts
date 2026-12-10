import type { PgBoss, SendOptions } from 'pg-boss';

export const pushQueue = 'push-deliveries';
export const pushDeadLetterQueue = 'push-dead-letters';

export const maxPushAttempts = 5;
export const pushRetryLimitBackstop = 20;
export const pushSendTimeoutSeconds = 60;

export interface PushJob {
  readonly pushId: string;
}

export interface PushRetryPolicy {
  readonly retryDelaySeconds: number;
  readonly retryDelayMaxSeconds: number;
}

export function pushSendOptions(policy: PushRetryPolicy): SendOptions {
  return {
    retryLimit: pushRetryLimitBackstop,
    retryDelay: policy.retryDelaySeconds,
    retryBackoff: true,
    retryDelayMax: policy.retryDelayMaxSeconds,
    expireInSeconds: pushSendTimeoutSeconds,
  };
}

export async function createPushQueues(boss: PgBoss): Promise<void> {
  await boss.createQueue(pushDeadLetterQueue, {
    retryLimit: 10,
    retryDelay: 5,
    retryBackoff: true,
  });
  await boss.createQueue(pushQueue, { deadLetter: pushDeadLetterQueue });
}
