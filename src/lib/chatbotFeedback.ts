/**
 * D1 queries for chatbot RLHF feedback (thumbs up / down + reason).
 */

import type { AuthDb } from './auth/db';
import { uuidv7 } from './auth/crypto';

export const ALLOWED_CHATBOT_FEEDBACK_REASONS = [
  'hallucinated',
  'too_vague',
  'out_of_syllabus',
  'confusing',
] as const;

export type ChatbotFeedbackReason = (typeof ALLOWED_CHATBOT_FEEDBACK_REASONS)[number];

export function isValidFeedbackReason(value: unknown): value is ChatbotFeedbackReason {
  return (
    typeof value === 'string' &&
    (ALLOWED_CHATBOT_FEEDBACK_REASONS as readonly string[]).includes(value)
  );
}

export async function recordChatbotFeedback(
  db: AuthDb,
  input: {
    requestId: string;
    userId: string;
    rating: 1 | -1;
    reason?: ChatbotFeedbackReason | null;
  },
): Promise<'ok' | 'not_found' | 'forbidden'> {
  const reqRow = await db
    .prepare('SELECT user_id FROM chatbot_requests WHERE request_id = ?')
    .bind(input.requestId)
    .first<{ user_id: string }>();

  if (!reqRow) return 'not_found';
  if (reqRow.user_id !== input.userId) return 'forbidden';

  const now = Date.now();
  const reason = input.rating === -1 && input.reason ? input.reason : null;

  await db
    .prepare(
      `INSERT INTO chatbot_feedback (id, request_id, user_id, rating, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(request_id, user_id)
       DO UPDATE SET rating = excluded.rating, reason = excluded.reason, created_at = excluded.created_at`,
    )
    .bind(uuidv7(), input.requestId, input.userId, input.rating, reason, now)
    .run();

  return 'ok';
}
