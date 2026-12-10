import { sign } from 'node:crypto';
import * as z from 'zod';
import type { ServiceAccountKey } from './keys.ts';

export const googleTokenUrl = 'https://oauth2.googleapis.com/token';
export const fcmScope = 'https://www.googleapis.com/auth/firebase.messaging';

const assertionSeconds = 3600;
const refreshMarginMs = 5 * 60 * 1000;

const tokenAnswerSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});

const refusalSchema = z.object({ error: z.string().optional() });

export type Fetch = typeof globalThis.fetch;

export class TokenRefused extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(projectId: string, status: number, code: string | undefined) {
    super(`Google refused the key of the project ${projectId}: ${status} ${code ?? 'no code'}`);
    this.name = 'TokenRefused';
    this.status = status;
    this.code = code;
  }
}

function encoded(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function signedAssertion(
  key: ServiceAccountKey,
  issuedAt: Date,
  audience: string = googleTokenUrl
): string {
  const iat = Math.floor(issuedAt.getTime() / 1000);
  const header = encoded({ alg: 'RS256', typ: 'JWT', kid: key.keyId });
  const claims = encoded({
    iss: key.clientEmail,
    scope: fcmScope,
    aud: audience,
    iat,
    exp: iat + assertionSeconds,
  });
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), key.privateKey);
  return `${header}.${claims}.${signature.toString('base64url')}`;
}

export interface AccessTokensOptions {
  readonly tokenUrl?: string;
  readonly fetch?: Fetch;
  readonly now?: () => Date;
  readonly timeoutMs?: number;
}

interface Held {
  readonly token: string;
  readonly refreshAt: number;
}

export class AccessTokens {
  readonly #tokenUrl: string;
  readonly #fetch: Fetch;
  readonly #now: () => Date;
  readonly #timeoutMs: number;
  readonly #held = new Map<string, Held>();
  readonly #asking = new Map<string, Promise<string>>();

  constructor(options: AccessTokensOptions = {}) {
    this.#tokenUrl = options.tokenUrl ?? googleTokenUrl;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? (() => new Date());
    this.#timeoutMs = options.timeoutMs ?? 10_000;
  }

  tokenFor(key: ServiceAccountKey): Promise<string> {
    const name = `${key.clientEmail} ${key.keyId}`;
    const held = this.#held.get(name);
    if (held !== undefined && this.#now().getTime() < held.refreshAt) {
      return Promise.resolve(held.token);
    }
    let asking = this.#asking.get(name);
    if (asking === undefined) {
      asking = this.#ask(key, name).finally(() => {
        this.#asking.delete(name);
      });
      this.#asking.set(name, asking);
    }
    return asking;
  }

  forget(key: ServiceAccountKey): void {
    this.#held.delete(`${key.clientEmail} ${key.keyId}`);
  }

  async #ask(key: ServiceAccountKey, name: string): Promise<string> {
    const askedAt = this.#now();
    const response = await this.#fetch(this.#tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: signedAssertion(key, askedAt, this.#tokenUrl),
      }),
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    if (!response.ok) {
      const refusal = refusalSchema.safeParse(await response.json().catch(() => undefined));
      throw new TokenRefused(
        key.projectId,
        response.status,
        refusal.success ? refusal.data.error : undefined
      );
    }
    const answer = tokenAnswerSchema.parse(await response.json());
    const lifetimeMs = answer.expires_in * 1000;
    this.#held.set(name, {
      token: answer.access_token,
      refreshAt: askedAt.getTime() + lifetimeMs - Math.min(refreshMarginMs, lifetimeMs / 2),
    });
    return answer.access_token;
  }
}
