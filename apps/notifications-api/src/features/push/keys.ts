import { createPrivateKey, type KeyObject } from 'node:crypto';
import type { Env } from '@zigordev/config';
import * as z from 'zod';

export const testKeyVariable = 'FCM_TEST_KEY';

const keyFileSchema = z.object({
  type: z.literal('service_account'),
  project_id: z.string().regex(/^[a-z][a-z0-9-]{4,29}$/),
  private_key_id: z.string().min(1),
  private_key: z.string().min(1),
  client_email: z.email(),
});

export interface ServiceAccountKey {
  readonly projectId: string;
  readonly keyId: string;
  readonly clientEmail: string;
  readonly privateKey: KeyObject;
}

export interface PushKeys {
  readonly apps: readonly string[];
  keyFor(app: string): ServiceAccountKey | undefined;
}

export function keyVariableOf(app: string): string {
  return `FCM_KEY_${app.toUpperCase().replaceAll('-', '_')}`;
}

export function parseServiceAccountKey(text: string, variable: string): ServiceAccountKey {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${variable} is not JSON: give the whole key file of a service account`);
  }
  const result = keyFileSchema.safeParse(parsed);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path.join('.')))];
    throw new Error(
      `${variable} is not the key file of a service account: check ${fields.join(', ')}`
    );
  }
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(result.data.private_key);
  } catch {
    throw new Error(`${variable} holds a private_key that is not a private key`);
  }
  if (privateKey.asymmetricKeyType !== 'rsa') {
    throw new Error(`${variable} holds a private_key that is not an RSA key`);
  }
  return {
    projectId: result.data.project_id,
    keyId: result.data.private_key_id,
    clientEmail: result.data.client_email,
    privateKey,
  };
}

function textOf(env: Env, variable: string): string | undefined {
  const value = env[variable]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

export function readPushKeys(env: Env, apps: readonly string[]): PushKeys {
  const known = new Set(apps.map(keyVariableOf));
  const stray = Object.keys(env).filter(
    (name) => name.startsWith('FCM_KEY_') && !known.has(name) && textOf(env, name) !== undefined
  );
  if (stray.length > 0) {
    throw new Error(`${stray.join(', ')} names no producer in the producers file`);
  }
  const testText = textOf(env, testKeyVariable);
  const testKey =
    testText === undefined ? undefined : parseServiceAccountKey(testText, testKeyVariable);
  const keys = new Map<string, ServiceAccountKey>();
  for (const app of apps) {
    const variable = keyVariableOf(app);
    const text = textOf(env, variable);
    const key = text === undefined ? testKey : parseServiceAccountKey(text, variable);
    if (key !== undefined) {
      keys.set(app, key);
    }
  }
  return {
    apps: [...keys.keys()],
    keyFor: (app) => keys.get(app),
  };
}
