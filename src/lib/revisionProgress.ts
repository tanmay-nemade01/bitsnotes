/**
 * D1 queries for cross-device revision sheet progress tracking.
 */

import type { AuthDb } from './auth/db';

export async function getRevisionProgress(
  db: AuthDb,
  userId: string,
  subject: string,
): Promise<Record<string, boolean>> {
  const result = await db
    .prepare(
      `SELECT card_key, checked
       FROM revision_progress
       WHERE user_id = ? AND subject = ?`,
    )
    .bind(userId, subject)
    .all<{ card_key: string; checked: number }>();

  const checked: Record<string, boolean> = {};
  for (const row of result.results ?? []) {
    if (row.checked === 1) {
      checked[row.card_key] = true;
    }
  }
  return checked;
}

export async function setRevisionProgressItems(
  db: AuthDb,
  userId: string,
  subject: string,
  items: Array<{ cardKey: string; checked: boolean }>,
): Promise<void> {
  if (items.length === 0) return;
  const now = Date.now();
  const stmt = db.prepare(
    `INSERT INTO revision_progress (user_id, subject, card_key, checked, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, subject, card_key)
     DO UPDATE SET checked = excluded.checked, updated_at = excluded.updated_at`,
  );

  for (const item of items) {
    await stmt.bind(userId, subject, item.cardKey, item.checked ? 1 : 0, now).run();
  }
}
