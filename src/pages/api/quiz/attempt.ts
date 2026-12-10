/**
 * GET  /api/quiz/attempt?subject=...&lecture=...
 * POST /api/quiz/attempt  { subject, lecture, score, total, wrongIndices }
 */

import type { APIRoute } from 'astro';
import {
  getEnv,
  json,
  unauthorized,
  badRequest,
  getUser,
  sanitizeString,
  serverError,
} from '../../../lib/apiHelpers';
import { validateOrigin, csrfForbidden } from '../../../lib/auth/csrf';
import { getQuizAttemptSummary, recordQuizAttempt } from '../../../lib/quizAttempts';

export const prerender = false;

export const GET: APIRoute = async (context) => {
  const user = getUser(context);
  if (!user) return unauthorized();

  const url = new URL(context.request.url);
  const subject = sanitizeString(url.searchParams.get('subject'), 200);
  const lecture = sanitizeString(url.searchParams.get('lecture'), 200);
  if (!subject || !lecture) return badRequest('subject and lecture are required');

  const env = await getEnv(context);
  if (!env.DB) return serverError('Database unavailable');

  const summary = await getQuizAttemptSummary(env.DB, user.id, subject, lecture);
  return json(summary);
};

export const POST: APIRoute = async (context) => {
  const user = getUser(context);
  if (!user) return unauthorized();

  const env = await getEnv(context);
  if (!validateOrigin(context.request, env.APP_BASE_URL)) {
    return csrfForbidden();
  }
  if (!env.DB) return serverError('Database unavailable');

  let body: Record<string, unknown>;
  try {
    body = (await context.request.json()) as Record<string, unknown>;
  } catch {
    return badRequest('Invalid JSON body');
  }

  const subject = sanitizeString(body.subject, 200);
  const lecture = sanitizeString(body.lecture, 200);
  const score = typeof body.score === 'number' ? body.score : Number(body.score);
  const total = typeof body.total === 'number' ? body.total : Number(body.total);

  if (!subject || !lecture) return badRequest('subject and lecture are required');
  if (!Number.isInteger(total) || total < 1 || total > 200) {
    return badRequest('total must be an integer between 1 and 200');
  }
  if (!Number.isInteger(score) || score < 0 || score > total) {
    return badRequest('score must be an integer between 0 and total');
  }

  const rawWrong = Array.isArray(body.wrongIndices) ? body.wrongIndices : [];
  const wrongIndices = rawWrong.filter(
    (n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < total,
  );

  const result = await recordQuizAttempt(env.DB, {
    userId: user.id,
    subject,
    lecture,
    score,
    total,
    wrongIndices,
  });

  return json({ ok: true, ...result });
};
