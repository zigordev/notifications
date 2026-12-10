import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { Database } from '@zigordev/events';
import type { Logger } from '@zigordev/otel';
import type { PgBoss } from 'pg-boss';
import { deleteBodiesBefore, deletePushBodiesBefore } from './bodies.ts';

export const retentionQueue = 'email-retention';
export const retentionCron = '17 3 * * *';

const dayMs = 24 * 60 * 60 * 1000;
const tracer = trace.getTracer('notifications-api');

export interface RetentionDependencies {
  readonly db: Database;
  readonly logger: Logger;
  readonly retentionDays: number;
  readonly now?: () => Date;
}

export interface RetentionWorkerOptions extends RetentionDependencies {
  readonly boss: PgBoss;
  readonly pushRetentionDays: number;
  readonly pollingIntervalSeconds: number;
}

interface Sweep {
  readonly span: string;
  readonly deleted: string;
  readonly failed: string;
  readonly delete: (db: Database, cutoff: Date) => Promise<number>;
}

const emailSweep: Sweep = {
  span: 'email.retention',
  deleted: 'email.bodies_deleted',
  failed: 'email.retention_failed',
  delete: deleteBodiesBefore,
};

const pushSweep: Sweep = {
  span: 'push.retention',
  deleted: 'push.bodies_deleted',
  failed: 'push.retention_failed',
  delete: deletePushBodiesBefore,
};

export async function createRetentionSchedule(boss: PgBoss): Promise<void> {
  await boss.createQueue(retentionQueue, { retryLimit: 3, retryDelay: 600, retryBackoff: true });
  await boss.schedule(retentionQueue, retentionCron, null, { tz: 'UTC', missed: 'once' });
}

function sweepOnce(sweep: Sweep, deps: RetentionDependencies): Promise<number> {
  const now = deps.now ?? (() => new Date());
  const attributes = { 'notifications.retention.days': deps.retentionDays };
  return tracer.startActiveSpan(
    sweep.span,
    { kind: SpanKind.INTERNAL, attributes },
    async (span) => {
      try {
        const cutoff = new Date(now().getTime() - deps.retentionDays * dayMs);
        const count = await sweep.delete(deps.db, cutoff);
        span.setAttribute('notifications.retention.deleted', count);
        deps.logger.info({
          event: sweep.deleted,
          count,
          retentionDays: deps.retentionDays,
        });
        return count;
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        deps.logger.error({ event: sweep.failed, error });
        throw error;
      } finally {
        span.end();
      }
    }
  );
}

export function deleteExpiredBodies(deps: RetentionDependencies): Promise<number> {
  return sweepOnce(emailSweep, deps);
}

export function deleteExpiredPushBodies(deps: RetentionDependencies): Promise<number> {
  return sweepOnce(pushSweep, deps);
}

export async function startRetentionWorker(options: RetentionWorkerOptions): Promise<void> {
  await options.boss.work(
    retentionQueue,
    { pollingIntervalSeconds: options.pollingIntervalSeconds },
    async () => {
      await deleteExpiredBodies(options);
      await deleteExpiredPushBodies({ ...options, retentionDays: options.pushRetentionDays });
    }
  );
}
