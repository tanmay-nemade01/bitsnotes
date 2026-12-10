/**
 * GET  /api/notes?subject=...&lecture=...
 * POST /api/notes  { subject, lecture, topicSlug?, body }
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
import { listUserNotes, upsertUserNote } from '../../../lib/userNotes';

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

  const notes = await listUserNotes(env.DB, user.id, subject, lecture);
  return json({ notes });
};

export const POST: APIRoute = async (context) => {
  const user = getUser(context);
  if (!user) return unauthorized();

  const env = await getEnv(context);
  if (!validateOrigin(context.request, env.APP_BASE_URL)) {
    return csrfForbidden();
  }
  if (!env.DB) return serverError('Database unavailable');

  let reqBody: Record<string, unknown>;
  try {
    reqBody = (await context.request.json()) as Record<string, unknown>;
  } catch {
    return badRequest('Invalid JSON body');
  }

  const subject = sanitizeString(reqBody.subject, 200);
  const lecture = sanitizeString(reqBody.lecture, 200);
  const topicSlug = typeof reqBody.topicSlug === 'string' ? sanitizeString(reqBody.topicSlug, 120) || '' : '';
  const body = typeof reqBody.body === 'string' ? reqBody.body : '';

  if (!subject || !lecture) return badRequest('subject and lecture are required');

  const result = await upsertUserNote(env.DB, {
    userId: user.id,
    subject,
    lecture,
    topicSlug,
    body,
  });

  return json({ ok: true, ...result });
};
