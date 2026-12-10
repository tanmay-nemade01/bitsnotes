/**
 * GET  /api/revision/progress?subject=...
 * POST /api/revision/progress  { subject, cardKey, checked } OR { subject, items: [{ cardKey, checked }] }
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
import { getRevisionProgress, setRevisionProgressItems } from '../../../lib/revisionProgress';

export const prerender = false;

export const GET: APIRoute = async (context) => {
  const user = getUser(context);
  if (!user) return unauthorized();

  const url = new URL(context.request.url);
  const subject = sanitizeString(url.searchParams.get('subject'), 200);
  if (!subject) return badRequest('subject is required');

  const env = await getEnv(context);
  if (!env.DB) return serverError('Database unavailable');

  const checked = await getRevisionProgress(env.DB, user.id, subject);
  return json({ checked });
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
  if (!subject) return badRequest('subject is required');

  const items: Array<{ cardKey: string; checked: boolean }> = [];
  if (Array.isArray(body.items)) {
    for (const raw of body.items.slice(0, 500)) {
      if (!raw || typeof raw !== 'object') continue;
      const cardKey = sanitizeString((raw as any).cardKey, 240);
      if (!cardKey) continue;
      items.push({ cardKey, checked: Boolean((raw as any).checked) });
    }
  } else {
    const cardKey = sanitizeString(body.cardKey, 240);
    if (!cardKey) return badRequest('cardKey is required');
    items.push({ cardKey, checked: Boolean(body.checked) });
  }

  if (items.length === 0) return badRequest('No valid revision items supplied');

  await setRevisionProgressItems(env.DB, user.id, subject, items);
  return json({ ok: true, count: items.length });
};
