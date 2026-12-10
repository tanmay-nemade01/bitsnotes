/**
 * GET /api/auth/export-data
 * Self-serve JSON export of the signed-in user's account data.
 */

import type { APIRoute } from 'astro';
import { getEnv, getUser, unauthorized, serverError } from '../../../lib/apiHelpers';
import { findUserById } from '../../../lib/auth/db';
import { listCollections, listBookmarks } from '../../../lib/bookmarks';

export const prerender = false;

async function safeAll<T>(fn: () => Promise<{ results?: T[] }>): Promise<T[]> {
  try {
    const res = await fn();
    return res.results ?? [];
  } catch {
    return [];
  }
}

export const GET: APIRoute = async (context) => {
  const user = getUser(context);
  if (!user) return unauthorized();

  const env = await getEnv(context);
  if (!env.DB) return serverError('Database unavailable');

  const dbUser = await findUserById(env.DB, user.id);
  const [collections, bookmarks, readingProgress, topicProgress, quizAttempts, revisionProgress, notes] =
    await Promise.all([
      listCollections(env.DB, user.id).catch(() => []),
      listBookmarks(env.DB, user.id).catch(() => []),
      safeAll(() =>
        env.DB.prepare('SELECT subject, lecture, read_pct, last_read_at FROM reading_progress WHERE user_id = ?')
          .bind(user.id)
          .all(),
      ),
      safeAll(() =>
        env.DB.prepare(
          'SELECT subject, lecture, topic_id, read_pct, last_read_at FROM topic_progress WHERE user_id = ?',
        )
          .bind(user.id)
          .all(),
      ),
      safeAll(() =>
        env.DB.prepare(
          'SELECT subject, lecture, score, total, wrong_indices, created_at FROM quiz_attempts WHERE user_id = ? ORDER BY created_at DESC',
        )
          .bind(user.id)
          .all(),
      ),
      safeAll(() =>
        env.DB.prepare('SELECT subject, card_key, checked, updated_at FROM revision_progress WHERE user_id = ?')
          .bind(user.id)
          .all(),
      ),
      safeAll(() =>
        env.DB.prepare('SELECT subject, lecture, topic_slug, body, updated_at FROM user_notes WHERE user_id = ?')
          .bind(user.id)
          .all(),
      ),
    ]);

  const payload = {
    exportedAt: new Date().toISOString(),
    user: {
      id: user.id,
      email: user.email,
      displayName: dbUser?.display_name ?? user.displayName ?? null,
      tags: dbUser?.tags ?? user.tags ?? 'normal',
      createdAt: dbUser?.created_at ?? null,
    },
    collections,
    bookmarks,
    readingProgress,
    topicProgress,
    quizAttempts,
    revisionProgress,
    notes,
  };

  return new Response(JSON.stringify(payload, null, 2), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="bitsnotes-data-export.json"',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
};
