import { verify } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { makeKeyFile, type TestKeyFile } from '../../../test/google.ts';
import {
  AccessTokens,
  type Fetch,
  fcmScope,
  googleTokenUrl,
  signedAssertion,
  TokenRefused,
} from './access-tokens.ts';
import { parseServiceAccountKey, type ServiceAccountKey } from './keys.ts';

let file: TestKeyFile;
let key: ServiceAccountKey;

beforeAll(() => {
  file = makeKeyFile();
  key = parseServiceAccountKey(file.text, 'FCM_TEST_KEY');
});

function part(jwt: string, index: number): Record<string, unknown> {
  return JSON.parse(Buffer.from(jwt.split('.')[index] ?? '', 'base64url').toString('utf8'));
}

interface Call {
  readonly url: string;
  readonly form: URLSearchParams;
}

function google(...answers: Array<() => Response>) {
  const calls: Call[] = [];
  const fetch: Fetch = async (input, init) => {
    calls.push({ url: String(input), form: new URLSearchParams(String(init?.body)) });
    const next = answers.shift();
    if (next === undefined) {
      throw new Error('Google was asked more often than the test expected');
    }
    return next();
  };
  return { calls, fetch };
}

function granted(token: string, expiresIn = 3599): () => Response {
  return () => Response.json({ access_token: token, expires_in: expiresIn, token_type: 'Bearer' });
}

describe('signedAssertion', () => {
  it('signs the claims Google asks of a service account with its key, in RS256', () => {
    const issuedAt = new Date('2026-12-10T10:00:00.000Z');
    const jwt = signedAssertion(key, issuedAt);
    const [header, claims, signature] = jwt.split('.');

    expect(part(jwt, 0)).toEqual({ alg: 'RS256', typ: 'JWT', kid: file.keyId });
    expect(part(jwt, 1)).toEqual({
      iss: file.clientEmail,
      scope: fcmScope,
      aud: googleTokenUrl,
      iat: 1_796_896_800,
      exp: 1_796_900_400,
    });
    expect(
      verify(
        'sha256',
        Buffer.from(`${header}.${claims}`),
        file.publicKey,
        Buffer.from(signature ?? '', 'base64url')
      )
    ).toBe(true);
  });

  it('names the address it is sent to as its audience', () => {
    expect(part(signedAssertion(key, new Date(), 'http://127.0.0.1:1/token'), 1).aud).toBe(
      'http://127.0.0.1:1/token'
    );
  });
});

describe('AccessTokens', () => {
  it('trades a signed assertion for an access token, as the JWT bearer grant says', async () => {
    const { calls, fetch } = google(granted('ya29.first'));
    const tokens = new AccessTokens({ fetch });

    expect(await tokens.tokenFor(key)).toBe('ya29.first');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(googleTokenUrl);
    expect(calls[0]?.form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(part(calls[0]?.form.get('assertion') ?? '', 1).iss).toBe(file.clientEmail);
  });

  it('keeps the token until five minutes before it expires, then asks for a new one', async () => {
    let now = new Date('2026-12-10T10:00:00.000Z');
    const { calls, fetch } = google(granted('ya29.first', 3600), granted('ya29.second', 3600));
    const tokens = new AccessTokens({ fetch, now: () => now });

    expect(await tokens.tokenFor(key)).toBe('ya29.first');
    now = new Date('2026-12-10T10:54:59.000Z');
    expect(await tokens.tokenFor(key)).toBe('ya29.first');
    now = new Date('2026-12-10T10:55:00.000Z');
    expect(await tokens.tokenFor(key)).toBe('ya29.second');
    expect(calls).toHaveLength(2);
  });

  it('renews a short-lived token at half its life', async () => {
    let now = new Date('2026-12-10T10:00:00.000Z');
    const { calls, fetch } = google(granted('ya29.first', 120), granted('ya29.second', 120));
    const tokens = new AccessTokens({ fetch, now: () => now });

    await tokens.tokenFor(key);
    now = new Date('2026-12-10T10:00:59.000Z');
    expect(await tokens.tokenFor(key)).toBe('ya29.first');
    now = new Date('2026-12-10T10:01:00.000Z');
    expect(await tokens.tokenFor(key)).toBe('ya29.second');
    expect(calls).toHaveLength(2);
  });

  it('asks Google once when many pushes need a token at the same time', async () => {
    const { calls, fetch } = google(granted('ya29.shared'));
    const tokens = new AccessTokens({ fetch });

    const all = await Promise.all([
      tokens.tokenFor(key),
      tokens.tokenFor(key),
      tokens.tokenFor(key),
    ]);

    expect(all).toEqual(['ya29.shared', 'ya29.shared', 'ya29.shared']);
    expect(calls).toHaveLength(1);
  });

  it('asks again after it is told to forget a token that FCM refused', async () => {
    const { calls, fetch } = google(granted('ya29.first'), granted('ya29.second'));
    const tokens = new AccessTokens({ fetch });

    await tokens.tokenFor(key);
    tokens.forget(key);

    expect(await tokens.tokenFor(key)).toBe('ya29.second');
    expect(calls).toHaveLength(2);
  });

  it("throws Google's refusal with its status and code, and asks again on the next push", async () => {
    const { calls, fetch } = google(
      () =>
        Response.json(
          { error: 'invalid_grant', error_description: 'Invalid JWT' },
          { status: 400 }
        ),
      granted('ya29.after')
    );
    const tokens = new AccessTokens({ fetch });

    const refused = await tokens.tokenFor(key).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(TokenRefused);
    expect(refused).toMatchObject({ status: 400, code: 'invalid_grant' });
    expect((refused as Error).message).toBe(
      'Google refused the key of the project zigordev-test: 400 invalid_grant'
    );
    expect(await tokens.tokenFor(key)).toBe('ya29.after');
    expect(calls).toHaveLength(2);
  });

  it('throws a refusal without a code when Google answers with no JSON', async () => {
    const { fetch } = google(() => new Response('Bad gateway', { status: 502 }));
    const tokens = new AccessTokens({ fetch });

    await expect(tokens.tokenFor(key)).rejects.toMatchObject({ status: 502, code: undefined });
  });

  it('refuses an answer without an access token', async () => {
    const { fetch } = google(() => Response.json({ token_type: 'Bearer' }));
    const tokens = new AccessTokens({ fetch });

    await expect(tokens.tokenFor(key)).rejects.toThrow();
  });
});
