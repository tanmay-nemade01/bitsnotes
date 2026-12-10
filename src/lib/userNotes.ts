/**
 * D1 queries for private per-lecture student notes.
 */

import type { AuthDb } from './auth/db';
import { uuidv7 } from './auth/crypto';

export interface UserNote {
  topicSlug: string;
  body: string;
  updatedAt: number;
}

export const MAX_USER_NOTE_LENGTH = 4000;

export async function listUserNotes(
  db: AuthDb,
  userId: string,
  subject: string,
  lecture: string,
): Promise<UserNote[]> {
  const result = await db
    .prepare(
      `SELECT topic_slug AS topicSlug, body, updated_at AS updatedAt
       FROM user_notes
       WHERE user_id = ? AND subject = ? AND lecture = ?
       ORDER BY updated_at DESC`,
    )
    .bind(userId, subject, lecture)
    .all<UserNote>();

  return result.results ?? [];
}

export async function upsertUserNote(
  db: AuthDb,
  input: {
    userId: string;
    subject: string;
    lecture: string;
    topicSlug?: string;
    body: string;
  },
): Promise<{ saved: boolean; deleted: boolean; updatedAt: number }> {
  const topicSlug = (input.topicSlug ?? '').trim().slice(0, 120);
  const trimmed = input.body.trim().slice(0, MAX_USER_NOTE_LENGTH);
  const now = Date.now();

  if (!trimmed) {
    await db
      .prepare(
        `DELETE FROM user_notes
         WHERE user_id = ? AND subject = ? AND lecture = ? AND topic_slug = ?`,
      )
      .bind(input.userId, input.subject, input.lecture, topicSlug)
      .run();
    return { saved: false, deleted: true, updatedAt: now };
  }

  await db
    .prepare(
      `INSERT INTO user_notes (id, user_id, subject, lecture, topic_slug, body, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, subject, lecture, topic_slug)
       DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
    )
    .bind(uuidv7(), input.userId, input.subject, input.lecture, topicSlug, trimmed, now)
    .run();

  return { saved: true, deleted: false, updatedAt: now };
}
