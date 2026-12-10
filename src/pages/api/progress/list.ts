/**
 * GET /api/progress/list?subject=...
 */

import type { APIRoute } from 'astro';
import { getEnv, json, unauthorized, badRequest, getUser, sanitizeString } from '../../../lib/apiHelpers';
import { listProgress, getProgressSummary, listTopicProgress, getLastReadLecture, type LastReadSummary } from '../../../lib/progress';
import { listCatalog } from '../../../utils/notesLoader';
import { slugify } from '../../../utils/lectureDisplay';

export const prerender = false;

export const GET: APIRoute = async (context) => {
  const user = getUser(context);
  if (!user) return unauthorized();

  const url = new URL(context.request.url);
  const subject = url.searchParams.get('subject');
  const lecture = url.searchParams.get('lecture');

  const env = await getEnv(context);

  if (subject) {
    const normalized = sanitizeString(subject, 200);
    if (!normalized) return badRequest('Invalid subject');
    const progress = await listProgress(env.DB, user.id, normalized);
    
    let topicProgress: any[] = [];
    if (lecture) {
      const normalizedLec = sanitizeString(lecture, 200);
      if (normalizedLec) {
        topicProgress = await listTopicProgress(env.DB, user.id, normalized, normalizedLec);
      }
    }
    return json({ lectures: progress, topicProgress });
  }

  // No subject = return summary across all subjects using real catalog counts + lastRead
  const [catalog, lastRow] = await Promise.all([
    listCatalog().catch(() => []),
    getLastReadLecture(env.DB, user.id),
  ]);

  const catalogTotals: Record<string, number> = {};
  for (const s of catalog) {
    catalogTotals[s.subject] = s.lectures.length;
  }

  const summary = await getProgressSummary(env.DB, user.id, catalogTotals);

  let lastRead: LastReadSummary | null = null;
  if (lastRow) {
    const subjEntry = catalog.find((s) => s.subject.toLowerCase() === lastRow.subject.toLowerCase());
    const lectures = subjEntry?.lectures ?? [];
    const idx = lectures.findIndex((l) => l.folderName === lastRow.lecture);
    const lecEntry = idx >= 0 ? lectures[idx] : undefined;
    const nextEntry = idx >= 0 && idx + 1 < lectures.length ? lectures[idx + 1] : undefined;
    const subjSlug = slugify(subjEntry?.subject || lastRow.subject);
    const lecSlug = lecEntry?.slug || slugify(lastRow.lecture);
    lastRead = {
      subject: subjEntry?.subject || lastRow.subject,
      subjectSlug: subjSlug,
      lecture: lastRow.lecture,
      lectureSlug: lecSlug,
      displayTitle: lecEntry?.displayTitle || lecEntry?.name || lastRow.lecture.replace(/_/g, ' '),
      readPct: lastRow.read_pct,
      lastReadAt: lastRow.last_read_at,
      nextLecture: nextEntry
        ? {
            title: nextEntry.displayTitle || nextEntry.name || nextEntry.folderName,
            url: `/view/${encodeURIComponent(subjSlug)}/${encodeURIComponent(nextEntry.slug || slugify(nextEntry.folderName))}`,
          }
        : null,
    };
  }

  return json({ summary, lastRead });
};
