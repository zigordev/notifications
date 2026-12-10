import type { Platform } from '@zigordev/notifications-events';

export interface OutgoingPush {
  readonly platform: Platform;
  readonly token: string;
  readonly title: string;
  readonly body: string;
  readonly data: Readonly<Record<string, string>>;
}

export interface SentPush {
  readonly messageId: string;
}

export type PushFailureKind =
  | 'deferred'
  | 'rejected'
  | 'unregistered'
  | 'invalid_token'
  | 'not_configured';

export interface PushSendFailure {
  readonly kind: PushFailureKind;
  readonly statusCode: number | undefined;
  readonly errorCode: string | undefined;
  readonly detail: string;
}

export interface PushProvider {
  readonly name: string;
  canSend(app: string, platform: Platform): boolean;
  send(app: string, push: OutgoingPush): Promise<SentPush>;
  classify(error: unknown): PushSendFailure;
}
