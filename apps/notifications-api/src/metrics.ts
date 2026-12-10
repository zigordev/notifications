import type { Meter, ObservableResult } from '@opentelemetry/api';
import { pushFailureReasons } from '@zigordev/notifications-events';
import { type ComponentStatus, createCounterAtZero } from '@zigordev/otel';
import {
  type AttemptOutcome,
  attemptOutcomes,
  type PushAttemptOutcome,
  pushAttemptOutcomes,
} from './db/schema.ts';

export const acceptOutcomes = ['created', 'replayed', 'forbidden'] as const;
export type AcceptOutcome = (typeof acceptOutcomes)[number];

export const deliveryOutcomes = ['sent', 'failed'] as const;
export type DeliveryOutcome = (typeof deliveryOutcomes)[number];

export interface Metrics {
  accepted(producer: string, outcome: AcceptOutcome): void;
  attempted(producer: string, outcome: AttemptOutcome): void;
  delivered(producer: string, outcome: DeliveryOutcome): void;
  deliveryDuration(producer: string, seconds: number): void;
}

function attributeSets(producers: readonly string[], outcomes: readonly string[]) {
  return producers.flatMap((producer) => outcomes.map((outcome) => ({ producer, outcome })));
}

export function createMetrics(meter: Meter, producers: readonly string[]): Metrics {
  const accepts = createCounterAtZero(
    meter,
    'notifications.email.accepts',
    {
      description: 'Email requests read from Kafka: new, read again, or refused for their sender',
      unit: '{email}',
    },
    attributeSets(producers, acceptOutcomes)
  );
  const attempts = createCounterAtZero(
    meter,
    'notifications.email.sends',
    { description: 'Delivery attempts through the provider, by outcome', unit: '{attempt}' },
    attributeSets(producers, attemptOutcomes)
  );
  const deliveries = createCounterAtZero(
    meter,
    'notifications.email.deliveries',
    { description: 'Emails that reached a final state: sent or failed', unit: '{email}' },
    attributeSets(producers, deliveryOutcomes)
  );
  const duration = meter.createHistogram('notifications.email.delivery.duration', {
    description: 'Time from accepting an email to the provider accepting it',
    unit: 's',
    advice: { explicitBucketBoundaries: [0.5, 1, 2, 5, 10, 30, 60, 120, 300, 900, 3600] },
  });
  return {
    accepted: (producer, outcome) => accepts.add(1, { producer, outcome }),
    attempted: (producer, outcome) => attempts.add(1, { producer, outcome }),
    delivered: (producer, outcome) => deliveries.add(1, { producer, outcome }),
    deliveryDuration: (producer, seconds) => duration.record(seconds, { producer }),
  };
}

export const pushAcceptOutcomes = ['created', 'replayed', 'not_configured'] as const;
export type PushAcceptOutcome = (typeof pushAcceptOutcomes)[number];

export const pushDeliveryOutcomes = ['sent', ...pushFailureReasons] as const;
export type PushDeliveryOutcome = (typeof pushDeliveryOutcomes)[number];

export interface PushMetrics {
  accepted(producer: string, outcome: PushAcceptOutcome): void;
  attempted(producer: string, outcome: PushAttemptOutcome): void;
  delivered(producer: string, outcome: PushDeliveryOutcome): void;
  deliveryDuration(producer: string, seconds: number): void;
}

export function createPushMetrics(meter: Meter, producers: readonly string[]): PushMetrics {
  const accepts = createCounterAtZero(
    meter,
    'notifications.push.accepts',
    {
      description: 'Push requests read from Kafka: new, read again, or with no key to send them',
      unit: '{push}',
    },
    attributeSets(producers, pushAcceptOutcomes)
  );
  const attempts = createCounterAtZero(
    meter,
    'notifications.push.sends',
    { description: 'Attempts to hand a push to FCM, by outcome', unit: '{attempt}' },
    attributeSets(producers, pushAttemptOutcomes)
  );
  const deliveries = createCounterAtZero(
    meter,
    'notifications.push.deliveries',
    {
      description: 'Pushes that reached a final state: sent, or failed with its reason',
      unit: '{push}',
    },
    attributeSets(producers, pushDeliveryOutcomes)
  );
  const duration = meter.createHistogram('notifications.push.delivery.duration', {
    description: 'Time from accepting a push to FCM accepting it',
    unit: 's',
    advice: { explicitBucketBoundaries: [0.25, 0.5, 1, 2, 5, 10, 30, 60, 300, 900, 3600] },
  });
  return {
    accepted: (producer, outcome) => accepts.add(1, { producer, outcome }),
    attempted: (producer, outcome) => attempts.add(1, { producer, outcome }),
    delivered: (producer, outcome) => deliveries.add(1, { producer, outcome }),
    deliveryDuration: (producer, seconds) => duration.record(seconds, { producer }),
  };
}

export interface CheckedProvider {
  readonly status: ComponentStatus;
}

export function observeProvider(meter: Meter, monitor: CheckedProvider): () => void {
  const gauge = meter.createObservableGauge('notifications.provider.up', {
    description:
      'Whether the last check of the mail server passed: 1 when it did, 0 when it failed',
  });
  const observe = (result: ObservableResult): void => {
    if (monitor.status !== 'unknown') {
      result.observe(monitor.status === 'up' ? 1 : 0);
    }
  };
  gauge.addCallback(observe);
  return () => {
    gauge.removeCallback(observe);
  };
}
