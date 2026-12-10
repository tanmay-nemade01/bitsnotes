/**
 * POST /api/chatbot/feedback  { requestId, rating: 1 | -1, reason? }
 */

import type { APIRoute } from 'astro';
import {
  getEnv,
  json,
  unauthorized,
  badRequest,
  forbidden,
  notFound,
  getUser,
  sanitizeString,
  serverError,
} from '../../../lib/apiHelpers';
import { validateOrigin, csrfForbidden } from '../../../lib/auth/csrf';
import { isValidFeedbackReason, recordChatbotFeedback } from '../../../lib/chatbotFeedback';

export const prerender = false;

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

  const requestId = sanitizeString(body.requestId, 120);
  if (!requestId) return badRequest('requestId is required');

  const rating = body.rating;
  if (rating !== 1 && rating !== -1) {
    return badRequest('rating must be 1 or -1');
  }

  let reason: ReturnType<typeof isValidFeedbackReason> extends true ? never : any = null;
  if (body.reason !== undefined && body.reason !== null && body.reason !== '') {
    if (!isValidFeedbackReason(body.reason)) {
      return badRequest('Invalid feedback reason');
    }
    reason = body.reason;
  }

  const outcome = await recordChatbotFeedback(env.DB, {
    requestId,
    userId: user.id,
    rating,
    reason,
  });

  if (outcome === 'not_found') return notFound('Chatbot request not found');
  if (outcome === 'forbidden') return forbidden('Cannot rate another user request');
  return json({ ok: true });
};
