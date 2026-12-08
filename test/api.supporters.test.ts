import { describe, it, expect, beforeEach } from 'vitest';
import { makeDb } from './setup';
import type { AuthDb } from '../src/lib/auth/db';
import { setTestEnv } from './cloudflare-shim';
import { GET as supportersGet } from '../src/pages/api/supporters';
import { addSupporter, normalizeSupporterInput } from '../src/lib/supporters';
import fallbackSupporters from '../src/data/supporters';

const BASE = 'https://bitsnotes.com';

function makeContext(opts: {
  url?: string;
  user?: { id: string; email: string; displayName?: string; avatarUrl?: string; status: string } | null;
}): any {
  const url = opts.url || `${BASE}/api/supporters`;
  const request = new Request(url, { method: 'GET' });
  return {
    request,
    params: {},
    locals: {
      user: opts.user ?? null,
    },
    url: new URL(url),
  };
}

describe('GET /api/supporters (Public Wall of Gratitude)', () => {
  let db: AuthDb;

  beforeEach(async () => {
    db = makeDb();
    setTestEnv({
      DB: db,
      APP_BASE_URL: BASE,
    });
  });

  it('returns public supporters list to unauthenticated users', async () => {
    // Add supporters to DB
    const input1 = normalizeSupporterInput({ name: 'Alice Wonder', message: 'Keep it up!' });
    const input2 = normalizeSupporterInput({ name: 'Bob Builder', message: 'Awesome notes!' });
    if (input1.ok) await addSupporter(db, input1.value, 'admin-1');
    if (input2.ok) await addSupporter(db, input2.value, 'admin-1');

    // Call endpoint unauthenticated
    const ctx = makeContext({ user: null });
    const res = await supportersGet(ctx);

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();

    expect(body.authenticated).toBe(false);
    expect(body.total).toBe(2);
    expect(body.supporters).toHaveLength(2);
    expect(body.supporters.map((s: any) => s.name)).toEqual(['Alice Wonder', 'Bob Builder']);
    expect(body.latest).toHaveLength(2);
  });

  it('falls back to static supporter list when DB is unavailable', async () => {
    // Simulate DB failure by not providing DB
    setTestEnv({
      DB: null as any,
      APP_BASE_URL: BASE,
    });

    const ctx = makeContext({ user: null });
    const res = await supportersGet(ctx);

    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.authenticated).toBe(false);
    expect(body.fallback).toBe(true);
    expect(body.total).toBe(fallbackSupporters.length);
    expect(body.supporters).toHaveLength(fallbackSupporters.length);
    expect(body.latest).toHaveLength(Math.min(3, fallbackSupporters.length));
  });

  it('returns supporters list with authenticated: true to logged-in users', async () => {
    const input = normalizeSupporterInput({ name: 'Secret Supporter', message: 'Proud to back!', lecturesContributed: 4 });
    if (input.ok) await addSupporter(db, input.value, 'admin-1');

    const ctx = makeContext({
      user: {
        id: 'user-123',
        email: 'user@example.com',
        displayName: 'Test User',
        avatarUrl: null,
        status: 'active',
      },
    });

    const res = await supportersGet(ctx);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.authenticated).toBe(true);
    expect(body.total).toBe(1);
    expect(body.supporters).toHaveLength(1);
    expect(body.supporters[0].name).toBe('Secret Supporter');
    expect(body.supporters[0].message).toBe('Proud to back!');
    expect(body.supporters[0].lecturesContributed).toBe(4);
  });

  it('support page renders Wall of Gratitude and donate widget without login gates', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(path.resolve('src/pages/support.astro'), 'utf8');

    // Dynamic SSR so live D1 supporter updates show immediately
    expect(src).toContain('export const prerender = false;');
    expect(src).toContain('Wall of Gratitude');
    expect(src).toContain('id="donate-widget"');
    expect(src).toContain('upiParams');

    // No login gates on supporters or donation widget
    expect(src).not.toContain('data-supporter-login-prompt');
    expect(src).not.toContain('data-support-login-prompt');
    expect(src).not.toContain('renderLoginPrompt');
  });
});

