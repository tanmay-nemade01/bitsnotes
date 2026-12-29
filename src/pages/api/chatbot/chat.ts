/**
 * POST /api/chatbot/chat
 * Server-side proxy for BitsNotes AI chatbot mode.
 * - Requires authenticated user (session cookie)
 * - Enforces a daily message limit per user via D1 chatbot_usage table (admins exempt).
 *   The limit is intentionally internal (fair-use policy) and must not be exposed to users.
 * - Reserves the quota slot atomically BEFORE calling the model, and refunds it
 *   on failure, so concurrent requests cannot bypass the limit.
 * - Tracks every request in chatbot_requests (pending → success/error) and stores
 *   the user's question in chatbot_questions. Chatbot responses are never stored.
 * - Augments the system prompt with up to 2 related-lecture snippets from
 *   the same subject (lean keyword retrieval, edge-cached, non-fatal) plus
 *   up to 1 per-subject textbook excerpt (opt-out via includeTextbook=false)
 * - Proxies to OpenRouter API with server-side API key
 * - Returns friendly error message on any upstream failure
 */

import type { APIRoute } from 'astro';
import { getEnv } from '../../../lib/getEnv';
import { getHiddenSubjectNames, isSubjectHidden, SubjectVisibilityUnavailableError } from '../../../lib/subjectVisibility';
import { getSubjectByNameOrSlug } from '../../../utils/notesLoader';
import {
  getHiddenLectureKeys,
  makeLectureKey,
  LectureVisibilityUnavailableError,
} from '../../../lib/lectureVisibility';
import { validateOrigin, csrfForbidden } from '../../../lib/auth/csrf';
import {
  buildBaseSystemPrompt,
  buildCompanionBlock,
  buildCurrentLectureBlock,
  buildRelatedBlock,
  buildRetrievalQuery,
  buildZeroSignalBlock,
  getCompanionSnippets,
  getCurrentLectureContext,
  getLastUserQuery,
  getRelatedSnippets,
  isZeroSignalQuery,
  normalizeAssistantReply,
  parseSubjectFromSystemPrompt,
  shouldRetrieveCompanion,
  shouldRetrieveRelated,
  type CurrentLectureContext,
} from '../../../lib/chatbotRetrieval';
import {
  currentUsageDay,
  getUserChatbotLimit,
  refundChatbotUsage,
  reserveChatbotUsage,
} from '../../../lib/chatbotUsage';
import { getChatbotModel } from '../../../lib/chatbotSettings';
import {
  cleanupStalePendingRequests,
  deriveLectureTitle,
  insertQuestion,
  insertRequestStart,
  logBlockedRequest,
  markRequestError,
  markRequestReserved,
  markRequestSuccess,
  normalizeTurnIndex,
  parseLectureNumber,
  sanitizeConversationId,
  sanitizeRequestId,
} from '../../../lib/chatbotTracking';

export const prerender = false;

const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MAX_STORED_QUESTION_LENGTH = 4000;

function jsonResponse(body: object, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function safeString(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim().slice(0, maxLength);
}

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

/**
 * Strip the longest exact suffix of `base` that reappears at the start of
 * `continuation`. Models occasionally repeat the tail of their previous
 * output when asked to continue; this keeps the stitched answer seamless.
 */
function stripLeadingOverlap(base: string, continuation: string): string {
  const maxCheck = Math.min(120, base.length, continuation.length);
  for (let len = maxCheck; len >= 8; len--) {
    if (base.slice(base.length - len) === continuation.slice(0, len)) {
      return continuation.slice(len);
    }
  }
  return continuation;
}

export const POST: APIRoute = async ({ locals, request }) => {
  const user = (locals as any).user;
  const isAdmin = Boolean((locals as any).isAdmin);
  if (!user) {
    return jsonResponse({ error: 'Authentication required. Please sign in to use BitsNotes AI.' }, 401);
  }

  const env = await getEnv();
  const db = env.DB;
  const usageDay = currentUsageDay();
  const startedAt = Date.now();

  // ─── Parse request body (needed for request/conversation IDs) ────────
  let body: {
    messages?: Array<{ role?: string; content?: unknown }>;
    subject?: string;
    lectureFolder?: string;
    query?: string;
    includeTextbook?: boolean;
    stream?: boolean;
    request_id?: string;
    conversation_id?: string;
    turn_index?: number;
    page_url?: string;
  };
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid request body.' }, 400);
  }

  const requestId = sanitizeRequestId(body.request_id);
  const conversationId = sanitizeConversationId(body.conversation_id, requestId);

  // ─── Access checks ───────────────────────────────────────────────────
  if (!isAdmin && user.accessExpiresAt && Date.now() > user.accessExpiresAt) {
    if (db) {
      await logBlockedRequest(db, {
        requestId,
        userId: user.id,
        conversationId,
        errorCode: 'access_expired',
        httpStatus: 403,
        usageDay,
      });
    }
    return jsonResponse({ error: 'Your access has expired. Please contact an administrator or support to renew access.' }, 403);
  }

  if (!validateOrigin(request, env.APP_BASE_URL)) {
    return csrfForbidden();
  }

  if (!db) {
    return jsonResponse({ error: 'Chatbot is under heavy use, please try again later.' }, 503);
  }

  const openrouterKey = env.OPENROUTER_API_KEY;
  if (!openrouterKey) {
    await logBlockedRequest(db, {
      requestId,
      userId: user.id,
      conversationId,
      errorCode: 'config_missing',
      httpStatus: 503,
      usageDay,
    });
    return jsonResponse({ error: 'Chatbot is under heavy use, please try again later.' }, 503);
  }

  // ─── Burst rate limiting (10 req/min) ────────────────────────────────
  const rateLimiter = env.CHATBOT_RATE_LIMITER;
  if (rateLimiter) {
    try {
      const rl = await rateLimiter.limit({ key: user.id });
      if (!rl.success) {
        await logBlockedRequest(db, {
          requestId,
          userId: user.id,
          conversationId,
          errorCode: 'rate_limited',
          httpStatus: 429,
          usageDay,
        });
        return jsonResponse({ error: 'Chatbot is under heavy use, please try again later.' }, 429);
      }
    } catch {
      // Rate limiter unavailable — proceed without burst protection
    }
  }

  if (!body.messages || !Array.isArray(body.messages) || body.messages.length === 0) {
    await logBlockedRequest(db, {
      requestId,
      userId: user.id,
      conversationId,
      errorCode: 'invalid_request',
      httpStatus: 400,
      usageDay,
    });
    return jsonResponse({ error: 'Messages array is required.' }, 400);
  }

  // ─── Progressive retrieval: current lecture + intent-gated auxiliary sources ────
  let subject = safeString(body.subject, 120);
  let excludeFolder = safeString(body.lectureFolder, 160);
  const rawQuery = safeString(
    body.query || getLastUserQuery(body.messages),
    MAX_STORED_QUESTION_LENGTH
  );
  const query = rawQuery.slice(0, 1000);
  const retrievalQuery = buildRetrievalQuery(query, body.messages);
  const includeTextbook = body.includeTextbook !== false;

  if (!rawQuery) {
    await logBlockedRequest(db, {
      requestId,
      userId: user.id,
      conversationId,
      errorCode: 'invalid_request',
      httpStatus: 400,
      usageDay,
    });
    return jsonResponse({ error: 'A question is required.' }, 400);
  }

  const systemMsgForParse = body.messages.find((m) => m?.role === 'system');
  if ((!subject || !excludeFolder) && systemMsgForParse && typeof systemMsgForParse.content === 'string') {
    const parsed = parseSubjectFromSystemPrompt(systemMsgForParse.content);
    if (!subject) subject = parsed.subject;
    if (!excludeFolder) excludeFolder = parsed.lectureFolder;
  }

  // ─── Phase A: parallel subject canonicalization + visibility gates + model ──
  // Running these together eliminates serial R2/D1 round-trips before the
  // request even enters retrieval and quota bookkeeping.
  let hiddenLectures = new Set<string>();
  let modelConfig: Awaited<ReturnType<typeof getChatbotModel>>;
  try {
    const needsCanonicalize = Boolean(subject && subject !== 'Subject');
    const [matchedSubject, lectureKeys, hiddenSubjects, resolvedModel] = await Promise.all([
      needsCanonicalize ? getSubjectByNameOrSlug(subject).catch(() => null) : Promise.resolve(null),
      !isAdmin ? getHiddenLectureKeys(db) : Promise.resolve(new Set<string>()),
      !isAdmin && needsCanonicalize ? getHiddenSubjectNames(db) : Promise.resolve(new Set<string>()),
      getChatbotModel(db),
    ]);
    modelConfig = resolvedModel;

    if (needsCanonicalize) {
      if (matchedSubject) {
        subject = matchedSubject.name;
      } else {
        subject = '';
        excludeFolder = '';
      }
    }

    if (!isAdmin) {
      hiddenLectures = lectureKeys;

      if (subject && subject !== 'Subject' && isSubjectHidden(subject, hiddenSubjects)) {
        await logBlockedRequest(db, {
          requestId,
          userId: user.id,
          conversationId,
          errorCode: 'blocked_subject',
          httpStatus: 404,
          usageDay,
        });
        return jsonResponse({ error: 'Subject not found.' }, 404);
      }
      if (excludeFolder && hiddenLectures.has(makeLectureKey(subject, excludeFolder))) {
        await logBlockedRequest(db, {
          requestId,
          userId: user.id,
          conversationId,
          errorCode: 'blocked_lecture',
          httpStatus: 404,
          usageDay,
        });
        return jsonResponse({ error: 'Lecture not found.' }, 404);
      }
    }
  } catch (err) {
    if (err instanceof LectureVisibilityUnavailableError) {
      return jsonResponse({ error: 'Lecture visibility unavailable' }, 503);
    }
    if (err instanceof SubjectVisibilityUnavailableError) {
      return jsonResponse({ error: 'Subject visibility unavailable' }, 503);
    }
    throw err;
  }

  // ─── Phase B: parallel tracks — D1 bookkeeping ∥ context retrieval ──
  // Retrieval only reads edge-cached notes and uses the hidden sets resolved
  // above, so both tracks overlap. Quota ordering, refund semantics, and
  // every error path inside the bookkeeping track are unchanged.
  const bookkeepingPromise = (async (): Promise<{ blocked: Response | null; reserved: boolean; questionSaved?: Promise<unknown> }> => {
    // Create the request row AND read the user's daily limit in parallel.
    const [insertResult, limit] = await Promise.all([
      insertRequestStart(db, {
        requestId,
        userId: user.id,
        conversationId,
        usageDay,
        createdAt: startedAt,
        reserved: false,
      }),
      isAdmin ? Promise.resolve(0) : getUserChatbotLimit(db, user.id),
    ]);

    if (insertResult === 'duplicate') {
      return {
        blocked: jsonResponse({ error: 'This request was already submitted. Please try again.' }, 409),
        reserved: false,
      };
    }
    if (insertResult === 'error') {
      return {
        blocked: jsonResponse({ error: 'Chatbot is under heavy use, please try again later.' }, 503),
        reserved: false,
      };
    }

    // ─── Atomic daily quota reservation (admins bypass) ────────────────
    let reserved = false;
    if (!isAdmin) {
      try {
        // Fast path: 1 atomic upsert. Only scan/reap stale pending slots when
        // the user appears to have hit their limit so normal requests stay fast.
        reserved = await reserveChatbotUsage(db, user.id, limit, usageDay);
        if (!reserved) {
          await cleanupStalePendingRequests(db, user.id);
          reserved = await reserveChatbotUsage(db, user.id, limit, usageDay);
        }
      } catch (err) {
        console.error('[chatbot/chat] Quota reservation failed:', err);
        await markRequestError(db, requestId, {
          errorCode: 'internal',
          httpStatus: 503,
          latencyMs: Date.now() - startedAt,
        });
        return {
          blocked: jsonResponse({ error: 'Chatbot is under heavy use, please try again later.' }, 503),
          reserved: false,
        };
      }

      if (!reserved) {
        await markRequestError(db, requestId, {
          errorCode: 'quota_exceeded',
          httpStatus: 429,
          latencyMs: Date.now() - startedAt,
        });

        // Intentionally omit usage numbers: the fair-use threshold is internal.
        return {
          blocked: jsonResponse(
            {
              error: "You've reached today's fair-use limit. Please try again tomorrow.",
              limitReached: true,
            },
            429
          ),
          reserved: false,
        };
      }

      const marked = await markRequestReserved(db, requestId);
      if (!marked) {
        // We could not persist the reservation; refund and fail closed rather than
        // leaving an untracked quota slot.
        try {
          await refundChatbotUsage(db, user.id, usageDay);
        } catch (err) {
          console.error('[chatbot/chat] Failed to refund unreserved request:', err);
        }
        await markRequestError(db, requestId, {
          errorCode: 'internal',
          httpStatus: 503,
          latencyMs: Date.now() - startedAt,
        });
        return {
          blocked: jsonResponse({ error: 'Chatbot is under heavy use, please try again later.' }, 503),
          reserved: false,
        };
      }
    }

    // ─── Store the question (content only, never the response) ────────
    const userTurns = (body.messages || []).filter(
      (m) => m && m.role === 'user' && typeof m.content === 'string'
    ).length;
    const turnIndex = normalizeTurnIndex(body.turn_index, Math.max(0, userTurns - 1));

    // Off the critical path: the audit write overlaps the model call and is
    // awaited before the request is marked successful.
    const questionSaved = insertQuestion(db, {
      requestId,
      conversationId,
      userId: user.id,
      questionText: rawQuery,
      turnIndex,
      subject: subject && subject !== 'Subject' ? subject : null,
      lectureFolder: excludeFolder || null,
      lectureTitle: deriveLectureTitle(excludeFolder),
      lectureNumber: parseLectureNumber(excludeFolder),
      includeTextbook,
      pageUrl: safeString(body.page_url, 500) || null,
      createdAt: startedAt,
    }).catch((err) => {
      console.error('[chatbot/chat] insertQuestion failed:', err);
    });

    return { blocked: null, reserved, questionSaved };
  })();

  // Context retrieval track — pure reads (edge-cached lectures, R2
  // companion ranges); every failure is non-fatal and degrades to less
  // context rather than a failed request.
  const retrievalPromise = (async () => {
    // 1. Fetch current lecture section chunks (non-fatal)
    let lectureContext: CurrentLectureContext = {
      text: '',
      confidence: 0,
      hasHighConfidenceMatch: false,
      matchedSections: [],
      sectionTitles: [],
      toString() {
        return this.text;
      },
    };
    try {
      if (subject && excludeFolder) {
        lectureContext = await getCurrentLectureContext({
          subject,
          lectureFolder: excludeFolder,
          query: retrievalQuery,
        });
      }
    } catch (err) {
      console.error('[chatbot/chat] Current lecture retrieval failed (non-fatal):', err);
    }

    // 2. Intent-gated auxiliary retrieval
    const needRelated = shouldRetrieveRelated({
      query: retrievalQuery,
      hasHighConfidenceMatch: lectureContext.hasHighConfidenceMatch,
    });

    const needCompanion = shouldRetrieveCompanion({
      query: retrievalQuery,
      includeTextbook,
      hasHighConfidenceMatch: lectureContext.hasHighConfidenceMatch,
      isLectureContextSparse: !lectureContext.text || lectureContext.text.length < 400,
    });

    let relatedBlock = '';
    let companionBlock = '';
    let relatedSources: Array<{ kind: string; title: string; folderName: string; slug: string }> = [];
    // Raw retrieval counts (pre visibility-filter) feed the zero-signal gate.
    let lectureSnippetCount = 0;
    let companionSnippetCount = 0;
    try {
      const [lectureSnippets, companionSnippets] = await Promise.all([
        needRelated && subject && excludeFolder
          ? getRelatedSnippets({ subject, excludeFolder, query: retrievalQuery })
          : Promise.resolve([]),
        needCompanion && subject
          ? getCompanionSnippets({ subject, query: retrievalQuery })
          : Promise.resolve([]),
      ]);
      lectureSnippetCount = lectureSnippets.length;
      companionSnippetCount = companionSnippets.length;
      if (lectureSnippets.length > 0) {
        // Never let auxiliary retrieval surface content from hidden lectures.
        const visibleSnippets = lectureSnippets.filter(
          (s) => !hiddenLectures.has(makeLectureKey(s.subject, s.folderName)),
        );
        if (visibleSnippets.length > 0) {
          relatedBlock = buildRelatedBlock(visibleSnippets);
          relatedSources = visibleSnippets.map((s) => ({
            kind: 'lecture',
            title: s.title,
            folderName: s.folderName,
            slug: s.slug,
          }));
        }
      }
      if (companionSnippets.length > 0) {
        companionBlock = buildCompanionBlock(companionSnippets);
        for (const s of companionSnippets) {
          relatedSources.push({
            kind: 'textbook',
            title: s.title,
            folderName: s.chapterId,
            slug: s.chapterId,
          });
        }
      }
    } catch (err) {
      console.error('[chatbot/chat] Auxiliary retrieval failed (non-fatal):', err);
    }

    return {
      lectureContext,
      relatedBlock,
      companionBlock,
      relatedSources,
      lectureSnippetCount,
      companionSnippetCount,
      needRelated,
      needCompanion,
    };
  })();

  const [retrieval, bookkeeping] = await Promise.all([
    retrievalPromise,
    bookkeepingPromise,
  ]);
  if (bookkeeping.blocked) return bookkeeping.blocked;
  const reserved = bookkeeping.reserved;
  const questionSaved = bookkeeping.questionSaved;

  const {
    lectureContext,
    relatedBlock,
    companionBlock,
    relatedSources,
    lectureSnippetCount,
    companionSnippetCount,
    needRelated,
    needCompanion,
  } = retrieval;

  // 3. Assemble lean tiered context block server-side
  // Zero-signal cheap path: nothing in the subject matches the query, so
  // serve it from a minimal context (~1.5K tokens) instead of the full
  // lecture budget — off-topic spam cannot farm tokens. The model is
  // still called, so a genuinely unusual phrasing degrades gracefully.
  const relatedWasRetrieved = needRelated && Boolean(subject && excludeFolder);
  const companionWasRetrieved = needCompanion && Boolean(subject);
  const zeroSignal = isZeroSignalQuery({
    query: retrievalQuery,
    hasHighConfidenceMatch: lectureContext.hasHighConfidenceMatch,
    relatedRetrieved: relatedWasRetrieved,
    relatedCount: lectureSnippetCount,
    companionRetrieved: companionWasRetrieved,
    companionCount: companionSnippetCount,
  });

  const baseSystemPrompt = buildBaseSystemPrompt(subject);
  const currentLectureBlock = zeroSignal
    ? buildZeroSignalBlock(subject, excludeFolder, lectureContext.sectionTitles)
    : buildCurrentLectureBlock(subject, excludeFolder, lectureContext.text);

  const fullSystemPrompt = [
    baseSystemPrompt,
    currentLectureBlock,
    relatedBlock,
    companionBlock,
  ]
    .filter(Boolean)
    .join('\n\n');

  // 4. Construct rolling upstream conversation turns (max 8 turns)
  const conversationTurns = body.messages
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-8)
    .map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: (m.content as string).slice(0, 6000),
    }));

  const upstreamMessages = [
    { role: 'system', content: fullSystemPrompt },
    ...conversationTurns,
  ];

  // ─── Proxy to OpenRouter ─────────────────────────────────────────────
  // Completion ceiling: generous enough that reasoning models + rich
  // explanations finish naturally without hitting a token wall mid-sentence.
  // No user should ever see an answer cut mid-sentence: if a length wall
  // is hit (ours or the model's own output limit), the answer is continued
  // seamlessly before being served (in both buffered and SSE modes).
  const MAX_COMPLETION_TOKENS = 12000;
  const MAX_CONTINUATIONS = 2;

  const wantStream = body.stream === true;
  const openrouterHeaders = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${openrouterKey}`,
    'HTTP-Referer': 'https://bitsnotes.com',
    'X-Title': 'BitsNotes AI Study Assistant',
  };
  const openrouterBody = (msgs: Array<{ role: string; content: string }>, streamFlag = false) =>
    JSON.stringify({
      models: modelConfig.models,
      messages: msgs,
      // 0.5 balances technical precision with natural, engaging explanations.
      temperature: 0.5,
      max_tokens: MAX_COMPLETION_TOKENS,
      // Disable hidden thinking tokens and prefer highest-throughput providers
      // so both first visible word and total response finish in ~1.5–3s.
      reasoning: { effort: 'none' },
      provider: { sort: 'throughput' },
      ...(streamFlag
        ? { stream: true, stream_options: { include_usage: true } }
        : { usage: { include: true } }),
    });

  // ─── Opt-in SSE Streaming Mode (returned immediately) ────────────────
  // Returning the Response before awaiting OpenRouter lets the client render
  // real grounding context (matched sections / sources) right away while the
  // upstream model warms up.
  if (wantStream) {
    const encoder = new TextEncoder();
    const upstreamAbort = new AbortController();
    let streamClosed = false;

    const sseStream = new ReadableStream({
      cancel() {
        streamClosed = true;
        try {
          upstreamAbort.abort();
        } catch {}
      },
      async start(controller) {
        const emit = (payload: object) => {
          if (streamClosed) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          } catch {
            streamClosed = true;
          }
        };

        const closeStream = () => {
          if (streamClosed) return;
          streamClosed = true;
          try {
            controller.close();
          } catch {}
        };

        let rawContent = '';
        let usedModel = modelConfig.models[0] || null;
        let promptTokens = 0;
        let completionTokens = 0;
        let finishReason = '';
        let upstreamError = false;

        // Emit grounding metadata immediately before the upstream call completes.
        emit({
          type: 'meta',
          requestId,
          sources: relatedSources,
          matchedSections: lectureContext.matchedSections.slice(0, 2),
        });

        try {
          const orResponse = await fetch(OPENROUTER_CHAT_URL, {
            method: 'POST',
            headers: openrouterHeaders,
            body: openrouterBody(upstreamMessages, true),
            signal: upstreamAbort.signal,
          });

          if (!orResponse.ok || !orResponse.body) {
            const upstreamBody = await orResponse.text().catch(() => '');
            console.error('[chatbot/chat] OpenRouter error:', orResponse.status, upstreamBody);
            await markRequestError(db, requestId, {
              errorCode: orResponse.ok ? 'empty_response' : 'upstream_http',
              httpStatus: orResponse.ok ? 502 : orResponse.status,
              model: modelConfig.models[0] || null,
              latencyMs: Date.now() - startedAt,
              refund: reserved,
            });
            emit({ type: 'error', error: 'Chatbot is under heavy use, please try again later.' });
            closeStream();
            return;
          }

          async function consumeSseStream(
            streamBody: ReadableStream<Uint8Array>,
            opts: { isContinuation: boolean; baseSnapshot: string }
          ): Promise<{
            emitted: string;
            segFinishReason: string;
            segPromptTokens: number;
            segCompletionTokens: number;
            segUpstreamError: boolean;
          }> {
            const reader = streamBody.getReader();
            const segDecoder = new TextDecoder();
            let buffer = '';
            let emitted = '';
            let leadBuffer = '';
            let leadFlushed = !opts.isContinuation;
            let segFinishReason = '';
            let segPromptTokens = 0;
            let segCompletionTokens = 0;
            let segUpstreamError = false;

            const pushChunkText = (delta: string) => {
              if (!leadFlushed) {
                leadBuffer += delta;
                if (leadBuffer.length >= 120) {
                  const trimmedLead = stripLeadingOverlap(opts.baseSnapshot, leadBuffer);
                  leadFlushed = true;
                  leadBuffer = '';
                  if (trimmedLead) {
                    emitted += trimmedLead;
                    emit({ type: 'delta', content: trimmedLead });
                  }
                }
              } else {
                emitted += delta;
                emit({ type: 'delta', content: delta });
              }
            };

            const processLines = (lines: string[]) => {
              for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line || line.startsWith(':')) continue;
                if (!line.startsWith('data:')) continue;
                const dataStr = line.slice(5).trim();
                if (dataStr === '[DONE]') continue;

                let parsed: Record<string, any>;
                try {
                  parsed = JSON.parse(dataStr);
                } catch {
                  continue;
                }

                if (parsed?.error) {
                  segUpstreamError = true;
                  break;
                }

                if (typeof parsed.model === 'string' && parsed.model.trim()) {
                  usedModel = parsed.model.trim();
                }

                const pt = tokenCount(parsed?.usage?.prompt_tokens);
                const ct = tokenCount(parsed?.usage?.completion_tokens);
                if (pt !== null) segPromptTokens = pt;
                if (ct !== null) segCompletionTokens = ct;

                const fr = parsed?.choices?.[0]?.finish_reason;
                if (typeof fr === 'string' && fr) {
                  segFinishReason = fr;
                }

                const delta = parsed?.choices?.[0]?.delta?.content;
                if (typeof delta === 'string' && delta.length > 0) {
                  pushChunkText(delta);
                }
              }
            };

            try {
              while (!streamClosed) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += segDecoder.decode(value, { stream: true });

                const lines = buffer.split(/\r?\n/);
                buffer = lines.pop() ?? '';
                processLines(lines);

                if (segUpstreamError) break;
              }
              if (!segUpstreamError && !streamClosed) {
                buffer += segDecoder.decode();
                if (buffer.trim()) {
                  processLines(buffer.split(/\r?\n/));
                }
              }
            } catch (streamErr) {
              if (!streamClosed) {
                console.error('[chatbot/chat] Stream read error:', streamErr);
                segUpstreamError = true;
              }
            } finally {
              try {
                reader.releaseLock();
              } catch {}
            }

            // Flush any short continuation lead buffer (< 120 chars)
            if (!streamClosed && !leadFlushed && leadBuffer) {
              const trimmedLead = stripLeadingOverlap(opts.baseSnapshot, leadBuffer);
              if (trimmedLead) {
                emitted += trimmedLead;
                emit({ type: 'delta', content: trimmedLead });
              }
            }

            return {
              emitted,
              segFinishReason,
              segPromptTokens,
              segCompletionTokens,
              segUpstreamError,
            };
          }

          const firstSeg = await consumeSseStream(orResponse.body, {
            isContinuation: false,
            baseSnapshot: '',
          });
          rawContent += firstSeg.emitted;
          finishReason = firstSeg.segFinishReason;
          promptTokens += firstSeg.segPromptTokens;
          completionTokens += firstSeg.segCompletionTokens;
          upstreamError = firstSeg.segUpstreamError;

          // Auto-continuation for SSE streams cut off by length or mid-stream drop
          for (
            let i = 0;
            !streamClosed &&
            rawContent.trim().length > 0 &&
            (finishReason === 'length' ||
              (!finishReason && (upstreamError || !/[.!?)\]`$]\s*$/.test(rawContent)))) &&
            i < MAX_CONTINUATIONS;
            i++
          ) {
            try {
              const contResponse = await fetch(OPENROUTER_CHAT_URL, {
                method: 'POST',
                headers: openrouterHeaders,
                body: openrouterBody(
                  [
                    ...upstreamMessages,
                    { role: 'assistant', content: rawContent },
                    {
                      role: 'user',
                      content:
                        'Your previous message was cut off mid-output. Continue seamlessly from the exact point where it stopped — do not repeat any text, do not apologize, do not restart. Complete the explanation cleanly, then stop.',
                    },
                  ],
                  true
                ),
                signal: upstreamAbort.signal,
              });
              if (!contResponse.ok || !contResponse.body) break;

              finishReason = '';
              upstreamError = false;
              const contSeg = await consumeSseStream(contResponse.body, {
                isContinuation: true,
                baseSnapshot: rawContent,
              });
              promptTokens += contSeg.segPromptTokens;
              completionTokens += contSeg.segCompletionTokens;
              finishReason = contSeg.segFinishReason;
              upstreamError = contSeg.segUpstreamError;
              if (!contSeg.emitted) break;
              rawContent += contSeg.emitted;
            } catch (contErr) {
              if (!streamClosed) {
                console.error('[chatbot/chat] SSE continuation failed (serving what we have):', contErr);
              }
              break;
            }
          }

          const cleaned = normalizeAssistantReply(rawContent);
          const finalContent = cleaned || rawContent.trim();

          if (!finalContent) {
            await markRequestError(db, requestId, {
              errorCode: upstreamError ? 'upstream_error' : 'empty_response',
              httpStatus: 502,
              model: usedModel,
              latencyMs: Date.now() - startedAt,
              refund: reserved,
            });
            emit({ type: 'error', error: 'Chatbot is under heavy use, please try again later.' });
          } else {
            await questionSaved;
            await markRequestSuccess(db, requestId, {
              model: usedModel,
              promptTokens: promptTokens || null,
              completionTokens: completionTokens || null,
              latencyMs: Date.now() - startedAt,
            });
            emit({ type: 'done', requestId });
          }
        } catch (err) {
          if (!streamClosed) {
            console.error('[chatbot/chat] Streaming proxy error:', err);
          }
          const partial = normalizeAssistantReply(rawContent) || rawContent.trim();
          if (partial) {
            await questionSaved;
            await markRequestSuccess(db, requestId, {
              model: usedModel,
              promptTokens: promptTokens || null,
              completionTokens: completionTokens || null,
              latencyMs: Date.now() - startedAt,
            });
          } else {
            await markRequestError(db, requestId, {
              errorCode: streamClosed ? 'client_aborted' : 'internal',
              httpStatus: streamClosed ? 499 : 503,
              model: usedModel,
              latencyMs: Date.now() - startedAt,
              refund: reserved,
            });
          }
          emit({ type: 'error', error: 'Chatbot is under heavy use, please try again later.' });
        }

        closeStream();
      },
    });

    return new Response(sseStream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  try {
    const orResponse = await fetch(OPENROUTER_CHAT_URL, {
      method: 'POST',
      headers: openrouterHeaders,
      body: openrouterBody(upstreamMessages, false),
    });

    if (!orResponse.ok) {
      const upstreamBody = await orResponse.text().catch(() => '');
      console.error('[chatbot/chat] OpenRouter error:', orResponse.status, upstreamBody);
      await markRequestError(db, requestId, {
        errorCode: 'upstream_http',
        httpStatus: orResponse.status,
        model: modelConfig.models[0] || null,
        latencyMs: Date.now() - startedAt,
        refund: reserved,
      });
      return jsonResponse({ error: 'Chatbot is under heavy use, please try again later.' }, 503);
    }

    const data = (await orResponse.json()) as Record<string, any>;

    if (data?.error) {
      console.error('[chatbot/chat] OpenRouter returned an error payload:', data.error);
      await markRequestError(db, requestId, {
        errorCode: 'upstream_error',
        httpStatus: 502,
        model: modelConfig.models[0] || null,
        latencyMs: Date.now() - startedAt,
        refund: reserved,
      });
      return jsonResponse({ error: 'Chatbot is under heavy use, please try again later.' }, 503);
    }

    const firstChoice = data?.choices?.[0];
    let rawContent = firstChoice && typeof firstChoice.message?.content === 'string'
      ? firstChoice.message.content
      : '';
    let finishReason: string = typeof firstChoice?.finish_reason === 'string' ? firstChoice.finish_reason : '';
    const usedModel =
      typeof data.model === 'string' && data.model.trim()
        ? data.model.trim()
        : modelConfig.models[0] || null;
    let promptTokens = tokenCount(data?.usage?.prompt_tokens) || 0;
    let completionTokens = tokenCount(data?.usage?.completion_tokens) || 0;

    // Auto-continuation: a length-clipped answer looks unprofessional, so
    // finish it before serving. Bounded so an abuser engineering long
    // outputs still gets a per-slot ceiling (3 segments max); the combined
    // token totals land in admin analytics either way.
    for (let i = 0; finishReason === 'length' && rawContent.trim() && i < MAX_CONTINUATIONS; i++) {
      try {
        const contResponse = await fetch(OPENROUTER_CHAT_URL, {
          method: 'POST',
          headers: openrouterHeaders,
          body: openrouterBody([
            ...upstreamMessages,
            { role: 'assistant', content: rawContent },
            {
              role: 'user',
              content:
                'Your previous message was cut off mid-output by a length limit. Continue the answer seamlessly from exactly where it stopped — do not repeat any text, do not apologize, do not start over. Finish the thought, then stop.',
            },
          ]),
        });
        if (!contResponse.ok) break;
        const contData = (await contResponse.json()) as Record<string, any>;
        if (contData?.error) break;

        promptTokens += tokenCount(contData?.usage?.prompt_tokens) || 0;
        completionTokens += tokenCount(contData?.usage?.completion_tokens) || 0;

        const piece =
          contData?.choices?.[0]?.message &&
          typeof contData.choices[0].message.content === 'string'
            ? contData.choices[0].message.content
            : '';
        if (!piece.trim()) break;

        rawContent += stripLeadingOverlap(rawContent, piece);
        finishReason =
          typeof contData?.choices?.[0]?.finish_reason === 'string'
            ? contData.choices[0].finish_reason
            : '';
      } catch (err) {
        console.error('[chatbot/chat] Continuation failed (serving what we have):', err);
        break;
      }
    }

    const cleaned = normalizeAssistantReply(rawContent);
    const assistantContent = cleaned || rawContent.trim();

    if (!assistantContent) {
      await markRequestError(db, requestId, {
        errorCode: 'empty_response',
        httpStatus: 502,
        model: usedModel,
        latencyMs: Date.now() - startedAt,
        refund: reserved,
      });
      return jsonResponse({ error: 'Chatbot is under heavy use, please try again later.' }, 503);
    }

    await questionSaved;
    await markRequestSuccess(db, requestId, {
      model: usedModel,
      promptTokens: promptTokens || null,
      completionTokens: completionTokens || null,
      latencyMs: Date.now() - startedAt,
    });

    return jsonResponse({
      choices: [{ message: { role: 'assistant', content: assistantContent } }],
      _sources: relatedSources,
      _requestId: requestId,
    }, 200);
  } catch (err) {
    console.error('[chatbot/chat] Proxy error:', err);
    await markRequestError(db, requestId, {
      errorCode: 'internal',
      httpStatus: 503,
      model: modelConfig.models[0] || null,
      latencyMs: Date.now() - startedAt,
      refund: reserved,
    });
    return jsonResponse({ error: 'Chatbot is under heavy use, please try again later.' }, 503);
  }
};
