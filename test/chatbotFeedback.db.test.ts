import { describe, it, expect, beforeEach } from 'vitest';
import { makeDb } from './setup';
import type { AuthDb } from '../src/lib/auth/db';
import { recordChatbotFeedback } from '../src/lib/chatbotFeedback';

let db: AuthDb;

beforeEach(async () => {
  db = makeDb();
  const now = Date.now();
  await db
    .prepare(`INSERT INTO users (id, email, created_at, updated_at, status) VALUES (?, ?, ?, ?, 'active')`)
    .bind('u1', 'u1@example.com', now, now)
    .run();
  await db
    .prepare(`INSERT INTO users (id, email, created_at, updated_at, status) VALUES (?, ?, ?, ?, 'active')`)
    .bind('u2', 'u2@example.com', now, now)
    .run();
  await db
    .prepare(
      `INSERT INTO chatbot_requests (request_id, user_id, conversation_id, status, usage_month, created_at)
       VALUES (?, ?, ?, 'success', '2026-12-09', ?)`,
    )
    .bind('req-1', 'u1', 'conv-1', now)
    .run();
});

describe('chatbotFeedback data layer', () => {
  it('records and updates feedback for request owner, and blocks non-owners/missing requests', async () => {
    const missing = await recordChatbotFeedback(db, {
      requestId: 'missing-req',
      userId: 'u1',
      rating: 1,
    });
    expect(missing).toBe('not_found');

    const otherUser = await recordChatbotFeedback(db, {
      requestId: 'req-1',
      userId: 'u2',
      rating: 1,
    });
    expect(otherUser).toBe('forbidden');

    const ok1 = await recordChatbotFeedback(db, {
      requestId: 'req-1',
      userId: 'u1',
      rating: -1,
      reason: 'too_vague',
    });
    expect(ok1).toBe('ok');

    const ok2 = await recordChatbotFeedback(db, {
      requestId: 'req-1',
      userId: 'u1',
      rating: 1,
    });
    expect(ok2).toBe('ok');

    const row = await db
      .prepare('SELECT rating, reason FROM chatbot_feedback WHERE request_id = ? AND user_id = ?')
      .bind('req-1', 'u1')
      .first<{ rating: number; reason: string | null }>();
    expect(row?.rating).toBe(1);
    expect(row?.reason).toBeNull();
  });
});
