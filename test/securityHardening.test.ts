import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, it, expect, beforeEach } from 'vitest';
import { makeDb } from './setup';
import { setTestEnv } from './cloudflare-shim';
import type { AuthDb } from '../src/lib/auth/db';
import {
  createUser,
  verifyUserEmail,
  storeVerificationToken,
  consumeVerificationToken,
  findUserById,
} from '../src/lib/auth/db';
import { createRefreshToken, verifyRefreshToken, signJwt } from '../src/lib/auth/session';
import { setSubjectVisibility, getHiddenSubjectNames, isSubjectHidden, invalidateSubjectVisibilityCache } from '../src/lib/subjectVisibility';
import { setLectureVisibility, invalidateLectureVisibilityCache } from '../src/lib/lectureVisibility';
import { timingSafeEqual } from '../src/lib/cors';
import { onRequest } from '../src/middleware';
import { POST as deleteAccountPost } from '../src/pages/api/auth/delete-account';
import { POST as signinPost } from '../src/pages/api/auth/signin';
import { GET as v1ContentGet } from '../src/pages/api/v1/content/[subject]/[lecture]';
import { GET as v1LecturesGet } from '../src/pages/api/v1/subjects/[name]/lectures';

const BASE = 'https://bitsnotes.com';
const SECRET = 'test-session-signing-key-hardening';

function loadChatbotRenderMarkdown(): (text: string) => string {
  const src = fs.readFileSync(path.resolve('public/chatbot.js'), 'utf8');
  const escStart = src.indexOf('function escapeHtml(str)');
  const escEnd = src.indexOf('// Ensure KaTeX is loaded');
  const rmStart = src.indexOf('function renderMarkdown(text)');
  const rmEnd = src.indexOf('function getSubjectName()');
  if (escStart === -1 || escEnd === -1 || rmStart === -1 || rmEnd === -1) {
    throw new Error('Could not locate escapeHtml/renderMarkdown in public/chatbot.js');
  }
  const snippet = `${src.slice(escStart, escEnd)}\n${src.slice(rmStart, rmEnd)}\nrenderMarkdown;`;
  return vm.runInNewContext(snippet, {}) as (text: string) => string;
}

describe('Security Hardening & Open Content Checks', () => {
  let db: AuthDb;

  beforeEach(() => {
    db = makeDb();
    invalidateSubjectVisibilityCache();
    invalidateLectureVisibilityCache();
    setTestEnv({
      DB: db,
      APP_BASE_URL: BASE,
      SESSION_SIGNING_KEY: SECRET,
      API_SECRET_KEY: 'secret-v1-key',
      GOOGLE_CLIENT_ID: 'g-id',
      GOOGLE_CLIENT_SECRET: 'g-sec',
    });
  });

  it('escapes HTML inside all math delimiters in chatbot renderMarkdown (prevents XSS)', () => {
    const renderMarkdown = loadChatbotRenderMarkdown();
    const cases = [
      '$$x <img src=x onerror=alert(1)> y$$',
      '\\[a <script>alert(1)</script> b\\]',
      '\\(c <img src=x onerror=alert(1)> d\\)',
      'Inline $e <svg onload=alert(1)> f$ test',
    ];

    for (const input of cases) {
      const html = renderMarkdown(input);
      expect(html).not.toContain('<img');
      expect(html).not.toContain('<script');
      expect(html).not.toContain('<svg');
      expect(html).toContain('&lt;');
    }

    // Legitimate math inequality still renders cleanly
    const safeMath = renderMarkdown('Check $x < y$ and $$a + b > 0$$');
    expect(safeMath).toContain('\\(x &lt; y\\)');
    expect(safeMath).toContain('\\[a + b &gt; 0\\]');
  });

  it('isSubjectHidden checks case-insensitively with trimming', async () => {
    await setSubjectVisibility(db, 'Deep Reinforcement Learning', false, 'admin-1');
    const hidden = await getHiddenSubjectNames(db);
    expect(isSubjectHidden('deep reinforcement learning', hidden)).toBe(true);
    expect(isSubjectHidden('  DEEP REINFORCEMENT LEARNING ', hidden)).toBe(true);
    expect(isSubjectHidden('Operating Systems', hidden)).toBe(false);
  });

  it('enforces hidden subject and lecture visibility + rate limits on /api/v1/*', async () => {
    await setSubjectVisibility(db, 'HiddenSubject', false, 'admin-1');
    await setLectureVisibility(db, 'PublicSubject', 'HiddenLecture', false, 'admin-1');

    const hiddenSubjRes = await v1ContentGet({
      params: { subject: 'hiddensubject', lecture: 'AnyLecture' },
      request: new Request(`${BASE}/api/v1/content/hiddensubject/AnyLecture`, {
        headers: { 'x-api-key': 'secret-v1-key' },
      }),
    } as any);
    expect(hiddenSubjRes.status).toBe(404);

    const hiddenLecRes = await v1ContentGet({
      params: { subject: 'PublicSubject', lecture: 'hiddenlecture' },
      request: new Request(`${BASE}/api/v1/content/PublicSubject/hiddenlecture`, {
        headers: { 'x-api-key': 'secret-v1-key' },
      }),
    } as any);
    expect(hiddenLecRes.status).toBe(404);

    const hiddenSubjListRes = await v1LecturesGet({
      params: { name: 'hiddensubject' },
      request: new Request(`${BASE}/api/v1/subjects/hiddensubject/lectures`, {
        headers: { 'x-api-key': 'secret-v1-key' },
      }),
    } as any);
    expect(hiddenSubjListRes.status).toBe(404);

    setTestEnv({
      V1_API_RATE_LIMITER: { limit: async () => ({ success: false }) },
    });
    const limitedRes = await v1ContentGet({
      params: { subject: 'PublicSubject', lecture: 'AnyLecture' },
      request: new Request(`${BASE}/api/v1/content/PublicSubject/AnyLecture`, {
        headers: { 'x-api-key': 'secret-v1-key' },
      }),
    } as any);
    expect(limitedRes.status).toBe(429);
  });

  it('requires explicit JSON confirmation on POST /api/auth/delete-account and deletes atomically', async () => {
    const user = await createUser(db, {
      email: 'delete-me@example.com',
      displayName: 'Delete Me',
      avatarUrl: null,
    });
    await verifyUserEmail(db, user.id);

    // Non-JSON bypass attempt must be rejected
    const nonJsonRes = await deleteAccountPost({
      request: new Request(`${BASE}/api/auth/delete-account`, {
        method: 'POST',
        headers: { Origin: BASE, 'Content-Type': 'text/plain' },
        body: 'bypass',
      }),
      locals: { user: { id: user.id, email: user.email, status: 'active' } },
      url: new URL(`${BASE}/api/auth/delete-account`),
    } as any);
    expect(nonJsonRes.status).toBe(400);
    expect((await findUserById(db, user.id))?.status).toBe('active');

    // JSON with confirm: true succeeds
    const okRes = await deleteAccountPost({
      request: new Request(`${BASE}/api/auth/delete-account`, {
        method: 'POST',
        headers: { Origin: BASE, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      }),
      locals: { user: { id: user.id, email: user.email, status: 'active' } },
      url: new URL(`${BASE}/api/auth/delete-account`),
    } as any);
    expect(okRes.status).toBe(200);
    expect((await findUserById(db, user.id))?.status).toBe('deleted');
  });

  it('middleware resolves auth on /search-index.json and sets no-store on /support and /revise/*', async () => {
    const user = await createUser(db, {
      email: 'mw@example.com',
      displayName: 'MW User',
      avatarUrl: null,
    });
    await verifyUserEmail(db, user.id);
    const { tokenHash } = await createRefreshToken(db, user.id);
    const jwt = await signJwt({ sub: user.id, email: user.email, tier: 'free', rt: tokenHash }, SECRET);

    const jsonLocals: any = {};
    await onRequest(
      {
        request: new Request(`${BASE}/search-index.json`, { headers: { Cookie: `__session=${jwt}` } }),
        url: new URL(`${BASE}/search-index.json`),
        locals: jsonLocals,
      } as any,
      async () => new Response('[]', { headers: { 'Content-Type': 'application/json' } }),
    );
    expect(jsonLocals.user?.id).toBe(user.id);

    for (const pathName of ['/support', '/revise/dsa']) {
      const res = await onRequest(
        {
          request: new Request(`${BASE}${pathName}`),
          url: new URL(`${BASE}${pathName}`),
          locals: {},
        } as any,
        async () => new Response('OK', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
      );
      expect(res.headers.get('Cache-Control')).toBe('no-store, no-cache, must-revalidate');
    }
  });

  it('timingSafeEqual compares equal and unequal lengths safely', () => {
    expect(timingSafeEqual('abc123', 'abc123')).toBe(true);
    expect(timingSafeEqual('abc123', 'abc124')).toBe(false);
    expect(timingSafeEqual('abc', 'abcdef')).toBe(false);
    expect(timingSafeEqual('', '')).toBe(true);
  });

  it('rate limits POST /api/auth/signin when AUTH_RATE_LIMITER triggers', async () => {
    setTestEnv({
      AUTH_RATE_LIMITER: { limit: async () => ({ success: false }) },
    });
    const res = await signinPost({
      request: new Request(`${BASE}/api/auth/signin`, {
        method: 'POST',
        headers: { Origin: BASE, 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'google' }),
      }),
      locals: {},
      url: new URL(`${BASE}/api/auth/signin`),
    } as any);
    expect(res.status).toBe(429);
  });

  it('prevents double consumption of verification tokens and double rotation of refresh tokens', async () => {
    const user = await createUser(db, {
      email: 'atomic@example.com',
      displayName: 'Atomic',
      avatarUrl: null,
    });
    await storeVerificationToken(db, user.id, 'hash-1', 'signup', Date.now() + 60_000);
    const first = await consumeVerificationToken(db, 'hash-1', 'signup');
    const second = await consumeVerificationToken(db, 'hash-1', 'signup');
    expect(first?.userId).toBe(user.id);
    expect(second).toBeNull();

    const rt = await createRefreshToken(db, user.id);
    const r1 = await verifyRefreshToken(db, rt.token);
    const r2 = await verifyRefreshToken(db, rt.token);
    expect(r1).not.toBeNull();
    expect(r2).toBeNull();
  });
});
