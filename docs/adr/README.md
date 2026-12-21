# Decision records

Each significant decision about this repo gets one short record: the context, the decision, its consequences and the alternatives that were not taken. A record is written for a reader who was not there.

The records are numbered from 0001. An accepted record is never edited: a new record supersedes it by naming it, and this index then marks the old one as superseded.

The decisions that shape the whole platform are not here. They are recorded once, [in toolkit](https://github.com/zigordev/toolkit/blob/main/docs/adr/README.md). A record here that follows from one there names it and does not repeat it.

To add one, use the `write-decision-record` skill, or copy [its template](../../.claude/skills/write-decision-record/template.md) to `NNNN-short-title.md` with the next free number, and add a row here in the same pull request.

| #                                                                              | Decision                                                         | Date       | Status                                                                                                                              |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| [0001](0001-notifications-starts-from-the-api-half-of-the-template.md)         | Notifications starts from the API half of the template           | 2026-11-25 | accepted                                                                                                                            |
| [0002](0002-requests-and-outcomes-travel-on-topics-named-after-the-service.md) | Requests and outcomes travel on topics named after the service   | 2026-11-25 | accepted                                                                                                                            |
| [0003](0003-delivery-carries-over-novembers-smtp-path-outcomes-and-retries.md) | Delivery carries over November's SMTP path, outcomes and retries | 2026-11-25 | accepted                                                                                                                            |
| [0004](0004-bodies-are-deleted-30-days-after-an-email-ends.md)                 | Bodies are deleted 30 days after an email ends                   | 2026-11-25 | accepted                                                                                                                            |
| [0005](0005-push-goes-straight-to-fcm-signed-in-with-nodes-own-crypto.md)      | Push goes straight to FCM, signed in with Node's own crypto      | 2026-12-10 | superseded by [toolkit's 0088](https://github.com/zigordev/toolkit/blob/main/docs/adr/0088-the-platform-builds-for-the-web-only.md) |
