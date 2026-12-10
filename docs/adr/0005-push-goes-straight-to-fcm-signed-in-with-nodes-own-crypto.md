# 0005. Push goes straight to FCM, signed in with Node's own crypto

- Status: accepted
- Date: 2026-12-10
- Supersedes: none

## Context

toolkit's records [0045](https://github.com/zigordev/toolkit/blob/main/docs/adr/0045-mobile-apps-are-built-with-expo-beside-the-web-app.md) and [0070](https://github.com/zigordev/toolkit/blob/main/docs/adr/0070-push-uses-expo-notifications-and-a-firebase-project-per-product.md) fixed the path of a push. The service sends it straight to Google's Firebase Cloud Messaging, FCM, and later to Apple's push service, APNs. Each product keeps its users' device tokens and sends one with each push request over Kafka. Each product has its own Firebase project, and one shared project, `zigordev-test`, holds the test builds of every app.

Three things were left open. The owner chose each one on 2026-12-10:

- **How the service signs in to FCM.** The owner chose "A, Node's own tools".
- **What in the template sends a push.** The owner chose "A, a test button". The template's own records hold that part.
- **Where the laptop keeps the test project's key.** The owner chose "A, a file".

Facts, read on the vendors' own pages on 2026-12-10:

- FCM is "No-cost" on Firebase's free Spark plan. Its HTTP v1 API takes one message per request, of at most 4096 bytes.
- A server outside Google's cloud signs a JWT with its service account's private key, in RS256, and trades it at `https://oauth2.googleapis.com/token` for an access token that lasts an hour.
- FCM answers `UNREGISTERED`, or `INVALID_ARGUMENT` about `message.token`, when a token is dead. It answers `QUOTA_EXCEEDED`, `UNAVAILABLE` or `INTERNAL` when it should be asked again later, at least a minute later after `QUOTA_EXCEEDED`.
- google-auth-library 11.4.0 and firebase-admin 14.6.0 are both under Apache-2.0. firebase-admin brings clients for Firestore and Cloud Storage that the service would never use.
- A service account key file is about 2.3 KB, under the 4 KB of a free standard parameter in Parameter Store.

## Decision

- The service reads `push.requested` on each producer's request topic, beside `email.requested`, in the same consumer. It stores the push and queues its delivery on `push-deliveries` in one transaction, as it does for an email.
- It signs in with `node:crypto` and `fetch`, and sends with `fetch` to FCM's HTTP v1 API. It keeps each access token until five minutes before it expires. No Google library is added.
- A producer's key is the whole key file in `FCM_KEY_<APP>`, such as `FCM_KEY_TEMPLATE_API`. `FCM_TEST_KEY` holds the key of `zigordev-test`, and serves every producer without a key of its own. In production a key lives in Parameter Store as `/notifications/NOTIFICATIONS_API_FCM_KEY_<APP>`, stored by the owner.
- On the laptop the test key is the file `~/.config/zigordev/firebase/zigordev-test.service-account.json`, readable by its owner only. `pnpm local:up` and `pnpm dev api` pass it to the service when it exists.
- A push the service has no key for fails at once as `not_configured`, and keeps no token, title, body or data. So does every push to an iPhone until APNs is built.
- A dead token ends as `unregistered` or `invalid_token`, and the product then forgets that device. A busy FCM is asked again after 60 seconds, then after longer pauses, five times in all.
- The device token, the title, the body and the data are deleted 30 days after a push ends, by the daily job of [record 0004](0004-bodies-are-deleted-30-days-after-an-email-ends.md). The device's id stays, so the trail still says which phone a push was for. No log line, metric or span holds a token, a title or a body.

## Consequences

- No new dependency, and nothing in the image that the service does not use. The service owns about 450 lines that read the keys, sign in and send, tested against a stand-in of Google's two endpoints.
- A change in how Google signs in servers is the service's to follow, where a library would follow it for us. The flow is the JWT bearer grant of RFC 7523, the one Google documents for every server that signs in with a service account.
- A product with a phone app needs its key in Parameter Store, a line in `.env.production.example` and one in `compose.production.yaml` before its first push in production.
- APNs needs its own sign-in, in ES256 over HTTP/2, when the first iPhone app ships.

## Alternatives considered

- **google-auth-library.** Google's own sign-in, which follows any change for us. It adds a dependency and its updates, for one request an hour.
- **firebase-admin.** The whole Firebase server SDK, with sending built in. It brings Firestore and Cloud Storage clients that the service would never use.
- **A key file mounted into the container.** Google's usual way, through `GOOGLE_APPLICATION_CREDENTIALS`. The platform's deploy passes secrets as environment variables only, so production would need a second path.
- **The key in each repo's `.env.local`.** One copy per repo instead of one file for the laptop.
