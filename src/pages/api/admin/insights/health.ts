/**
 * GET /api/admin/insights/health?days=30
 */

import type { APIRoute } from 'astro';
import { getEnv, getUser, json, unauthorized, forbidden, serverError } from '../../../../lib/apiHelpers';
import { isAdmin } from '../../../../lib/comments';
import { getContentHealth } from '../../../../lib/contentHealth';

export const prerender = false;

export const GET: APIRoute = async (context) => {
  const env = await getEnv(context);
  const user = getUser(context);
  if (!user) return unauthorized();
  if (!env.DB || !(await isAdmin(env.DB, user.id))) return forbidden();

  const rawDays = Number(context.url.searchParams.get('days') || '30');
  try {
    const report = await getContentHealth(env.DB, rawDays);
    return json(report);
  } catch (err) {
    console.error('[admin/insights/health] GET failed:', err);
    return serverError('Could not load content health insights.');
  }
};
