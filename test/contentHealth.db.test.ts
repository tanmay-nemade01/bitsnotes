import { describe, it, expect, beforeEach } from 'vitest';
import { makeDb } from './setup';
import type { AuthDb } from '../src/lib/auth/db';
import { getContentHealth } from '../src/lib/contentHealth';

let db: AuthDb;

beforeEach(async () => {
  db = makeDb();
  const now = Date.now();
  await db
    .prepare(`INSERT INTO users (id, email, created_at, updated_at, status) VALUES (?, ?, ?, ?, 'active')`)
    .bind('u1', 'u1@example.com', now, now)
    .run();

  await db
    .prepare(
      `INSERT INTO page_feedback (id, page_type, subject, lecture, visitor_hash, value, reason, created_at, updated_at)
       VALUES ('f1', 'lecture', 'DSA', 'L1', 'v1', -1, 'Needs better diagram', ?, ?),
              ('f2', 'lecture', 'DSA', 'L1', 'v2', 1, NULL, ?, ?)`,
    )
    .bind(now, now, now, now)
    .run();

  await db
    .prepare(
      `INSERT INTO chatbot_requests (request_id, user_id, conversation_id, status, usage_month, created_at)
       VALUES ('r1', 'u1', 'c1', 'success', '2026-12-09', ?)`,
    )
    .bind(now)
    .run();

  await db
    .prepare(
      `INSERT INTO chatbot_questions (request_id, conversation_id, user_id, question_text, turn_index, subject, lecture_folder, lecture_title, created_at)
       VALUES ('r1', 'c1', 'u1', 'Why O(n log n)?', 0, 'DSA', 'L1', 'Merge Sort', ?)`,
    )
    .bind(now)
    .run();

  await db
    .prepare(
      `INSERT INTO chatbot_feedback (id, request_id, user_id, rating, reason, created_at)
       VALUES ('cb1', 'r1', 'u1', -1, 'too_vague', ?)`,
    )
    .bind(now)
    .run();
});

describe('contentHealth analytics', () => {
  it('aggregates page feedback, chatbot doubts, and RLHF ratings', async () => {
    const report = await getContentHealth(db, 30);
    expect(report.feedbackSummary).toEqual({
      useful: 1,
      notYet: 1,
      total: 2,
      approvalPct: 50,
    });
    expect(report.lowestRatedPages[0]).toMatchObject({
      subject: 'DSA',
      lecture: 'L1',
      useful: 1,
      notYet: 1,
      approvalPct: 50,
    });
    expect(report.recentReasons).toHaveLength(1);
    expect(report.recentReasons[0].reason).toBe('Needs better diagram');
    expect(report.topDoubtLectures[0]).toMatchObject({
      subject: 'DSA',
      lectureFolder: 'L1',
      questionCount: 1,
    });
    expect(report.rlhf).toEqual({
      thumbsUp: 0,
      thumbsDown: 1,
      total: 1,
      satisfactionPct: 0,
      reasons: [{ reason: 'too_vague', count: 1 }],
    });
  });
});
