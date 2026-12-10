import { describe, it, expect, beforeEach } from 'vitest';
import { makeDb } from './setup';
import type { AuthDb } from '../src/lib/auth/db';
import { recordQuizAttempt, getQuizAttemptSummary } from '../src/lib/quizAttempts';

let db: AuthDb;

beforeEach(async () => {
  db = makeDb();
  const now = Date.now();
  await db
    .prepare(`INSERT INTO users (id, email, created_at, updated_at, status) VALUES (?, ?, ?, ?, 'active')`)
    .bind('u1', 'u1@example.com', now, now)
    .run();
});

describe('quizAttempts data layer', () => {
  it('returns empty summary when no attempts exist', async () => {
    const s = await getQuizAttemptSummary(db, 'u1', 'DSA', 'L1');
    expect(s.attemptsCount).toBe(0);
    expect(s.bestScore).toBe(0);
    expect(s.latestAttempt).toBeNull();
  });

  it('records attempts, tracks bestScore, and returns latest wrongIndices', async () => {
    const r1 = await recordQuizAttempt(db, {
      userId: 'u1',
      subject: 'DSA',
      lecture: 'L1',
      score: 4,
      total: 5,
      wrongIndices: [2, 99, 2],
    });
    expect(r1.bestScore).toBe(4);
    expect(r1.attemptsCount).toBe(1);

    const r2 = await recordQuizAttempt(db, {
      userId: 'u1',
      subject: 'DSA',
      lecture: 'L1',
      score: 3,
      total: 5,
      wrongIndices: [0, 4],
    });
    expect(r2.bestScore).toBe(4);
    expect(r2.attemptsCount).toBe(2);

    const s = await getQuizAttemptSummary(db, 'u1', 'DSA', 'L1');
    expect(s.bestScore).toBe(4);
    expect(s.total).toBe(5);
    expect(s.attemptsCount).toBe(2);
    expect(s.latestAttempt?.score).toBe(3);
    expect(s.latestAttempt?.wrongIndices).toEqual([0, 4]);
  });
});
