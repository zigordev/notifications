import type { Database } from '@zigordev/events';
import { and, isNotNull, lt, or, sql } from 'drizzle-orm';
import { emails, pushes } from '../../db/schema.ts';

export async function deleteBodiesBefore(db: Database, cutoff: Date): Promise<number> {
  const deleted = await db
    .update(emails)
    .set({ html: null, text: null, replyToEmail: null, replyToName: null })
    .where(
      and(
        lt(sql`coalesce(${emails.sentAt}, ${emails.failedAt})`, cutoff),
        or(
          isNotNull(emails.html),
          isNotNull(emails.text),
          isNotNull(emails.replyToEmail),
          isNotNull(emails.replyToName)
        )
      )
    )
    .returning({ id: emails.id });
  return deleted.length;
}

export async function deletePushBodiesBefore(db: Database, cutoff: Date): Promise<number> {
  const deleted = await db
    .update(pushes)
    .set({ token: null, title: null, body: null, data: null })
    .where(
      and(
        lt(sql`coalesce(${pushes.sentAt}, ${pushes.failedAt})`, cutoff),
        or(
          isNotNull(pushes.token),
          isNotNull(pushes.title),
          isNotNull(pushes.body),
          isNotNull(pushes.data)
        )
      )
    )
    .returning({ id: pushes.id });
  return deleted.length;
}
