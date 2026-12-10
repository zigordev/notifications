import { type DataOf, defineEvent, type EventOf, type EventsOf } from '@zigordev/events';
import * as z from 'zod';
import { byteLength, noControlCharacters, tagsSchema } from './fields.ts';

export const maxPushBytes = 4000;
export const maxDataKeys = 10;
export const platforms = ['android', 'ios'] as const;

const dataKey = /^[a-z][a-zA-Z0-9_]{0,63}$/;
const reservedDataKeys = new Set(['from', 'notification', 'message_type', 'collapse_key']);
const noControlCharactersButLineBreaks = /^(?:\n|[^\p{Cc}])*$/u;
const printableWithoutSpaces = /^[\x21-\x7e]+$/;

export type Platform = (typeof platforms)[number];

export const deviceSchema = z.strictObject({
  id: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(noControlCharacters, 'must not contain control characters'),
  platform: z.enum(platforms),
  token: z
    .string()
    .min(1)
    .max(4096)
    .regex(printableWithoutSpaces, 'must be printable characters without spaces'),
});

const dataSchema = z
  .record(
    z
      .string()
      .regex(dataKey, 'must start with a lowercase letter, then letters, digits or _')
      .refine(
        (key) => !reservedDataKeys.has(key) && !/^(google|gcm)/.test(key),
        'is a key that Firebase keeps for itself'
      ),
    z.string().max(1000)
  )
  .refine(
    (data) => Object.keys(data).length <= maxDataKeys,
    `must hold at most ${maxDataKeys} keys`
  )
  .default({});

export const pushRequestSchema = z
  .strictObject({
    device: deviceSchema,
    title: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(noControlCharacters, 'must not contain control characters'),
    body: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .regex(noControlCharactersButLineBreaks, 'must not contain control characters'),
    data: dataSchema,
    tags: tagsSchema,
  })
  .refine(
    (request) =>
      byteLength({ title: request.title, body: request.body, data: request.data }) <= maxPushBytes,
    { message: `title, body and data must be at most ${maxPushBytes} bytes as JSON` }
  );

export const pushRequested = defineEvent({
  type: 'push.requested',
  version: 1,
  schema: pushRequestSchema,
});

export const pushFailureReasons = [
  'unregistered',
  'invalid_token',
  'rejected',
  'not_configured',
  'attempts_exhausted',
  'retry_limit_reached',
] as const;

export type PushFailureReason = (typeof pushFailureReasons)[number];

export const goneDeviceReasons = [
  'unregistered',
  'invalid_token',
] as const satisfies readonly PushFailureReason[];

export function isDeviceGone(reason: PushFailureReason): boolean {
  return (goneDeviceReasons as readonly PushFailureReason[]).includes(reason);
}

export const pushSent = defineEvent({
  type: 'push.sent',
  version: 1,
  schema: z.object({
    requestId: z.uuid(),
    deviceId: z.string(),
    sentAt: z.iso.datetime({ offset: true }),
    attempts: z.number().int().min(1),
  }),
});

export const pushFailed = defineEvent({
  type: 'push.failed',
  version: 1,
  schema: z.object({
    requestId: z.uuid(),
    deviceId: z.string(),
    failedAt: z.iso.datetime({ offset: true }),
    attempts: z.number().int().min(0),
    reason: z.enum(pushFailureReasons),
  }),
});

export const pushOutcomeEvents = [pushSent, pushFailed] as const;

export type Device = z.output<typeof deviceSchema>;
export type PushRequest = DataOf<typeof pushRequested>;
export type PushRequestedEvent = EventOf<typeof pushRequested>;
export type PushOutcomeEvent = EventsOf<typeof pushOutcomeEvents>;
