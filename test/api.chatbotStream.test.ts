import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { makeDb } from './setup';
import { setTestEnv } from './cloudflare-shim';
import type { AuthDb } from '../src/lib/auth/db';

vi.mock('../src/utils/notesLoader', () => ({
  getSubjectByNameOrSlug: vi.fn(async () => ({ name: 'Machine Learning', lectureCount: 1 })),
  getLectureContent: vi.fn(async () => null),
  getManifest: vi.fn(async () => ({ version: '1', subjects_count: 1, total_lectures: 1, updatedAt: '', subjects: [] })),
}));

import { POST as chatbotChatPost } from '../src/pages/api/chatbot/chat';
import { getLectureContent } from '../src/utils/notesLoader';
import { currentUsageDay } from '../src/lib/chatbotUsage';

const BASE = 'https://bitsnotes.com';
const originalFetch = globalThis.fetch;

let db: AuthDb;

beforeEach(async () => {
  db = makeDb();
  const now = Date.now();
  await db
    .prepare(`INSERT INTO users (id, email, created_at, updated_at, status) VALUES (?, ?, ?, ?, 'active')`)
    .bind('u1', 'u1@example.com', now, now)
    .run();

  setTestEnv({
    DB: db,
    APP_BASE_URL: BASE,
    OPENROUTER_API_KEY: 'test-key',
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('POST /api/chatbot/chat SSE streaming', () => {
  it('streams SSE meta, delta, and done events and records token usage', async () => {
    const encoder = new TextEncoder();
    const sseChunks = [
      'data: {"model":"test/model-1","choices":[{"delta":{"content":"Hello "}}]}\n\n',
      'data: {"model":"test/model-1","choices":[{"delta":{"content":"world!"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
      'data: [DONE]\n\n',
    ];

    globalThis.fetch = vi.fn(async () => {
      const stream = new ReadableStream({
        start(controller) {
          for (const c of sseChunks) controller.enqueue(encoder.encode(c));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as any;

    const req = new Request(`${BASE}/api/chatbot/chat`, {
      method: 'POST',
      headers: { Origin: BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        request_id: 'req-stream-1',
        conversation_id: 'conv-stream-1',
        subject: 'Machine Learning',
        lectureFolder: 'ML_Lecture_1_notes',
        query: 'Explain gradient descent',
        stream: true,
        messages: [{ role: 'user', content: 'Explain gradient descent' }],
      }),
    });

    const res = await chatbotChatPost({
      request: req,
      locals: { user: { id: 'u1', email: 'u1@example.com' }, isAdmin: false },
    } as any);

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/event-stream');

    const bodyText = await res.text();
    expect(bodyText).toContain('"type":"meta"');
    expect(bodyText).toContain('"requestId":"req-stream-1"');
    expect(bodyText).toContain('"type":"delta","content":"Hello "');
    expect(bodyText).toContain('"type":"delta","content":"world!"');
    expect(bodyText).toContain('"type":"done"');

    const row = await db
      .prepare('SELECT status, model, prompt_tokens, completion_tokens FROM chatbot_requests WHERE request_id = ?')
      .bind('req-stream-1')
      .first<{ status: string; model: string; prompt_tokens: number; completion_tokens: number }>();

    expect(row?.status).toBe('success');
    expect(row?.model).toBe('test/model-1');
    expect(row?.prompt_tokens).toBe(10);
    expect(row?.completion_tokens).toBe(5);
  });

  it('auto-continues SSE responses when finish_reason is length and strips overlap', async () => {
    const encoder = new TextEncoder();
    const firstChunks = [
      'data: {"model":"test/model-1","choices":[{"delta":{"content":"First part of the intuition walkthrough. "}}]}\n\n',
      'data: {"model":"test/model-1","choices":[{"delta":{"content":"The Query from it effectively"},"finish_reason":"length"}],"usage":{"prompt_tokens":20,"completion_tokens":15}}\n\n',
      'data: [DONE]\n\n',
    ];
    const contChunks = [
      'data: {"model":"test/model-1","choices":[{"delta":{"content":"The Query from it effectively asks: which earlier noun fits me? "}}]}\n\n',
      'data: {"model":"test/model-1","choices":[{"delta":{"content":"Then it blends the matching Values cleanly."},"finish_reason":"stop"}],"usage":{"prompt_tokens":35,"completion_tokens":18}}\n\n',
      'data: [DONE]\n\n',
    ];

    let callCount = 0;
    globalThis.fetch = vi.fn(async () => {
      callCount++;
      const chunks = callCount === 1 ? firstChunks : contChunks;
      const stream = new ReadableStream({
        start(controller) {
          for (const c of chunks) controller.enqueue(encoder.encode(c));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as any;

    const req = new Request(`${BASE}/api/chatbot/chat`, {
      method: 'POST',
      headers: { Origin: BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        request_id: 'req-stream-cont',
        conversation_id: 'conv-stream-cont',
        subject: 'Machine Learning',
        lectureFolder: 'ML_Lecture_1_notes',
        query: 'Explain Q, K, V',
        stream: true,
        messages: [{ role: 'user', content: 'Explain Q, K, V' }],
      }),
    });

    const res = await chatbotChatPost({
      request: req,
      locals: { user: { id: 'u1', email: 'u1@example.com' }, isAdmin: false },
    } as any);

    expect(res.status).toBe(200);
    const bodyText = await res.text();
    expect(callCount).toBe(2);

    const events = bodyText
      .split(/\r?\n\r?\n/)
      .map((b) => b.trim())
      .filter((b) => b.startsWith('data:'))
      .map((b) => JSON.parse(b.slice(5).trim()));

    const fullText = events
      .filter((e) => e.type === 'delta')
      .map((e) => e.content)
      .join('');

    expect(fullText).toBe(
      'First part of the intuition walkthrough. The Query from it effectively asks: which earlier noun fits me? Then it blends the matching Values cleanly.'
    );
    expect(events.filter((e) => e.type === 'done').length).toBe(1);

    const row = await db
      .prepare('SELECT status, prompt_tokens, completion_tokens FROM chatbot_requests WHERE request_id = ?')
      .bind('req-stream-cont')
      .first<{ status: string; prompt_tokens: number; completion_tokens: number }>();

    expect(row?.status).toBe('success');
    expect(row?.prompt_tokens).toBe(55);
    expect(row?.completion_tokens).toBe(33);
  });

  it('flushes a trailing SSE line without a trailing newline', async () => {
    const encoder = new TextEncoder();
    const sseChunks = [
      'data: {"model":"test/model-1","choices":[{"delta":{"content":"Complete without trailing newline."},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":4}}',
    ];

    globalThis.fetch = vi.fn(async () => {
      const stream = new ReadableStream({
        start(controller) {
          for (const c of sseChunks) controller.enqueue(encoder.encode(c));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as any;

    const req = new Request(`${BASE}/api/chatbot/chat`, {
      method: 'POST',
      headers: { Origin: BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        request_id: 'req-stream-flush',
        conversation_id: 'conv-stream-flush',
        subject: 'Machine Learning',
        lectureFolder: 'ML_Lecture_1_notes',
        query: 'Explain attention',
        stream: true,
        messages: [{ role: 'user', content: 'Explain attention' }],
      }),
    });

    const res = await chatbotChatPost({
      request: req,
      locals: { user: { id: 'u1', email: 'u1@example.com' }, isAdmin: false },
    } as any);

    const bodyText = await res.text();
    expect(bodyText).toContain('Complete without trailing newline.');
    expect(bodyText).toContain('"type":"done"');
  });

  it('emits matchedSections in meta before upstream finishes and sends fast OpenRouter config', async () => {
    vi.mocked(getLectureContent).mockResolvedValueOnce({
      fileName: 'ML_Lecture_1_notes',
      htmlContent: '<p>Gradient descent iteratively updates weights using the negative gradient.</p>',
      metadata: {
        title: 'Optimization Basics',
        sections: [
          {
            title: 'Section 1: Gradient Descent',
            description: 'Gradient descent minimizes loss by stepping opposite to the gradient.',
          },
        ],
      },
    });

    const encoder = new TextEncoder();
    let capturedBody: Record<string, any> | null = null;
    let releaseUpstream!: () => void;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });

    globalThis.fetch = vi.fn(async (_url: any, init?: RequestInit) => {
      if (init?.body && typeof init.body === 'string') {
        capturedBody = JSON.parse(init.body);
      }
      await upstreamGate;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"model":"qwen/qwen4-35b-a3b","choices":[{"delta":{"content":"Hi!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":2}}\n\n'
            )
          );
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as any;

    const req = new Request(`${BASE}/api/chatbot/chat`, {
      method: 'POST',
      headers: { Origin: BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        request_id: 'req-stream-fast',
        conversation_id: 'conv-stream-fast',
        subject: 'Machine Learning',
        lectureFolder: 'ML_Lecture_1_notes',
        query: 'Explain gradient descent',
        stream: true,
        messages: [{ role: 'user', content: 'Explain gradient descent' }],
      }),
    });

    const res = await chatbotChatPost({
      request: req,
      locals: { user: { id: 'u1', email: 'u1@example.com' }, isAdmin: false },
    } as any);

    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    // First chunk must arrive immediately with meta before upstream resolves.
    const firstChunk = await reader.read();
    const firstText = decoder.decode(firstChunk.value);
    expect(firstText).toContain('"type":"meta"');
    expect(firstText).toContain('"matchedSections":["Section 1: Gradient Descent"]');

    releaseUpstream();
    let rest = '';
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      rest += decoder.decode(next.value, { stream: true });
    }
    expect(rest).toContain('"type":"delta","content":"Hi!"');
    expect(rest).toContain('"type":"done"');

    expect(capturedBody?.reasoning).toEqual({ effort: 'none' });
    expect(capturedBody?.provider).toEqual({ sort: 'throughput' });
  });

  it('emits SSE error and refunds quota when upstream returns an HTTP error', async () => {
    const day = currentUsageDay();
    globalThis.fetch = vi.fn(async () => new Response('upstream boom', { status: 502 })) as any;

    const req = new Request(`${BASE}/api/chatbot/chat`, {
      method: 'POST',
      headers: { Origin: BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        request_id: 'req-stream-err',
        conversation_id: 'conv-stream-err',
        subject: 'Machine Learning',
        lectureFolder: 'ML_Lecture_1_notes',
        query: 'Explain gradient descent',
        stream: true,
        messages: [{ role: 'user', content: 'Explain gradient descent' }],
      }),
    });

    const res = await chatbotChatPost({
      request: req,
      locals: { user: { id: 'u1', email: 'u1@example.com' }, isAdmin: false },
    } as any);

    expect(res.status).toBe(200);
    const bodyText = await res.text();
    expect(bodyText).toContain('"type":"meta"');
    expect(bodyText).toContain('"type":"error"');

    const reqRow = await db
      .prepare('SELECT status, error_code, http_status, reserved FROM chatbot_requests WHERE request_id = ?')
      .bind('req-stream-err')
      .first<{ status: string; error_code: string; http_status: number; reserved: number }>();

    expect(reqRow?.status).toBe('error');
    expect(reqRow?.error_code).toBe('upstream_http');
    expect(reqRow?.http_status).toBe(502);
    expect(reqRow?.reserved).toBe(0);

    const usageRow = await db
      .prepare('SELECT message_count FROM chatbot_usage WHERE user_id = ? AND usage_date = ?')
      .bind('u1', day)
      .first<{ message_count: number }>();

    expect(usageRow?.message_count ?? 0).toBe(0);
  });
});
