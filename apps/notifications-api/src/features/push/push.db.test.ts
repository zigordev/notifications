import { randomUUID } from 'node:crypto';
import type { PushRequest } from '@zigordev/notifications-events';
import { requestTopicOf } from '@zigordev/notifications-events';
import { useKafka } from '@zigordev/test/kafka';
import { useTestDatabase } from '@zigordev/test/postgres';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Answer,
  type Google,
  makeKeyFile,
  senderMismatch,
  sentAnswer,
  startGoogle,
  type TestKeyFile,
  unavailable,
  unregistered,
} from '../../../test/google.ts';
import { type Product, pushEnvelope, startProduct } from '../../../test/product.ts';
import {
  createProducerTopics,
  pushState,
  type Service,
  startService,
  uniqueApp,
} from '../../../test/service.ts';
import { waitFor } from '../../../test/wait.ts';
import { AccessTokens } from './access-tokens.ts';
import { createFcmProvider } from './fcm-provider.ts';
import { keyVariableOf, readPushKeys } from './keys.ts';
import type { OutgoingPush, PushProvider, PushSendFailure, SentPush } from './provider.ts';

const kafka = useKafka();
const database = useTestDatabase();
const shopDatabase = useTestDatabase();
const blogDatabase = useTestDatabase();
const clumsyDatabase = useTestDatabase();
const clumsyProductDatabase = useTestDatabase();
const smtp = { SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', SMTP_SECURITY: 'none' };
const outcomeWaitMs = 40_000;

function request(token: string, change: Partial<PushRequest> = {}): PushRequest {
  return {
    device: { id: `phone-${randomUUID()}`, platform: 'android', token },
    title: `Title ${randomUUID()}`,
    body: `Body ${randomUUID()}`,
    ...change,
  };
}

describe('a push, from the request of a product to its outcome', () => {
  const shop = uniqueApp('shop');
  const blog = uniqueApp('blog');
  const scripts = new Map<string, (tries: number) => Answer>();
  const tries = new Map<string, number>();
  const sentTexts: string[] = [];
  let file: TestKeyFile;
  let google: Google;
  let service: Service;
  let shopProduct: Product;
  let blogProduct: Product;

  async function sendFromShop(token: string, change: Partial<PushRequest> = {}) {
    const data = request(token, change);
    sentTexts.push(token, data.title, data.body);
    return { data, event: await shopProduct.requestPush(data) };
  }

  beforeAll(async () => {
    file = makeKeyFile();
    google = await startGoogle([file]);
    google.answerWith((message) => {
      const token = message.message.token;
      const count = (tries.get(token) ?? 0) + 1;
      tries.set(token, count);
      return scripts.get(token)?.(count) ?? sentAnswer(message);
    });
    await createProducerTopics(kafka, [shop, blog]);
    service = await startService({
      databaseUrl: database.url,
      kafka,
      smtp,
      producers: [
        { app: shop, senders: ['shop@zigordev.test'] },
        { app: blog, senders: ['blog@zigordev.test'] },
      ],
      work: {
        pushProvider: createFcmProvider({
          keys: readPushKeys({ [keyVariableOf(shop)]: file.text }, [shop, blog]),
          url: google.url,
          tokens: new AccessTokens({ tokenUrl: google.tokenUrl }),
        }),
      },
    });
    shopProduct = startProduct({ app: shop, databaseUrl: shopDatabase.url, kafka });
    blogProduct = startProduct({ app: blog, databaseUrl: blogDatabase.url, kafka });
  }, 60_000);

  afterAll(async () => {
    await shopProduct?.stop();
    await blogProduct?.stop();
    await service?.app.close();
    await google?.close();
  });

  it('reaches FCM, and the product hears that it was sent', async () => {
    const token = `token-${randomUUID()}`;
    const { data, event } = await sendFromShop(token, { data: { orderId: '42' } });

    const outcome = await shopProduct.pushOutcomeOf(event.id, outcomeWaitMs);

    expect(outcome).toMatchObject({
      type: 'push.sent',
      version: 1,
      data: { requestId: event.id, deviceId: data.device.id, attempts: 1 },
    });
    expect(google.messages.filter((sent) => sent.message.token === token)).toEqual([
      {
        projectId: file.projectId,
        message: {
          token,
          notification: { title: data.title, body: data.body },
          android: { notification: { channel_id: 'default' } },
          data: { orderId: '42' },
        },
      },
    ]);
    expect(await pushState(database.url, event.id)).toMatchObject({
      status: 'sent',
      failureReason: null,
      attempts: [{ outcome: 'sent', statusCode: 200 }],
    });
    expect(service.logs.find('push.accepted')).toContainEqual(
      expect.objectContaining({ requestId: event.id, producer: shop })
    );
  });

  it('sends a request once, however often Kafka brings it', async () => {
    const token = `token-${randomUUID()}`;
    const data = request(token);
    sentTexts.push(token, data.title, data.body);
    const envelope = pushEnvelope(data);

    await shopProduct.send(requestTopicOf(shop), envelope);
    await shopProduct.send(requestTopicOf(shop), envelope);
    await shopProduct.pushOutcomeOf(envelope.id, outcomeWaitMs);
    const marker = await sendFromShop(`token-${randomUUID()}`);
    await shopProduct.pushOutcomeOf(marker.event.id, outcomeWaitMs);

    expect(google.messages.filter((sent) => sent.message.token === token)).toHaveLength(1);
    expect(
      shopProduct.pushOutcomes().filter((event) => event.data.requestId === envelope.id)
    ).toHaveLength(1);
  });

  it('keeps the push as the record of its request, after the consumer forgot it', async () => {
    const token = `token-${randomUUID()}`;
    const data = request(token);
    sentTexts.push(token, data.title, data.body);
    const envelope = pushEnvelope(data);
    await shopProduct.send(requestTopicOf(shop), envelope);
    await shopProduct.pushOutcomeOf(envelope.id, outcomeWaitMs);
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    await client.query('DELETE FROM events_handled WHERE event_id = $1', [envelope.id]);
    await client.end();

    await shopProduct.send(requestTopicOf(shop), envelope);
    await waitFor(
      async () => service.logs.find('push.replayed'),
      (lines) => lines.some((line) => line.requestId === envelope.id)
    );

    expect(google.messages.filter((sent) => sent.message.token === token)).toHaveLength(1);
  });

  it('fails at once, and keeps none of its texts, for an app without a key', async () => {
    const token = `token-${randomUUID()}`;
    const data = request(token);
    sentTexts.push(token, data.title, data.body);
    const event = await blogProduct.requestPush(data);

    const outcome = await blogProduct.pushOutcomeOf(event.id, outcomeWaitMs);

    expect(outcome).toMatchObject({
      type: 'push.failed',
      data: {
        requestId: event.id,
        deviceId: data.device.id,
        attempts: 0,
        reason: 'not_configured',
      },
    });
    expect(await pushState(database.url, event.id)).toMatchObject({
      status: 'failed',
      failureReason: 'not_configured',
      title: null,
      body: null,
      data: null,
      attempts: [],
    });
    expect(google.messages.filter((sent) => sent.message.token === token)).toEqual([]);
    expect(service.logs.find('push.not_configured')).toContainEqual(
      expect.objectContaining({ level: 'warn', requestId: event.id, platform: 'android' })
    );
  });

  it('fails a push to an iPhone as not configured, until APNs is built', async () => {
    const token = `token-${randomUUID()}`;
    const { event } = await sendFromShop(token, {
      device: { id: 'iphone', platform: 'ios', token },
    });

    expect(await shopProduct.pushOutcomeOf(event.id, outcomeWaitMs)).toMatchObject({
      type: 'push.failed',
      data: { reason: 'not_configured', attempts: 0 },
    });
  });

  it('tells the product that a device is gone when FCM no longer knows its token', async () => {
    const token = `token-${randomUUID()}`;
    scripts.set(token, () => unregistered);
    const { event } = await sendFromShop(token);

    expect(await shopProduct.pushOutcomeOf(event.id, outcomeWaitMs)).toMatchObject({
      type: 'push.failed',
      data: { reason: 'unregistered', attempts: 1 },
    });
  });

  it('fails a push FCM refuses for good, such as one for another project', async () => {
    const token = `token-${randomUUID()}`;
    scripts.set(token, () => senderMismatch);
    const { event } = await sendFromShop(token);

    expect(await shopProduct.pushOutcomeOf(event.id, outcomeWaitMs)).toMatchObject({
      type: 'push.failed',
      data: { reason: 'rejected', attempts: 1 },
    });
    expect(service.logs.find('push.dead_lettered')).toContainEqual(
      expect.objectContaining({ level: 'error', reason: 'rejected' })
    );
  });

  it('tries again while FCM is busy, and counts every try', async () => {
    const token = `token-${randomUUID()}`;
    scripts.set(token, (count) => (count <= 2 ? unavailable : sentFor(token)));
    const { event } = await sendFromShop(token);

    expect(await shopProduct.pushOutcomeOf(event.id, outcomeWaitMs)).toMatchObject({
      type: 'push.sent',
      data: { attempts: 3 },
    });
    expect((await pushState(database.url, event.id))?.attempts).toEqual([
      { outcome: 'deferred', statusCode: 503 },
      { outcome: 'deferred', statusCode: 503 },
      { outcome: 'sent', statusCode: 200 },
    ]);
  });

  it('gives up after five busy answers', async () => {
    const token = `token-${randomUUID()}`;
    scripts.set(token, () => unavailable);
    const { event } = await sendFromShop(token);

    expect(await shopProduct.pushOutcomeOf(event.id, outcomeWaitMs)).toMatchObject({
      type: 'push.failed',
      data: { reason: 'attempts_exhausted', attempts: 5 },
    });
  });

  it('never logs a token, a title or a body', () => {
    const text = JSON.stringify(service.logs.lines);

    expect(sentTexts.length).toBeGreaterThan(0);
    for (const secret of sentTexts) {
      expect(text).not.toContain(secret);
    }
  });

  function sentFor(token: string): Answer {
    return sentAnswer({ projectId: file.projectId, message: { token } });
  }
});

class Clumsy implements PushProvider {
  readonly name = 'clumsy';
  classified = 0;

  canSend(): boolean {
    return true;
  }

  async send(_app: string, _push: OutgoingPush): Promise<SentPush> {
    throw new Error('the wire came loose');
  }

  classify(): PushSendFailure {
    this.classified += 1;
    if (this.classified === 1) {
      throw new Error('the error could not be read');
    }
    return { kind: 'rejected', statusCode: undefined, errorCode: 'Error', detail: 'loose' };
  }
}

describe('a push delivery that throws', () => {
  const shop = uniqueApp('shop');
  let service: Service;
  let product: Product;

  beforeAll(async () => {
    await createProducerTopics(kafka, [shop]);
    service = await startService({
      databaseUrl: clumsyDatabase.url,
      kafka,
      smtp,
      producers: [{ app: shop, senders: ['shop@zigordev.test'] }],
      work: { pushProvider: new Clumsy() },
    });
    product = startProduct({ app: shop, databaseUrl: clumsyProductDatabase.url, kafka });
  }, 60_000);

  afterAll(async () => {
    await product?.stop();
    await service?.app.close();
  });

  it('is written down, and the job is tried again until it ends', async () => {
    const event = await product.requestPush(request(`token-${randomUUID()}`));

    expect(await product.pushOutcomeOf(event.id, outcomeWaitMs)).toMatchObject({
      type: 'push.failed',
      data: { reason: 'rejected', attempts: 1 },
    });
    expect(service.logs.find('push.delivery_failed')).toEqual([
      expect.objectContaining({ level: 'error', pushId: expect.any(String) }),
    ]);
  });
});
