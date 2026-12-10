/**
 * D1 queries for lecture quiz attempts and score summaries.
 */

import type { AuthDb } from './auth/db';
import { uuidv7 } from './auth/crypto';

export interface QuizAttemptSummary {
  bestScore: number;
  total: number;
  attemptsCount: number;
  latestAttempt: {
    score: number;
    total: number;
    wrongIndices: number[];
    createdAt: number;
  } | null;
}

export function normalizeWrongIndices(raw: unknown, total: number): number[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (typeof item === 'number' && Number.isInteger(item) && item >= 0 && item < total) {
      seen.add(item);
    }
  }
  return Array.from(seen).sort((a, b) => a - b);
}

function parseWrongIndices(raw: string | null): number[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0);
  } catch {
    return [];
  }
}

export async function recordQuizAttempt(
  db: AuthDb,
  input: {
    userId: string;
    subject: string;
    lecture: string;
    score: number;
    total: number;
    wrongIndices: number[];
  },
): Promise<{ bestScore: number; attemptsCount: number }> {
  const id = uuidv7();
  const now = Date.now();
  const wrongJson = JSON.stringify(normalizeWrongIndices(input.wrongIndices, input.total));

  await db
    .prepare(
      `INSERT INTO quiz_attempts (id, user_id, subject, lecture, score, total, wrong_indices, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, input.userId, input.subject, input.lecture, input.score, input.total, wrongJson, now)
    .run();

  const stats = await db
    .prepare(
      `SELECT MAX(score) AS bestScore, COUNT(*) AS attemptsCount
       FROM quiz_attempts
       WHERE user_id = ? AND subject = ? AND lecture = ?`,
    )
    .bind(input.userId, input.subject, input.lecture)
    .first<{ bestScore: number | null; attemptsCount: number | null }>();

  return {
    bestScore: stats?.bestScore ?? input.score,
    attemptsCount: stats?.attemptsCount ?? 1,
  };
}

export async function getQuizAttemptSummary(
  db: AuthDb,
  userId: string,
  subject: string,
  lecture: string,
): Promise<QuizAttemptSummary> {
  const stats = await db
    .prepare(
      `SELECT MAX(score) AS bestScore, MAX(total) AS maxTotal, COUNT(*) AS attemptsCount
       FROM quiz_attempts
       WHERE user_id = ? AND subject = ? AND lecture = ?`,
    )
    .bind(userId, subject, lecture)
    .first<{ bestScore: number | null; maxTotal: number | null; attemptsCount: number | null }>();

  const latest = await db
    .prepare(
      `SELECT score, total, wrong_indices, created_at
       FROM quiz_attempts
       WHERE user_id = ? AND subject = ? AND lecture = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
    )
    .bind(userId, subject, lecture)
    .first<{ score: number; total: number; wrong_indices: string; created_at: number }>();

  return {
    bestScore: stats?.bestScore ?? 0,
    total: latest?.total ?? stats?.maxTotal ?? 0,
    attemptsCount: stats?.attemptsCount ?? 0,
    latestAttempt: latest
      ? {
          score: latest.score,
          total: latest.total,
          wrongIndices: parseWrongIndices(latest.wrong_indices),
          createdAt: latest.created_at,
        }
      : null,
  };
}
