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
});
