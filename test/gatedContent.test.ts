import { describe, it, expect } from 'vitest';
import { balanceHtml, cleanLeadingClosingTags, getGatedContent } from '../src/utils/gatedContent';
import type { Topic } from '../src/utils/topicSplitter';

function para(label: string, filler = 90): string {
  return `<p>${label} ${'x'.repeat(filler)}</p>`;
}

function makeTopic(id: string, paragraphLabels: string[], filler = 90): Topic {
  return {
    id,
    title: id,
    slug: id,
    subtopics: [],
    html: `<h2 class="section-title">${id}</h2>${paragraphLabels.map((l) => para(l, filler)).join('')}`,
  };
}

/** Same measurement the implementation uses for the preview budget. */
function textOf(html: string): string {
  return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

describe('getGatedContent', () => {
  it('returns nothing for empty input', () => {
    const result = getGatedContent([]);
    expect(result.teaserTopics).toEqual([]);
    expect(result.blurredHtml).toBe('');
  });

  it('shows roughly 10% of a long lecture, spanning multiple topics, and gates the rest', () => {
    const allTopics: Topic[] = [];
    for (let t = 1; t <= 10; t++) {
      allTopics.push(makeTopic(`S${t}`, [`S${t}P0`, `S${t}P1`, `S${t}P2`]));
    }

    const { teaserTopics, blurredHtml } = getGatedContent(allTopics);

    // Budget is 10% clamped to a 350-char floor: the teaser covers all of
    // topic S1 plus the heading and first paragraph of S2.
    expect(teaserTopics).toHaveLength(2);
    const teaserHtml = teaserTopics.map((t) => t.html).join('');
    expect(teaserHtml).toContain('S1P0');
    expect(teaserHtml).toContain('S1P2');
    expect(teaserHtml).toContain('S2P0');
    expect(teaserHtml).not.toContain('S2P1');
    expect(teaserHtml).not.toContain('S10P2');

    // Roughly 10% of the lecture text is readable (block granularity + the
    // minimum floor allow some slack, but it must stay a small fraction).
    const totalText = textOf(allTopics.map((t) => t.html).join('')).length;
    const teaserText = textOf(teaserHtml).length;
    const ratio = teaserText / totalText;
    expect(ratio).toBeGreaterThan(0.08);
    expect(ratio).toBeLessThan(0.2);

    // The blur snippet continues right where the teaser stopped.
    expect(blurredHtml).toContain('S2P1');
    expect(blurredHtml).toContain('S3P1');
    expect(blurredHtml).not.toContain('S1P0');
    expect(blurredHtml).not.toContain('S3P2');

    // Sliced HTML stays balanced.
    expect((teaserTopics[1].html.match(/<p[\s>]/g) || []).length)
      .toBe((teaserTopics[1].html.match(/<\/p>/g) || []).length);
    expect((blurredHtml.match(/<p[\s>]/g) || []).length)
      .toBe((blurredHtml.match(/<\/p>/g) || []).length);
  });

  it('keeps at most half of a tiny lecture readable and drops a too-short blur', () => {
    const allTopics = [makeTopic('T', ['A', 'B'], 40)];
    const { teaserTopics, blurredHtml } = getGatedContent(allTopics);

    const teaserHtml = teaserTopics.map((t) => t.html).join('');
    expect(teaserHtml).toContain('>A');
    expect(teaserHtml).not.toContain('>B');

    const totalText = textOf(allTopics[0].html).length;
    expect(textOf(teaserHtml).length).toBeLessThanOrEqual(totalText * 0.5 + 1);

    // The remaining blur block is too short to render.
    expect(blurredHtml).toBe('');
  });

  it('keeps only subtopics whose headings survived the teaser slice', () => {
    const topic: Topic = {
      id: '1.1',
      title: '1.1 Things',
      slug: '1-1-things',
      html:
        '<h2 class="section-title">1.1 Things</h2>' +
        '<h3 class="subsection-title" id="sub-a">1.1.1 A</h3>' + para('AAAA', 400) +
        '<h3 class="subsection-title" id="sub-b">1.1.2 B</h3>' + para('BBBB', 400),
      subtopics: [
        { title: '1.1.1 A', slug: 'sub-a' },
        { title: '1.1.2 B', slug: 'sub-b' },
      ],
    };
    const filler: Topic = makeTopic('2.1', ['CCCC'], 400);
    const { teaserTopics, blurredHtml } = getGatedContent([topic, filler]);

    expect(teaserTopics).toHaveLength(1);
    expect(teaserTopics[0].html).toContain('AAAA');
    expect(teaserTopics[0].html).not.toContain('BBBB');
    expect(teaserTopics[0].subtopics).toHaveLength(1);
    expect(teaserTopics[0].subtopics[0].slug).toBe('sub-a');

    expect(blurredHtml).toContain('BBBB');
    expect(blurredHtml).not.toContain('AAAA');
  });

  it('treats topics without block-level closers as single indivisible blocks', () => {
    const t1: Topic = {
      id: 'a', title: 'a', slug: 'a', subtopics: [],
      html: `<h2>a</h2><div>${'y'.repeat(200)}</div>`,
    };
    const t2: Topic = {
      id: 'b', title: 'b', slug: 'b', subtopics: [],
      html: `<h2>b</h2><div>${'z'.repeat(200)}</div>`,
    };
    const { teaserTopics, blurredHtml } = getGatedContent([t1, t2]);

    expect(teaserTopics).toHaveLength(1);
    expect(teaserTopics[0].html).toContain('y');
    expect(teaserTopics[0].html).not.toContain('z');
    // The whole second topic becomes the blurred continuation.
    expect(blurredHtml).toContain('z');
    expect(blurredHtml).not.toContain('y');
  });

  it('shows the whole single-block lecture as teaser with no blur', () => {
    const allTopics = [makeTopic('Only', ['Solo'], 10)];
    const { teaserTopics, blurredHtml } = getGatedContent(allTopics);

    expect(teaserTopics).toHaveLength(1);
    expect(teaserTopics[0].html).toContain('Solo');
    expect(blurredHtml).toBe('');
  });
});

describe('html slice helpers', () => {
  it('balanceHtml closes unclosed tags in reverse order', () => {
    expect(balanceHtml('<div><p>hi')).toBe('<div><p>hi</p></div>');
    expect(balanceHtml('<p>ok</p>')).toBe('<p>ok</p>');
    // Self-closing / void tags never get a closing tag.
    expect(balanceHtml('<p><br><img src="x.png">text')).toBe('<p><br><img src="x.png">text</p>');
  });

  it('cleanLeadingClosingTags strips stray closers from slicing', () => {
    expect(cleanLeadingClosingTags('</div><p>x</p>')).toBe('<p>x</p>');
    expect(cleanLeadingClosingTags('  </blockquote>\n<p>y</p>')).toBe('<p>y</p>');
    expect(cleanLeadingClosingTags('<p>keep</p>')).toBe('<p>keep</p>');
  });
});
