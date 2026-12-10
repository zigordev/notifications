import type { Job, JobResult, JobResultStatus, PgBoss } from 'pg-boss';
import { deliverPush, failPushDeadLetter, type PushDeliveryDependencies } from './deliver.ts';
import { type PushJob, pushDeadLetterQueue, pushQueue } from './queues.ts';

export const pushBatchSize = 5;

export interface PushWorkerOptions extends PushDeliveryDependencies {
  readonly boss: PgBoss;
  readonly pollingIntervalSeconds: number;
  readonly deadLetterPollingIntervalSeconds: number;
}

async function settle(job: Job<PushJob>, options: PushWorkerOptions): Promise<JobResult> {
  let status: JobResultStatus;
  try {
    status = await deliverPush(job.data.pushId, options);
  } catch (error) {
    options.logger.error({ event: 'push.delivery_failed', pushId: job.data.pushId, error });
    status = 'failed';
  }
  return { id: job.id, status };
}

export async function startPushWorker(options: PushWorkerOptions): Promise<void> {
  await options.boss.work<PushJob>(
    pushDeadLetterQueue,
    { pollingIntervalSeconds: options.deadLetterPollingIntervalSeconds },
    async (jobs) => {
      for (const job of jobs) {
        await failPushDeadLetter(job.data.pushId, options);
      }
    }
  );
  await options.boss.work<PushJob>(
    pushQueue,
    {
      batchSize: pushBatchSize,
      pollingIntervalSeconds: options.pollingIntervalSeconds,
      perJobResults: true,
    },
    (jobs) => Promise.all(jobs.map((job) => settle(job, options)))
  );
}
