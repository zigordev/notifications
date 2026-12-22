# 0006. The reply-to is deleted with the bodies

- Status: accepted
- Date: 2026-12-22
- Supersedes: the line of [0004](0004-bodies-are-deleted-30-days-after-an-email-ends.md) that keeps every address

## Context

Record 0004 deletes an email's HTML and text 30 days after it ends, and keeps the addresses, the subject, the tags, the times, the request's id and every attempt. The template and the playground set no reply-to: their addresses are the product's own sender and its user.

Since 2026-12-22 the CV's API is a producer too ([#78](https://github.com/zigordev/notifications/pull/78)). Its contact form sends each message to the CV's owner, with the visitor's name and address as the reply-to, so that an answer is one click. For that email the reply-to is the visitor's personal data, and nothing reads it once the email has ended: the owner answers from their own inbox.

The CV's plan, with the owner's answers of 2026-12-14 and 2026-12-22 on its contact form, tells a visitor that the site keeps nothing of them after 30 days. The platform's data rules ask that deleted data leave every backup within 30 more.

## Decision

- Every day at 03:17 UTC, the job of record 0004 sets the HTML, the text, the reply-to address and the reply-to name to null on every email sent or failed more than `EMAIL_BODY_RETENTION_DAYS` before, 30 by default.
- The sender's and the addressee's addresses, the subject, the tags, the times, the request's id and every attempt stay.
- The rest of record 0004 stands: a queued email keeps everything, and the schedule and its log lines are unchanged.

## Consequences

- After 30 days the service can still say whether an email was sent, from whom, to whom and with which subject, but no longer what it said or where answers went.
- An email whose bodies went before this change loses its reply-to on the first run after the deploy. None has one today: the template and the playground set no reply-to, and the CV has sent nothing yet.
- A product that needs the reply-to for longer keeps it itself.
- The requests in Kafka hold the reply-to too, for as long as the topics keep their messages, which is less than 30 days.

## Alternatives considered

- **No reply-to: the visitor's address only in the body.** The address goes with the body and the service needs no change, but every answer starts by copying the address by hand, and a click on Reply answers `no-reply@zigordev.com`.
- **Deleting the reply-to as soon as the email ends.** A shorter time, but the email's personal fields would follow two rules. One period for all of them is easier to state in a notice and to check.
- **Blanking every address.** Record 0004 weighed it: nobody could say any more whether an email reached someone.
