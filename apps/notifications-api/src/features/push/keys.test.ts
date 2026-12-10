import { generateKeyPairSync } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { makeKeyFile, type TestKeyFile } from '../../../test/google.ts';
import { keyVariableOf, parseServiceAccountKey, readPushKeys, testKeyVariable } from './keys.ts';

let test: TestKeyFile;
let shop: TestKeyFile;

beforeAll(() => {
  test = makeKeyFile('zigordev-test');
  shop = makeKeyFile('zigordev-shop');
});

function errorOf(read: () => unknown): Error {
  try {
    read();
  } catch (error) {
    return error as Error;
  }
  throw new Error('it did not throw');
}

function edited(file: TestKeyFile, change: Record<string, unknown>): string {
  return JSON.stringify({ ...JSON.parse(file.text), ...change });
}

describe('keyVariableOf', () => {
  it('names the key of an app in capitals, with underscores for dashes', () => {
    expect(keyVariableOf('template-api')).toBe('FCM_KEY_TEMPLATE_API');
    expect(keyVariableOf('shop-api')).toBe('FCM_KEY_SHOP_API');
  });
});

describe('parseServiceAccountKey', () => {
  it('reads the project, the key id, the account and the private key of a key file', () => {
    const key = parseServiceAccountKey(test.text, 'FCM_TEST_KEY');

    expect(key).toMatchObject({
      projectId: 'zigordev-test',
      keyId: test.keyId,
      clientEmail: test.clientEmail,
    });
    expect(key.privateKey.asymmetricKeyType).toBe('rsa');
    expect(key.privateKey.type).toBe('private');
  });

  it.each([
    [
      'text that is not JSON',
      'not json',
      'FCM_TEST_KEY is not JSON: give the whole key file of a service account',
    ],
    [
      'the key of something that is no service account',
      JSON.stringify({ type: 'authorized_user' }),
      'FCM_TEST_KEY is not the key file of a service account: check type, project_id, private_key_id, private_key, client_email',
    ],
  ])('refuses %s, and says why', (_name, text, message) => {
    expect(errorOf(() => parseServiceAccountKey(text, 'FCM_TEST_KEY')).message).toBe(message);
  });

  it('refuses a key file with a project id that cannot be one, and names the field', () => {
    const error = errorOf(() =>
      parseServiceAccountKey(edited(test, { project_id: 'Not A Project' }), 'FCM_TEST_KEY')
    );

    expect(error.message).toBe(
      'FCM_TEST_KEY is not the key file of a service account: check project_id'
    );
  });

  it('refuses a private key that is not one, without repeating it', () => {
    const error = errorOf(() =>
      parseServiceAccountKey(edited(test, { private_key: 'secret-looking text' }), 'FCM_TEST_KEY')
    );

    expect(error.message).toBe('FCM_TEST_KEY holds a private_key that is not a private key');
    expect(error.message).not.toContain('secret-looking');
  });

  it('refuses a private key that is not RSA, because Google signs only with RS256', () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });

    expect(
      errorOf(() => parseServiceAccountKey(edited(test, { private_key: pem }), 'FCM_TEST_KEY'))
        .message
    ).toBe('FCM_TEST_KEY holds a private_key that is not an RSA key');
  });

  it('never puts the private key in an error', () => {
    const error = errorOf(() =>
      parseServiceAccountKey(edited(test, { client_email: 'nobody' }), 'FCM_TEST_KEY')
    );

    expect(error.message).not.toContain('PRIVATE KEY');
    expect(error.message).toContain('client_email');
  });
});

describe('readPushKeys', () => {
  it('gives no app a key when there is none', () => {
    const keys = readPushKeys({}, ['shop-api', 'blog-api']);

    expect(keys.apps).toEqual([]);
    expect(keys.keyFor('shop-api')).toBeUndefined();
  });

  it('lends the test key to every app without a key of its own', () => {
    const keys = readPushKeys({ [testKeyVariable]: test.text }, ['shop-api', 'blog-api']);

    expect(keys.apps).toEqual(['shop-api', 'blog-api']);
    expect(keys.keyFor('blog-api')?.projectId).toBe('zigordev-test');
  });

  it("uses an app's own key before the test key", () => {
    const keys = readPushKeys({ [testKeyVariable]: test.text, FCM_KEY_SHOP_API: shop.text }, [
      'shop-api',
      'blog-api',
    ]);

    expect(keys.keyFor('shop-api')?.projectId).toBe('zigordev-shop');
    expect(keys.keyFor('blog-api')?.projectId).toBe('zigordev-test');
  });

  it('gives a key only to the apps that have one, when there is no test key', () => {
    const keys = readPushKeys({ FCM_KEY_SHOP_API: shop.text, FCM_TEST_KEY: '  ' }, [
      'shop-api',
      'blog-api',
    ]);

    expect(keys.apps).toEqual(['shop-api']);
    expect(keys.keyFor('blog-api')).toBeUndefined();
  });

  it('refuses a key for an app that sends nothing, which is most likely a typing error', () => {
    expect(() => readPushKeys({ FCM_KEY_SHOPAPI: shop.text }, ['shop-api'])).toThrow(
      'FCM_KEY_SHOPAPI names no producer in the producers file'
    );
  });

  it('refuses a broken key, and names its variable', () => {
    expect(() => readPushKeys({ FCM_KEY_SHOP_API: '{}' }, ['shop-api'])).toThrow(
      /^FCM_KEY_SHOP_API is not the key file of a service account/
    );
  });
});
