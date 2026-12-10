import { generateKeyPairSync, type KeyObject, randomUUID, verify } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const fcmScope = 'https://www.googleapis.com/auth/firebase.messaging';

export interface TestKeyFile {
  readonly text: string;
  readonly projectId: string;
  readonly clientEmail: string;
  readonly keyId: string;
  readonly publicKey: KeyObject;
}

export function makeKeyFile(projectId = 'zigordev-test'): TestKeyFile {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyId = randomUUID().replaceAll('-', '');
  const clientEmail = `push-sender@${projectId}.iam.gserviceaccount.com`;
  const text = JSON.stringify(
    {
      type: 'service_account',
      project_id: projectId,
      private_key_id: keyId,
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      client_email: clientEmail,
      client_id: '100000000000000000001',
      auth_uri: 'https://accounts.google.com/o/oauth2/auth',
      token_uri: 'https://oauth2.googleapis.com/token',
      universe_domain: 'googleapis.com',
    },
    null,
    2
  );
  return { text, projectId, clientEmail, keyId, publicKey };
}

export interface SentMessage {
  readonly projectId: string;
  readonly message: {
    readonly token: string;
    readonly notification?: { readonly title?: string; readonly body?: string };
    readonly android?: { readonly notification?: { readonly channel_id?: string } };
    readonly data?: Readonly<Record<string, string>>;
  };
}

export interface Answer {
  readonly status: number;
  readonly body: unknown;
}

export type Answerer = (message: SentMessage, index: number) => Answer;

export function sentAnswer(message: SentMessage): Answer {
  return {
    status: 200,
    body: { name: `projects/${message.projectId}/messages/0:${randomUUID()}` },
  };
}

export interface FcmErrorOptions {
  readonly errorCode?: string;
  readonly fields?: readonly string[];
  readonly message?: string;
}

export function fcmError(
  status: number,
  grpcStatus: string,
  options: FcmErrorOptions = {}
): Answer {
  const details: unknown[] = [];
  if (options.errorCode !== undefined) {
    details.push({
      '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
      errorCode: options.errorCode,
    });
  }
  if (options.fields !== undefined) {
    details.push({
      '@type': 'type.googleapis.com/google.rpc.BadRequest',
      fieldViolations: options.fields.map((field) => ({ field, description: 'Invalid value' })),
    });
  }
  return {
    status,
    body: {
      error: {
        code: status,
        message: options.message ?? 'The request was refused',
        status: grpcStatus,
        details,
      },
    },
  };
}

export const unregistered = fcmError(404, 'NOT_FOUND', {
  errorCode: 'UNREGISTERED',
  message: 'Requested entity was not found.',
});
export const invalidToken = fcmError(400, 'INVALID_ARGUMENT', {
  errorCode: 'INVALID_ARGUMENT',
  fields: ['message.token'],
  message: 'The registration token is not a valid FCM registration token',
});
export const unavailable = fcmError(503, 'UNAVAILABLE', {
  errorCode: 'UNAVAILABLE',
  message: 'The service is currently unavailable.',
});
export const quotaExceeded = fcmError(429, 'RESOURCE_EXHAUSTED', {
  errorCode: 'QUOTA_EXCEEDED',
  message: 'Quota exceeded for this project.',
});
export const senderMismatch = fcmError(403, 'PERMISSION_DENIED', {
  errorCode: 'SENDER_ID_MISMATCH',
  message: 'SenderId mismatch',
});

export interface Google {
  readonly url: string;
  readonly tokenUrl: string;
  readonly messages: readonly SentMessage[];
  readonly tokenRequests: number;
  answerWith(answerer: Answerer): void;
  revokeTokens(): void;
  reset(): void;
  close(): Promise<void>;
}

interface Claims {
  readonly iss?: unknown;
  readonly scope?: unknown;
  readonly aud?: unknown;
  readonly iat?: unknown;
  readonly exp?: unknown;
}

function decoded(part: string | undefined): Record<string, unknown> | undefined {
  if (part === undefined) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function answer(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

export async function startGoogle(keys: readonly TestKeyFile[]): Promise<Google> {
  const messages: SentMessage[] = [];
  const issued = new Map<string, string>();
  let tokenRequests = 0;
  let answerer: Answerer = (message) => sentAnswer(message);
  let tokenUrl = '';

  function grant(assertion: string): { projectId: string } | { refusal: string } {
    const [headerPart, claimsPart, signaturePart] = assertion.split('.');
    const header = decoded(headerPart);
    const claims = decoded(claimsPart) as Claims | undefined;
    const key = keys.find((candidate) => candidate.keyId === header?.kid);
    if (header?.alg !== 'RS256' || key === undefined || claims === undefined) {
      return { refusal: 'Invalid JWT header' };
    }
    const signed = verify(
      'sha256',
      Buffer.from(`${headerPart}.${claimsPart}`),
      key.publicKey,
      Buffer.from(signaturePart ?? '', 'base64url')
    );
    if (!signed) {
      return { refusal: 'Invalid JWT Signature.' };
    }
    const iat = Number(claims.iat);
    const exp = Number(claims.exp);
    if (
      claims.iss !== key.clientEmail ||
      claims.scope !== fcmScope ||
      claims.aud !== tokenUrl ||
      !Number.isInteger(iat) ||
      !Number.isInteger(exp) ||
      exp <= iat ||
      exp - iat > 3600
    ) {
      return { refusal: 'Invalid JWT claims.' };
    }
    return { projectId: key.projectId };
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await bodyOf(request);
    if (request.method === 'POST' && request.url === '/token') {
      tokenRequests += 1;
      const form = new URLSearchParams(body);
      if (form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
        answer(response, 400, { error: 'unsupported_grant_type' });
        return;
      }
      const granted = grant(form.get('assertion') ?? '');
      if ('refusal' in granted) {
        answer(response, 400, { error: 'invalid_grant', error_description: granted.refusal });
        return;
      }
      const accessToken = `ya29.test-${randomUUID()}`;
      issued.set(accessToken, granted.projectId);
      answer(response, 200, { access_token: accessToken, expires_in: 3599, token_type: 'Bearer' });
      return;
    }
    const send = /^\/v1\/projects\/([^/]+)\/messages:send$/.exec(request.url ?? '');
    if (request.method === 'POST' && send !== null) {
      const projectId = decodeURIComponent(send[1] ?? '');
      const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
      if (bearer === undefined || issued.get(bearer) !== projectId) {
        answer(response, 401, {
          error: {
            code: 401,
            message: 'Request had invalid authentication credentials.',
            status: 'UNAUTHENTICATED',
          },
        });
        return;
      }
      const parsed = JSON.parse(body) as { message: SentMessage['message'] };
      const message: SentMessage = { projectId, message: parsed.message };
      messages.push(message);
      const reply = answerer(message, messages.length - 1);
      answer(response, reply.status, reply.body);
      return;
    }
    answer(response, 404, { error: { code: 404, status: 'NOT_FOUND', message: 'No such route' } });
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      answer(response, 500, { error: { code: 500, status: 'INTERNAL', message: String(error) } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  tokenUrl = `${url}/token`;

  return {
    url,
    tokenUrl,
    messages,
    get tokenRequests() {
      return tokenRequests;
    },
    answerWith: (next) => {
      answerer = next;
    },
    revokeTokens: () => {
      issued.clear();
    },
    reset: () => {
      messages.length = 0;
      tokenRequests = 0;
      answerer = (message) => sentAnswer(message);
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}
