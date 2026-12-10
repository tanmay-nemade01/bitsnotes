/**
 * D1 analytics for Backstage Content Health & Student Confusion (/backstage/insights).
 */

import type { AuthDb } from './auth/db';

export interface PageRatingRow {
  pageType: string;
  subject: string;
  lecture: string | null;
  useful: number;
  notYet: number;
  total: number;
  approvalPct: number;
}

export interface FeedbackReasonRow {
  pageType: string;
  subject: string;
  lecture: string | null;
  value: number;
  reason: string;
  updatedAt: number;
}

export interface DoubtLectureRow {
  subject: string;
  lectureFolder: string | null;
  lectureTitle: string | null;
  questionCount: number;
}

export interface RecentDoubtRow {
  subject: string | null;
  lectureFolder: string | null;
  lectureTitle: string | null;
  questionText: string;
  createdAt: number;
}

export interface ContentHealthReport {
  windowDays: number;
  feedbackSummary: {
    useful: number;
    notYet: number;
    total: number;
    approvalPct: number;
  };
  lowestRatedPages: PageRatingRow[];
  recentReasons: FeedbackReasonRow[];
  topDoubtLectures: DoubtLectureRow[];
  recentQuestions: RecentDoubtRow[];
  rlhf: {
    thumbsUp: number;
    thumbsDown: number;
    total: number;
    satisfactionPct: number;
    reasons: Array<{ reason: string; count: number }>;
  };
}

function toInt(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

export async function getContentHealth(db: AuthDb, requestedDays = 30): Promise<ContentHealthReport> {
  const days = Math.min(90, Math.max(1, Number.isFinite(requestedDays) ? Math.trunc(requestedDays) : 30));
  const startMs = Date.now() - days * 24 * 60 * 60 * 1000;

  const [fbSum, lowestRated, reasons, topDoubts, recentQs, rlhfSum, rlhfReasons] = await Promise.all([
    db
      .prepare(
        `SELECT SUM(CASE WHEN value = 1 THEN 1 ELSE 0 END) AS useful,
                SUM(CASE WHEN value = -1 THEN 1 ELSE 0 END) AS notYet
         FROM page_feedback`,
      )
      .first<{ useful: number | null; notYet: number | null }>(),

    db
      .prepare(
        `SELECT page_type AS pageType,
                subject,
                lecture,
                SUM(CASE WHEN value = 1 THEN 1 ELSE 0 END) AS useful,
                SUM(CASE WHEN value = -1 THEN 1 ELSE 0 END) AS notYet,
                COUNT(*) AS total
         FROM page_feedback
         GROUP BY page_type, subject, lecture
         HAVING total > 0
         ORDER BY notYet DESC, (CAST(useful AS REAL) / total) ASC
         LIMIT 15`,
      )
      .all<{ pageType: string; subject: string; lecture: string | null; useful: number; notYet: number; total: number }>(),

    db
      .prepare(
        `SELECT page_type AS pageType,
                subject,
                lecture,
                value,
                reason,
                updated_at AS updatedAt
         FROM page_feedback
         WHERE reason IS NOT NULL AND TRIM(reason) != ''
         ORDER BY updated_at DESC
         LIMIT 40`,
      )
      .all<FeedbackReasonRow>(),

    db
      .prepare(
        `SELECT COALESCE(subject, 'Unknown') AS subject,
                lecture_folder AS lectureFolder,
                MAX(lecture_title) AS lectureTitle,
                COUNT(*) AS questionCount
         FROM chatbot_questions
         WHERE created_at >= ?
         GROUP BY subject, lecture_folder
         ORDER BY questionCount DESC
         LIMIT 15`,
      )
      .bind(startMs)
      .all<DoubtLectureRow>(),

    db
      .prepare(
        `SELECT subject,
                lecture_folder AS lectureFolder,
                lecture_title AS lectureTitle,
                question_text AS questionText,
                created_at AS createdAt
         FROM chatbot_questions
         WHERE created_at >= ?
         ORDER BY created_at DESC
         LIMIT 30`,
      )
      .bind(startMs)
      .all<RecentDoubtRow>(),

    Promise.resolve().then(() =>
      db
        .prepare(
          `SELECT SUM(CASE WHEN rating = 1 THEN 1 ELSE 0 END) AS thumbsUp,
                  SUM(CASE WHEN rating = -1 THEN 1 ELSE 0 END) AS thumbsDown,
                  COUNT(*) AS total
           FROM chatbot_feedback
           WHERE created_at >= ?`,
        )
        .bind(startMs)
        .first<{ thumbsUp: number | null; thumbsDown: number | null; total: number | null }>(),
    ).catch(() => ({ thumbsUp: 0, thumbsDown: 0, total: 0 })),

    Promise.resolve().then(() =>
      db
        .prepare(
          `SELECT COALESCE(reason, 'unspecified') AS reason,
                  COUNT(*) AS count
           FROM chatbot_feedback
           WHERE created_at >= ? AND rating = -1
           GROUP BY reason
           ORDER BY count DESC`,
        )
        .bind(startMs)
        .all<{ reason: string; count: number }>(),
    ).catch(() => ({ results: [] as Array<{ reason: string; count: number }> })),
  ]);

  const useful = toInt(fbSum?.useful);
  const notYet = toInt(fbSum?.notYet);
  const fbTotal = useful + notYet;

  const thumbsUp = toInt(rlhfSum?.thumbsUp);
  const thumbsDown = toInt(rlhfSum?.thumbsDown);
  const rlhfTotal = toInt(rlhfSum?.total);

  return {
    windowDays: days,
    feedbackSummary: {
      useful,
      notYet,
      total: fbTotal,
      approvalPct: fbTotal > 0 ? Math.round((useful / fbTotal) * 100) : 0,
    },
    lowestRatedPages: (lowestRated.results ?? []).map((r) => {
      const u = toInt(r.useful);
      const ny = toInt(r.notYet);
      const tot = toInt(r.total);
      return {
        pageType: r.pageType,
        subject: r.subject,
        lecture: r.lecture,
        useful: u,
        notYet: ny,
        total: tot,
        approvalPct: tot > 0 ? Math.round((u / tot) * 100) : 0,
      };
    }),
    recentReasons: reasons.results ?? [],
    topDoubtLectures: (topDoubts.results ?? []).map((r) => ({
      ...r,
      questionCount: toInt(r.questionCount),
    })),
    recentQuestions: recentQs.results ?? [],
    rlhf: {
      thumbsUp,
      thumbsDown,
      total: rlhfTotal,
      satisfactionPct: rlhfTotal > 0 ? Math.round((thumbsUp / rlhfTotal) * 100) : 0,
      reasons: (rlhfReasons.results ?? []).map((r) => ({ reason: r.reason, count: toInt(r.count) })),
    },
  };
}
