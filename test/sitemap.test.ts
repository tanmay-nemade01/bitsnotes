import { describe, it, expect, beforeEach } from 'vitest';
import { makeDb } from './setup';
import { setTestEnv } from './cloudflare-shim';
import { GET } from '../src/pages/sitemap.xml';
import { invalidateSubjectVisibilityCache } from '../src/lib/subjectVisibility';
import { invalidateLectureVisibilityCache } from '../src/lib/lectureVisibility';

describe('sitemap.xml endpoint', () => {
  beforeEach(() => {
    invalidateSubjectVisibilityCache();
    invalidateLectureVisibilityCache();
    setTestEnv({ DB: makeDb() });
  });

  it('emits canonical apex URLs, deduplicates slugs, excludes noindex pages, and omits fake lastmod on static pages', async () => {
    const res = await GET({
      url: new URL('https://www.bitsnotes.com/sitemap.xml'),
      request: new Request('https://www.bitsnotes.com/sitemap.xml'),
      locals: { isAdmin: false },
    } as any);

    expect(res.status).toBe(200);
    const xml = await res.text();

    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(locs.length).toBeGreaterThan(100);
    expect(locs.every((loc) => loc.startsWith('https://bitsnotes.com/'))).toBe(true);
    expect(new Set(locs).size).toBe(locs.length);

    // Placeholder / noindex lectures must be excluded from sitemap
    expect(locs.some((loc) => loc.includes('source-material-assessment'))).toBe(false);

    // All 4 disambiguated lecture pairs must appear with unique URLs
    const expectedPairs = [
      'https://bitsnotes.com/view/object-oriented-design-analysis-and-programming-architecture/object-oriented-analysis-and-design',
      'https://bitsnotes.com/view/object-oriented-design-analysis-and-programming-architecture/object-oriented-analysis-and-design-lecture-2',
      'https://bitsnotes.com/view/operating-systems/cpu-scheduling',
      'https://bitsnotes.com/view/operating-systems/cpu-scheduling-lecture-6',
      'https://bitsnotes.com/view/operating-systems/process-synchronization',
      'https://bitsnotes.com/view/operating-systems/process-synchronization-lecture-8',
      'https://bitsnotes.com/view/software-engineering/software-quality-management',
      'https://bitsnotes.com/view/software-engineering/software-quality-management-lecture-11',
    ];
    for (const url of expectedPairs) {
      expect(locs).toContain(url);
    }

    // Static pages must omit <lastmod> instead of stamping today's date
    const aboutBlock = xml.match(/<url>\s*<loc>https:\/\/bitsnotes\.com\/about<\/loc>[\s\S]*?<\/url>/);
    expect(aboutBlock).not.toBeNull();
    expect(aboutBlock![0]).not.toContain('<lastmod>');
  }, 30000);
});
