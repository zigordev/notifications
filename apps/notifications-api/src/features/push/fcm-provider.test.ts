import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  fcmError,
  type Google,
  invalidToken,
  makeKeyFile,
  quotaExceeded,
  senderMismatch,
  startGoogle,
  type TestKeyFile,
  unavailable,
  unregistered,
} from '../../../test/google.ts';
import { AccessTokens, TokenRefused } from './access-tokens.ts';
import { androidChannel, createFcmProvider, FcmRefused, NotConfigured } from './fcm-provider.ts';
import { readPushKeys } from './keys.ts';
import type { OutgoingPush, PushProvider } from './provider.ts';

let file: TestKeyFile;
let google: Google;
let provider: PushProvider;

const push: OutgoingPush = {
  platform: 'android',
  token: 'fcm-token-of-ana',
  title: 'Your order is on its way',
  body: 'It arrives tomorrow.',
  data: { orderId: '42' },
};

beforeAll(async () => {
  file = makeKeyFile();
  google = await startGoogle([file]);
  provider = createFcmProvider({
    keys: readPushKeys({ FCM_TEST_KEY: file.text }, ['shop-api']),
    url: google.url,
    tokens: new AccessTokens({ tokenUrl: google.tokenUrl }),
  });
});

afterEach(() => {
  google.reset();
});

afterAll(async () => {
  await google?.close();
});

async function failureOf(app: string, outgoing: OutgoingPush = push) {
  const error = await provider.send(app, outgoing).catch((caught: unknown) => caught);
  return provider.classify(error);
}

describe('createFcmProvider', () => {
  it('sends a push to the project of the key, with a notification for the default channel', async () => {
    const sent = await provider.send('shop-api', push);

    expect(sent.messageId).toMatch(/^projects\/zigordev-test\/messages\/0:/);
    expect(google.messages).toEqual([
      {
        projectId: 'zigordev-test',
        message: {
          token: 'fcm-token-of-ana',
          notification: { title: 'Your order is on its way', body: 'It arrives tomorrow.' },
          android: { notification: { channel_id: androidChannel } },
          data: { orderId: '42' },
        },
      },
    ]);
  });

  it('leaves the data out when the push carries none', async () => {
    await provider.send('shop-api', { ...push, data: {} });

    expect(google.messages[0]?.message).not.toHaveProperty('data');
  });

  it('signs in once for many pushes', async () => {
    await provider.send('shop-api', push);
    const signIns = google.tokenRequests;
    await provider.send('shop-api', push);
    await provider.send('shop-api', push);

    expect(google.messages).toHaveLength(3);
    expect(google.tokenRequests).toBe(signIns);
  });

  it('signs in again, and sends once more, when FCM no longer takes its token', async () => {
    await provider.send('shop-api', push);
    google.reset();
    google.revokeTokens();

    await provider.send('shop-api', push);

    expect(google.tokenRequests).toBe(1);
    expect(google.messages).toHaveLength(1);
  });

  it('can send for an app with a key, to Android only', () => {
    expect(provider.canSend('shop-api', 'android')).toBe(true);
    expect(provider.canSend('shop-api', 'ios')).toBe(false);
    expect(provider.canSend('blog-api', 'android')).toBe(false);
  });

  it('refuses a push it has no key for, and counts it as not configured', async () => {
    const error = await provider.send('blog-api', push).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(NotConfigured);
    expect(provider.classify(error)).toEqual({
      kind: 'not_configured',
      statusCode: undefined,
      errorCode: undefined,
      detail: 'No key lets blog-api send a push to android',
    });
    expect(google.messages).toEqual([]);
  });

  it('refuses a push to an iPhone, which needs APNs', async () => {
    expect((await failureOf('shop-api', { ...push, platform: 'ios' })).kind).toBe('not_configured');
  });

  it.each([
    ['UNREGISTERED', unregistered, 'unregistered', 404],
    ['a token FCM cannot read', invalidToken, 'invalid_token', 400],
    ['QUOTA_EXCEEDED', quotaExceeded, 'deferred', 429],
    ['UNAVAILABLE', unavailable, 'deferred', 503],
    ['INTERNAL', fcmError(500, 'INTERNAL', { errorCode: 'INTERNAL' }), 'deferred', 500],
    ['SENDER_ID_MISMATCH', senderMismatch, 'rejected', 403],
    [
      'THIRD_PARTY_AUTH_ERROR',
      fcmError(401, 'UNAUTHENTICATED', { errorCode: 'THIRD_PARTY_AUTH_ERROR' }),
      'rejected',
      401,
    ],
    [
      'a payload FCM refuses',
      fcmError(400, 'INVALID_ARGUMENT', {
        errorCode: 'INVALID_ARGUMENT',
        fields: ['message.data'],
        message: 'Invalid data payload key',
      }),
      'rejected',
      400,
    ],
  ])('classifies %s', async (_name, answer, kind, statusCode) => {
    google.answerWith(() => answer);

    expect(await failureOf('shop-api')).toMatchObject({ kind, statusCode });
  });

  it('reads a token that FCM calls invalid in its message only, as an invalid token', async () => {
    google.answerWith(() =>
      fcmError(400, 'INVALID_ARGUMENT', {
        message: 'The registration token is not a valid FCM registration token',
      })
    );

    expect(await failureOf('shop-api')).toMatchObject({
      kind: 'invalid_token',
      errorCode: 'INVALID_ARGUMENT',
    });
  });

  it('keeps the code and a short detail of a refusal, never the token', async () => {
    google.answerWith(() =>
      fcmError(403, 'PERMISSION_DENIED', {
        errorCode: 'SENDER_ID_MISMATCH',
        message: 'x'.repeat(1000),
      })
    );

    const failure = await failureOf('shop-api');

    expect(failure.errorCode).toBe('SENDER_ID_MISMATCH');
    expect(failure.detail).toHaveLength(300);
    expect(failure.detail.startsWith('403 SENDER_ID_MISMATCH x')).toBe(true);
    expect(failure.detail).not.toContain(push.token);
  });

  it('defers an answer it cannot read, from a proxy on the way', async () => {
    google.answerWith(() => ({ status: 502, body: 'Bad gateway' }));

    expect(await failureOf('shop-api')).toMatchObject({
      kind: 'deferred',
      statusCode: 502,
      errorCode: undefined,
      detail: '502 FCM answered 502',
    });
  });

  it('refuses an answer without a message name', async () => {
    google.answerWith(() => ({ status: 200, body: {} }));

    await expect(provider.send('shop-api', push)).rejects.toThrow();
  });
});

describe('classify', () => {
  it('defers a push when Google cannot give a token for a while', () => {
    expect(provider.classify(new TokenRefused('zigordev-test', 503, undefined))).toMatchObject({
      kind: 'deferred',
      statusCode: 503,
    });
    expect(provider.classify(new TokenRefused('zigordev-test', 429, 'rate_limited')).kind).toBe(
      'deferred'
    );
  });

  it('rejects a push when Google refuses the key', () => {
    expect(provider.classify(new TokenRefused('zigordev-test', 400, 'invalid_grant'))).toEqual({
      kind: 'rejected',
      statusCode: 400,
      errorCode: 'invalid_grant',
      detail: 'Google refused the key of the project zigordev-test: 400 invalid_grant',
    });
  });

  it('defers a push that met a network fault or a timeout', () => {
    expect(provider.classify(new DOMException('The operation timed out', 'TimeoutError'))).toEqual({
      kind: 'deferred',
      statusCode: undefined,
      errorCode: 'TimeoutError',
      detail: 'TimeoutError: The operation timed out',
    });
    expect(provider.classify('lost')).toMatchObject({ kind: 'deferred', errorCode: 'Error' });
  });

  it('rejects a refusal it has no code for', () => {
    expect(provider.classify(new FcmRefused(400, undefined, 'Bad request', [])).kind).toBe(
      'rejected'
    );
  });
});
