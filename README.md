# notifications

The notifications service of the zigordev platform. Every product sends its email and its push notifications through it: a product sends a request event over Kafka, the service delivers the email over SMTP or the push through Firebase Cloud Messaging, retries what can still succeed, and answers with an outcome event, sent or failed. toolkit's [record 0042](https://github.com/zigordev/toolkit/blob/main/docs/adr/0042-notifications-takes-requests-and-gives-outcomes-over-kafka.md) holds that decision.

The repo was made on 2026-11-25 from the API half of [toolkit](https://github.com/zigordev/toolkit)'s product template, step 5.1 of the Build plan. Step 5.2 replaced the template's example feature with the service, carried over from November's code: the queue, SMTP delivery, the outcomes and retries, and the deletion of message bodies after 30 days. On 2026-12-10, phase 6 added the push sender.

## What it is

| Path                            | What it holds                                                                                                                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/notifications-api`        | The service: a Fastify app on `@zigordev/api` that reads requests from Kafka, delivers them, and answers each one. Its producers in `producers.json`, its flags in `flags.json`, its image |
| `packages/notifications-events` | `@zigordev/notifications-events`: the two request events, their outcome events and the names of their topics, which the service and every product share                                    |
| `compose.yaml`                  | The whole product as it runs everywhere: the service, its migrate job and its PostgreSQL, each with its limits and health check                                                            |
| `compose.local.yaml`            | What differs on the laptop: the image is built here, mail goes to Mailpit, Kafka takes a throwaway password, PostgreSQL answers on `127.0.0.1:5435`, and the test key of push comes in     |
| `scripts/with-test-key.sh`      | Gives `pnpm local:up` and `pnpm dev api` the laptop's test key for push, when the laptop has one                                                                                           |
| `compose.production.yaml`       | What differs in production: the address, mail through Amazon SES, and that the deploy runs the migrate job itself                                                                          |
| `compose.test.ts`               | The test that holds the three compose files and the Dockerfile to the container rules                                                                                                      |
| `.env.production.example`       | The names of the secrets that production needs. Only the names: the values live in AWS Parameter Store                                                                                     |
| `.github/workflows/ci.yml`      | The repo's caller: the pipeline on every pull request, then Publish on every merge to `main`                                                                                               |
| `docs/`                         | How to start it on a clean laptop, how it reaches production, how a product sends email, and the decisions about this repo                                                                 |

Its product name is `notifications`, so its app is `notifications-api`. An app has one name, in its folder, its package, its compose service, its image, its telemetry and its Kafka user.

## Why it exists

One service delivers the email of every product, to Mailpit on the laptop and through Amazon SES in production. Delivery, retries, limits and the mail credentials then live in one place, with one log of every email. toolkit's [record 0019](https://github.com/zigordev/toolkit/blob/main/docs/adr/0019-email-through-the-notifications-service.md) chose the service, and record 0042 moved its requests and answers to Kafka, so a product keeps working while the service or the broker is down: its requests wait in its own outbox, then in Kafka.

Push follows the same path, as toolkit's records [0045](https://github.com/zigordev/toolkit/blob/main/docs/adr/0045-mobile-apps-are-built-with-expo-beside-the-web-app.md) and [0070](https://github.com/zigordev/toolkit/blob/main/docs/adr/0070-push-uses-expo-notifications-and-a-firebase-project-per-product.md) say: each product keeps its users' phones, and the service holds the keys that send to them, retries, and answers.

It is also the first real service through the whole pipeline, so it proves the service half of the platform. [Record 0001](docs/adr/0001-notifications-starts-from-the-api-half-of-the-template.md) says why it starts from the template.

## How it works

```mermaid
flowchart LR
  product["A product: its change and the request, in one transaction"] --> requests["Kafka: notifications.requests.app"]
  requests --> consumer["The service reads the request"]
  consumer --> accept["One transaction: the email and its delivery job"]
  accept --> worker["The delivery worker"]
  worker --> smtp["SMTP: Mailpit or Amazon SES"]
  worker --> outcome["One transaction: the attempt, the status and the outcome event"]
  outcome --> outcomes["Kafka: notifications.outcomes.app"]
  outcomes --> back["The product reads email.sent or email.failed"]
```

1. **A product sends a request.** It renders its email with `@zigordev/email` and writes an `email.requested` event into its own outbox with `@zigordev/events`, in the transaction of its own change. Its relay sends the event to its request topic, `notifications.requests.<app>`.
2. **The service accepts it once.** It reads every producer's request topic as its own Kafka user. In one transaction it stores the email and queues its delivery job in pg-boss, in its own PostgreSQL. The request's id is the email's key: a request that arrives twice is accepted once, and sent once. A sender that the product may not use fails at once.
3. **The worker delivers it.** It sends the email over SMTP, and records every attempt with its outcome. A reply of 4xx is tried again after a pause that grows, five times in all. A reply of 5xx fails at once. A provider that cannot be reached pauses all delivery and counts no attempt, and `/health` answers `degraded` until it answers again.
4. **The service answers.** When the email is sent, or has failed for good, the service writes `email.sent` or `email.failed` into its own outbox, in the same transaction as the email's new status, and its relay sends it to the product's outcome topic, `notifications.outcomes.<app>`. The outcome names the request, never the address.
5. **The bodies go after 30 days.** Every day at 03:17 UTC, a job deletes the HTML, the text and the reply-to address and name of every email that was sent or failed more than 30 days before. The trail of the email and of every attempt stays.

### A push

A push takes the same path, with its own queue, `push-deliveries`:

1. **A product sends a `push.requested` event** on the same request topic, with one phone's device token, a title, a body and, if wanted, data for the app.
2. **The service accepts it once,** in the same consumer as the email. It stores the push and queues its delivery in one transaction. When it has no key for the product, or the phone is an iPhone, the push fails at once as `not_configured`, and keeps neither its token nor its texts.
3. **The worker sends it to FCM.** It signs in to Google with the product's key, with Node's own crypto, and sends one request to FCM's HTTP v1 API. A busy FCM is asked again after 60 seconds, then after longer pauses, five times in all. A dead token, or a refusal, fails at once.
4. **The service answers** with `push.sent` or `push.failed` on the product's outcome topic. The reasons `unregistered` and `invalid_token` tell the product to forget that phone.
5. **The token and the texts go after 30 days,** in the same daily job as the email's bodies: the device token, the title, the body and the data. The device's id and the trail of every try stay.

[The user manual](docs/user-manual.md) shows a product's side, with code. Records [0002](docs/adr/0002-requests-and-outcomes-travel-on-topics-named-after-the-service.md), [0003](docs/adr/0003-delivery-carries-over-novembers-smtp-path-outcomes-and-retries.md) [0004](docs/adr/0004-bodies-are-deleted-30-days-after-an-email-ends.md) and [0005](docs/adr/0005-push-goes-straight-to-fcm-signed-in-with-nodes-own-crypto.md) hold the decisions.

## What it is built with

| Tool               | What it does here                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Node.js 26         | Runs the service. Its TypeScript files run directly, with no build step                                                  |
| Fastify 5          | Serves the health route and the OpenAPI pages. Products send no HTTP request to it                                       |
| `@zigordev/events` | Reads the requests from Kafka and sends the outcomes through the service's outbox, with retries, dead letters and traces |
| Apache Kafka 4     | The platform's broker, which `platform` runs. Each app signs in as its own user, with SCRAM-SHA-512                      |
| pg-boss            | The delivery queue, its retries and its dead letters, and the daily retention job, inside the service's own PostgreSQL   |
| nodemailer         | Sends each email over SMTP: to Mailpit on the laptop and in the tests, to Amazon SES in production                       |
| FCM HTTP v1        | Google's Firebase Cloud Messaging, which sends each push to an Android phone. Free on Firebase's Spark plan              |
| `node:crypto`      | Signs the service's sign-in to Google with the product's key, in RS256, with no Google library                           |
| `@zigordev/config` | Reads the settings from the environment once, and stops the service when one is wrong                                    |
| `@zigordev/otel`   | The traces, metrics and log lines, and the answer of the health route                                                    |
| `@zigordev/api`    | The base: the error format, the OpenAPI pages, the database and the stop                                                 |
| `@zigordev/flags`  | The feature flags, read from `flags.json` through OpenFeature, with no flag server                                       |
| PostgreSQL 18      | The service's database, in a container of its own on a network of its own                                                |
| Drizzle            | The queries, and with drizzle-kit the SQL of each migration                                                              |
| `@zigordev/test`   | A real PostgreSQL and a real Kafka for the tests. Testcontainers starts Mailpit beside them                              |
| Vitest 5           | Tests every path against real PostgreSQL, Kafka and Mailpit, the service once as a real process, and the compose files   |

The `@zigordev/*` packages come from npm, at the version that `pnpm-workspace.yaml` pins. Renovate proposes each new version.

## Quick start

It needs Docker. From the repo's folder:

```bash
pnpm install
```

```bash
pnpm check
```

`pnpm check` runs what CI runs: lint, build, type check, and every test with coverage. The tests start their own PostgreSQL, Kafka and Mailpit in containers, so nothing else has to run.

To run the product in containers, behind the shared services of `@zigordev/stack`:

```bash
pnpm local:up
```

Every other repo's `local:up` runs a copy of notifications from its published image, inside the shared services. This one stops that copy first, so the copy built from this folder alone reads the requests.

| Address                                      | Answers                                                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `http://notifications.localhost/health`      | The service's health: its version, and whether its database, flags, mail server, Kafka and its topics are up |
| `http://notifications.localhost/api/v1/docs` | The OpenAPI pages, which hold no business route                                                              |
| `http://mail.localhost`                      | Mailpit, with every email the service sent on this laptop                                                    |
| `http://grafana.localhost`                   | Grafana. The dashboard named App, in the folder zigordev, lists `notifications-api`                          |

To send a real push from the laptop, keep the key of the shared Firebase test project, `zigordev-test`, at `~/.config/zigordev/firebase/zigordev-test.service-account.json`, readable by you only. `pnpm local:up` and `pnpm dev api` pass it to the service as `FCM_TEST_KEY`. Without it, every push request fails as `not_configured`, and the log line `push.configured` lists no app. `pnpm local:down` stops the product and leaves the shared services running. [The local guide](docs/local-first-start.md) has every step, and `pnpm dev api` for hot reload.

## The settings

| Variable                           | Read by          | What it holds                                                                              | When it is not set                        |
| ---------------------------------- | ---------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------- |
| `OTEL_SERVICE_NAME`                | The API, the job | The app's one name                                                                         | The app does not start                    |
| `OTEL_SERVICE_VERSION`             | The API, the job | The version that runs, shown in its logs, traces and metrics                               | It is left out                            |
| `LOG_LEVEL`                        | The API, the job | `debug`, `info`, `warn` or `error`                                                         | `info`                                    |
| `PORT`, `HOST`                     | The API          | Where it listens                                                                           | 3000, on every address                    |
| `DATABASE_URL`                     | The API, the job | The address of the app's database, as its own role                                         | The app does not start                    |
| `DATABASE_ADMIN_URL`               | The job          | The superuser's address, to make the app's role and database                               | The job only migrates                     |
| `KAFKA_BROKERS`                    | The API          | The brokers, as `host:port`, separated by commas                                           | The API does not start                    |
| `KAFKA_USERNAME`, `KAFKA_PASSWORD` | The API          | Its Kafka user, `notifications-api`, and its password                                      | The API does not start                    |
| `SMTP_HOST`, `SMTP_PORT`           | The API          | The mail server                                                                            | The API does not start                    |
| `SMTP_SECURITY`                    | The API          | `starttls`, `tls` or `none`                                                                | `starttls`                                |
| `SMTP_USER`, `SMTP_PASSWORD`       | The API          | The sign-in of the mail server, both or neither                                            | No sign-in                                |
| `PRODUCERS_FILE`                   | The API          | The path of the list of apps that may send, with the senders each may use                  | Its own `producers.json`                  |
| `FLAGS_FILE`                       | The API          | The path of its flags file                                                                 | Its own `flags.json`                      |
| `DELIVERY_RETRY_DELAY_SECONDS`     | The API          | The first pause before a deferred email is tried again                                     | 30                                        |
| `DELIVERY_RETRY_DELAY_MAX_SECONDS` | The API          | The longest pause                                                                          | 300                                       |
| `PROVIDER_CHECK_INTERVAL_SECONDS`  | The API          | How often it asks the mail server whether it is up                                         | 30                                        |
| `EMAIL_BODY_RETENTION_DAYS`        | The API          | How long the bodies and the reply-to of a finished email are kept                          | 30                                        |
| `FCM_KEY_<APP>`                    | The API          | The service account key file of the app's Firebase project, such as `FCM_KEY_TEMPLATE_API` | The test key, if any                      |
| `FCM_TEST_KEY`                     | The API          | The key file of the shared test project, for every app without a key of its own            | The app's pushes fail as `not_configured` |
| `PUSH_RETRY_DELAY_SECONDS`         | The API          | The first pause before a push is tried again. FCM asks for at least 60                     | 60                                        |
| `PUSH_BODY_RETENTION_DAYS`         | The API          | How long the token, the title, the body and the data of a finished push are kept           | 30                                        |

The compose files set every one that a container needs. The service reads nothing but environment variables and its two files.

## The data

The service keeps its state in its own PostgreSQL, `notifications-postgres`, as the role `notifications_api`. On the laptop it answers at `127.0.0.1:5435`, beside the template's on 5433.

| Table            | Holds                                                                                                                                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `emails`         | One row per request: the producer, the request's id, the addresses, the subject, the bodies, the tags and the status                                      |
| `email_attempts` | One row per try: its outcome, the SMTP code, the provider's message id and how long it took                                                               |
| `pushes`         | One row per push request: the producer, the request's id, the device's id, platform and token, the texts and the status                                   |
| `push_attempts`  | One row per try: its outcome, FCM's status and error code, its message id and how long it took                                                            |
| `events_outbox`  | The outcome events waiting for the relay, from `@zigordev/events`                                                                                         |
| `events_handled` | The ids of the requests already read, kept 30 days, from `@zigordev/events`                                                                               |
| `pgboss.*`       | pg-boss's own schema: the queues `email-deliveries`, `email-dead-letters`, `email-retention`, `push-deliveries` and `push-dead-letters`, and the schedule |

Before the service starts, the one-shot job `notifications-api-migrate` makes the role and the database when they are missing, applies the migrations in `apps/notifications-api/drizzle/`, then installs pg-boss's schema, its five queues and the daily schedule. The service starts pg-boss without changing its schema, and refuses to start when a queue is missing. A change to the tables is a migration: `pnpm --dir apps/notifications-api run db:generate --name <change>` writes its SQL, and the `add-migration` skill holds the steps.

## What it reports

Nothing personal reaches a log line, a metric or a span: no address, no subject, no body, no device token, no push title. Log lines name the email's or the push's id, the request's id and the producer.

| Log event                | Level | Means                                                                     |
| ------------------------ | ----- | ------------------------------------------------------------------------- |
| `email.accepted`         | info  | A request was stored and its delivery queued                              |
| `email.replayed`         | info  | A request arrived again, and was not stored twice                         |
| `email.sender_forbidden` | warn  | A request named a sender its product may not use, and failed at once      |
| `email.sent`             | info  | The mail server took the email                                            |
| `email.retry_scheduled`  | warn  | A deferred attempt, which will be tried again                             |
| `email.dead_lettered`    | error | The email failed for good, with its reason                                |
| `email.delivery_failed`  | error | A delivery threw. Its job is tried again                                  |
| `provider.unavailable`   | error | The mail server cannot be reached or refuses the sign-in. Delivery pauses |
| `provider.recovered`     | info  | The mail server answers again. Delivery goes on                           |
| `email.bodies_deleted`   | info  | The daily job deleted old bodies, with their count                        |
| `email.retention_failed` | error | The daily job failed. pg-boss tries it again                              |
| `push.configured`        | info  | At start: the apps the service holds a push key for                       |
| `push.accepted`          | info  | A push request was stored and its delivery queued                         |
| `push.replayed`          | info  | A push request arrived again, and was not stored twice                    |
| `push.not_configured`    | warn  | No key sends this push, or it is for an iPhone. It failed at once         |
| `push.sent`              | info  | FCM took the push                                                         |
| `push.retry_scheduled`   | warn  | FCM was busy. The push will be tried again                                |
| `push.dead_lettered`     | error | The push failed for good, with its reason. `info` when the device is gone |
| `push.delivery_failed`   | error | A push delivery threw. Its job is tried again                             |
| `push.bodies_deleted`    | info  | The daily job deleted the texts of old pushes, with their count           |
| `push.retention_failed`  | error | That part of the daily job failed. pg-boss tries it again                 |
| `queue.failed`           | error | pg-boss reported an error                                                 |

| Metric                                  | Labels            | Reports                                                                                       |
| --------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------- |
| `notifications.email.accepts`           | producer, outcome | Requests read: `created`, `replayed` or `forbidden`                                           |
| `notifications.email.sends`             | producer, outcome | Attempts: `sent`, `deferred`, `rejected` or `provider_unavailable`                            |
| `notifications.email.deliveries`        | producer, outcome | Emails that ended: `sent` or `failed`                                                         |
| `notifications.email.delivery.duration` | producer          | Seconds from the request to the mail server taking it                                         |
| `notifications.provider.up`             | none              | `1` while the last check of the mail server passed, `0` while it failed. It checks every 30 s |
| `notifications.push.accepts`            | producer, outcome | Push requests read: `created`, `replayed` or `not_configured`                                 |
| `notifications.push.sends`              | producer, outcome | Tries: `sent`, `deferred`, `rejected`, `unregistered`, `invalid_token` or `not_configured`    |
| `notifications.push.deliveries`         | producer, outcome | Pushes that ended: `sent`, or the reason they failed                                          |
| `notifications.push.delivery.duration`  | producer          | Seconds from the request to FCM taking it                                                     |

`@zigordev/events` adds the messaging metrics of the requests and the outcomes, and pg-boss those of its queues, among them `pgboss.queue.jobs`: the jobs of each queue by state. One trace follows a request from the product's send, through the service's consumer, the queue and the SMTP send, to the outcome's send. An idle service starts no trace.

### The alerts that watch it

Four alert rules in `platform` read these numbers and email the owner. Each links its runbook, the page that says how to check and fix what it found.

| Alert                                                                                                                                       | Reads                                      | Fires when                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| [An email failed for good](https://github.com/zigordev/platform/blob/main/docs/runbooks/email-failed-for-good.md)                           | `notifications.email.deliveries`           | An email ended as `failed`, for any reason, in the last 10 minutes                               |
| [Jobs are waiting](https://github.com/zigordev/platform/blob/main/docs/runbooks/jobs-are-waiting.md)                                        | `pgboss.queue.jobs`                        | A queue has had jobs ready to start for 15 minutes. On `email-deliveries`, those jobs are emails |
| [The mail server cannot be reached](https://github.com/zigordev/platform/blob/main/docs/runbooks/mail-server-cannot-be-reached.md)          | `notifications.provider.up`                | The check of the mail server has failed for 10 minutes, with or without emails waiting           |
| [An app cannot be reached from outside](https://github.com/zigordev/platform/blob/main/docs/runbooks/app-cannot-be-reached-from-outside.md) | Grafana Cloud's outside check of `/health` | The latest check from every place has failed for 5 minutes. A `503` from `/health` fails it too  |

The names are the contract with those rules. Renaming one of these metrics, an `outcome` value or the queue `email-deliveries` silences its alert, so such a change comes with a pull request in `platform`.

## How it runs in containers

`compose.yaml` describes each service once, and the other two files hold only what differs. The service runs as the user `node`, on a read-only file system, with no capability, under 256 MiB and one CPU, behind a health check that also fails while `/tmp/drain` exists, so a deploy drains it first. The check gives the service 120 seconds to start, as toolkit's [record 0071](https://github.com/zigordev/toolkit/blob/main/docs/adr/0071-apps-get-120-seconds-to-start-before-their-health-check-counts.md) says: on 2026-12-07, on a host that had just booted, the service took 57 seconds to come back, and another product's API did not start in time. The database's image is pinned by its digest, and the tests run the same one. The image carries `producers.json` and `flags.json`, so a change to either goes live with the deploy of its merge.

`pnpm check:contract` builds the image and holds it, and the compose files, to the twelve promises of [the platform page](https://github.com/zigordev/toolkit/blob/main/docs/handbook/the-platform.md). The pipeline runs it on every pull request.

## How it reaches production

`.github/workflows/ci.yml` runs the pipeline and its gate `check` on a pull request: once for each push and once for each edit of its title, its description or its labels, in two queues, so that neither run stops the other. On a merge to `main`, Publish builds `ghcr.io/zigordev/notifications-api` for arm64 and attests it. Deploy then sends the commit to the host, and waits until `https://notifications.zigordev.com/health` names it, or rolls back. Release tags the next version and publishes `@zigordev/notifications-events` to npm when a merge's title gives one: a `feat` gives a minor version, a `fix` a patch. [How it reaches production](docs/cloud-first-deploy.md) says what each step needs.

## What is left for later

- **An alert on push:** a rule in `platform` that fires when a push fails for good for a reason other than a gone device, read from `notifications.push.deliveries`.
- **A key per product in production:** each product with a phone app gets its own Firebase project and key when it first ships. No product in production sends a push yet.
- **APNs:** pushes to iPhones fail as `not_configured` until the service signs in to Apple's push service, in ES256 over HTTP/2.
