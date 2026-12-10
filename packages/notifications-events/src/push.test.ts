import { createEnvelope, readEnvelope } from '@zigordev/events';
import { describe, expect, it } from 'vitest';
import {
  isDeviceGone,
  maxPushBytes,
  type PushRequest,
  pushFailed,
  pushFailureReasons,
  pushOutcomeEvents,
  pushRequested,
  pushRequestSchema,
  pushSent,
} from './push.ts';

const requestId = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const deviceId = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';
const token = 'fG3x:APA91bH_example-token_0123456789';

function request(overrides: Record<string, unknown> = {}): PushRequest {
  return {
    device: { id: deviceId, platform: 'android', token },
    title: 'Your order has shipped',
    body: 'It arrives on Friday.',
    data: { orderId: 'o-42' },
    tags: { template: 'order-shipped', locale: 'en' },
    ...overrides,
  } as PushRequest;
}

function problems(value: unknown): string[] {
  const result = pushRequestSchema.safeParse(value);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
}

describe('push.requested', () => {
  it('is version 1 of the event push.requested', () => {
    expect(pushRequested.type).toBe('push.requested');
    expect(pushRequested.version).toBe(1);
  });

  it('takes a whole push, and only needs the phone, the title and the body', () => {
    expect(problems(request())).toEqual([]);
    expect(
      pushRequestSchema.parse({
        device: { id: deviceId, platform: 'ios', token: 'a'.repeat(64) },
        title: 'Hi',
        body: 'Hi',
      })
    ).toEqual({
      device: { id: deviceId, platform: 'ios', token: 'a'.repeat(64) },
      title: 'Hi',
      body: 'Hi',
      data: {},
      tags: {},
    });
  });

  it('trims the title and the body, and keeps the line breaks of the body', () => {
    expect(
      pushRequestSchema.parse(request({ title: '  Hi  ', body: ' One line\nand another ' }))
    ).toMatchObject({ title: 'Hi', body: 'One line\nand another' });
  });

  it.each([
    ['a field nobody knows', request({ sound: 'ping' }), ''],
    [
      'a phone of a kind nobody knows',
      request({ device: { id: deviceId, platform: 'web', token } }),
      'device.platform',
    ],
    [
      'a phone without its token',
      request({ device: { id: deviceId, platform: 'android' } }),
      'device.token',
    ],
    [
      'a token with a space',
      request({ device: { id: deviceId, platform: 'android', token: 'a b' } }),
      'device.token',
    ],
    [
      'a phone without its id',
      request({ device: { id: ' ', platform: 'android', token } }),
      'device.id',
    ],
    [
      'a field on the phone that nobody knows',
      request({ device: { id: deviceId, platform: 'android', token, name: 'Pixel' } }),
      'device',
    ],
    ['no title', request({ title: '' }), 'title'],
    ['a line break in the title', request({ title: 'Hi\nthere' }), 'title'],
    ['a control character in the body', request({ body: 'Hi\u0007' }), 'body'],
    ['a key of data in capitals', request({ data: { OrderId: 'o-42' } }), 'data.OrderId'],
    ['a key of data that Firebase keeps', request({ data: { from: 'x' } }), 'data.from'],
    [
      'a key of data that starts like Firebase',
      request({ data: { google_id: 'x' } }),
      'data.google_id',
    ],
    [
      'eleven keys of data',
      request({ data: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, 'x'])) }),
      'data',
    ],
    ['a tag in capitals', request({ tags: { Template: 'x' } }), 'tags.Template'],
  ])('refuses %s', (_name, value, path) => {
    expect(problems(value)).toEqual([path]);
  });

  it(`refuses a push whose title, body and data are over ${maxPushBytes} bytes, counting each byte of a letter`, () => {
    const letters = 'ñ'.repeat(1000);

    expect(problems(request({ body: letters, data: { note: letters } }))).toEqual(['']);
    expect(problems(request({ body: 'n'.repeat(2000), data: { note: 'n'.repeat(1000) } }))).toEqual(
      []
    );
  });

  it('travels in the envelope of @zigordev/events, and is read back the same', () => {
    const envelope = createEnvelope(pushRequested, request());

    const reading = readEnvelope([pushRequested], JSON.stringify(envelope));

    expect(reading).toEqual({ ok: true, event: envelope });
  });
});

describe('the outcomes of a push', () => {
  it('are push.sent and push.failed, each in version 1', () => {
    expect(pushOutcomeEvents.map((event) => [event.type, event.version])).toEqual([
      ['push.sent', 1],
      ['push.failed', 1],
    ]);
  });

  it('name the request, the phone, when it ended and how many tries it took', () => {
    expect(
      pushSent.schema.parse({
        requestId,
        deviceId,
        sentAt: '2026-12-10T09:00:00.000Z',
        attempts: 1,
      })
    ).toEqual({ requestId, deviceId, sentAt: '2026-12-10T09:00:00.000Z', attempts: 1 });
    expect(
      pushFailed.schema.parse({
        requestId,
        deviceId,
        failedAt: '2026-12-10T09:00:00.000Z',
        attempts: 1,
        reason: 'unregistered',
      })
    ).toMatchObject({ deviceId, reason: 'unregistered' });
  });

  it('let a reader on version 1 read an outcome that gained a field', () => {
    expect(
      pushSent.schema.parse({
        requestId,
        deviceId,
        sentAt: '2026-12-10T09:00:00.000Z',
        attempts: 1,
        messageId: 'projects/x/messages/1',
      })
    ).toEqual({ requestId, deviceId, sentAt: '2026-12-10T09:00:00.000Z', attempts: 1 });
  });

  it.each([
    ['a reason nobody knows', { reason: 'bounced' }],
    ['a request that is no id', { requestId: 'r-1' }],
    ['no phone', { deviceId: undefined }],
  ])('refuse %s', (_name, wrong) => {
    expect(
      pushFailed.schema.safeParse({
        requestId,
        deviceId,
        failedAt: '2026-12-10T09:00:00.000Z',
        attempts: 1,
        reason: 'rejected',
        ...wrong,
      }).success
    ).toBe(false);
  });

  it('tell an app to forget the phone only when its token is dead', () => {
    expect(pushFailureReasons.filter((reason) => isDeviceGone(reason))).toEqual([
      'unregistered',
      'invalid_token',
    ]);
  });
});
