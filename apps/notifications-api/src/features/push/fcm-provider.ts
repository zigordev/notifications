import type { Platform } from '@zigordev/notifications-events';
import * as z from 'zod';
import { AccessTokens, type Fetch, TokenRefused } from './access-tokens.ts';
import type { PushKeys, ServiceAccountKey } from './keys.ts';
import type {
  OutgoingPush,
  PushFailureKind,
  PushProvider,
  PushSendFailure,
  SentPush,
} from './provider.ts';

export const fcmUrl = 'https://fcm.googleapis.com';
export const androidChannel = 'default';

const detailLimit = 300;
const deferredCodes = new Set(['QUOTA_EXCEEDED', 'UNAVAILABLE', 'INTERNAL']);

const sentSchema = z.object({ name: z.string().min(1) });

const refusalSchema = z.object({
  error: z.object({
    code: z.number().optional(),
    message: z.string().optional(),
    status: z.string().optional(),
    details: z
      .array(
        z.looseObject({
          '@type': z.string().optional(),
          errorCode: z.string().optional(),
          fieldViolations: z.array(z.looseObject({ field: z.string().optional() })).optional(),
        })
      )
      .optional(),
  }),
});

export class NotConfigured extends Error {
  constructor(app: string, platform: Platform) {
    super(`No key lets ${app} send a push to ${platform}`);
    this.name = 'NotConfigured';
  }
}

export class FcmRefused extends Error {
  readonly status: number;
  readonly errorCode: string | undefined;
  readonly fields: readonly string[];

  constructor(status: number, errorCode: string | undefined, message: string, fields: string[]) {
    super(message);
    this.name = 'FcmRefused';
    this.status = status;
    this.errorCode = errorCode;
    this.fields = fields;
  }
}

async function refusalOf(response: Response): Promise<FcmRefused> {
  const parsed = refusalSchema.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) {
    return new FcmRefused(response.status, undefined, `FCM answered ${response.status}`, []);
  }
  const { error } = parsed.data;
  const details = error.details ?? [];
  const fcmCode = details.find((detail) => detail['@type']?.endsWith('fcm.v1.FcmError'))?.errorCode;
  const fields = details.flatMap((detail) =>
    (detail.fieldViolations ?? []).flatMap((violation) =>
      violation.field === undefined ? [] : [violation.field]
    )
  );
  return new FcmRefused(
    response.status,
    fcmCode ?? error.status,
    error.message ?? `FCM answered ${response.status}`,
    fields
  );
}

function isTokenProblem(refused: FcmRefused): boolean {
  return (
    refused.status === 400 &&
    (refused.fields.includes('message.token') || /registration token/i.test(refused.message))
  );
}

function kindOf(refused: FcmRefused): PushFailureKind {
  if (refused.errorCode === 'UNREGISTERED') {
    return 'unregistered';
  }
  if (isTokenProblem(refused)) {
    return 'invalid_token';
  }
  if (
    refused.status === 429 ||
    refused.status >= 500 ||
    deferredCodes.has(refused.errorCode ?? '')
  ) {
    return 'deferred';
  }
  return 'rejected';
}

function failure(
  kind: PushFailureKind,
  statusCode: number | undefined,
  errorCode: string | undefined,
  detail: string
): PushSendFailure {
  return { kind, statusCode, errorCode, detail: detail.slice(0, detailLimit) };
}

export interface FcmProviderOptions {
  readonly keys: PushKeys;
  readonly tokens?: AccessTokens;
  readonly url?: string;
  readonly fetch?: Fetch;
  readonly timeoutMs?: number;
}

export function createFcmProvider(options: FcmProviderOptions): PushProvider {
  const fetch = options.fetch ?? globalThis.fetch;
  const tokens = options.tokens ?? new AccessTokens({ fetch });
  const url = options.url ?? fcmUrl;
  const timeoutMs = options.timeoutMs ?? 15_000;

  async function post(key: ServiceAccountKey, push: OutgoingPush): Promise<Response> {
    const accessToken = await tokens.tokenFor(key);
    return fetch(`${url}/v1/projects/${encodeURIComponent(key.projectId)}/messages:send`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        message: {
          token: push.token,
          notification: { title: push.title, body: push.body },
          android: { notification: { channel_id: androidChannel } },
          ...(Object.keys(push.data).length === 0 ? {} : { data: push.data }),
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  function keyOf(app: string, platform: Platform): ServiceAccountKey | undefined {
    return platform === 'android' ? options.keys.keyFor(app) : undefined;
  }

  return {
    name: 'fcm',
    canSend: (app, platform) => keyOf(app, platform) !== undefined,
    async send(app, push): Promise<SentPush> {
      const key = keyOf(app, push.platform);
      if (key === undefined) {
        throw new NotConfigured(app, push.platform);
      }
      let response = await post(key, push);
      if (response.status === 401) {
        tokens.forget(key);
        response = await post(key, push);
      }
      if (!response.ok) {
        throw await refusalOf(response);
      }
      return { messageId: sentSchema.parse(await response.json()).name };
    },
    classify(error): PushSendFailure {
      if (error instanceof NotConfigured) {
        return failure('not_configured', undefined, undefined, error.message);
      }
      if (error instanceof FcmRefused) {
        return failure(
          kindOf(error),
          error.status,
          error.errorCode,
          `${error.status} ${error.errorCode ?? ''} ${error.message}`.replace(/\s+/g, ' ')
        );
      }
      if (error instanceof TokenRefused) {
        const kind = error.status >= 500 || error.status === 429 ? 'deferred' : 'rejected';
        return failure(kind, error.status, error.code, error.message);
      }
      const name = error instanceof Error ? error.name : 'Error';
      const message = error instanceof Error ? error.message : String(error);
      return failure('deferred', undefined, name, `${name}: ${message}`);
    },
  };
}
