import { describe, expect, it } from 'vitest';
import {
  estimateRevisionMinutes,
  parseRevisionSheet,
  renderRevisionText,
  revisionWordCount,
} from '../src/utils/revision';

const base = {
  version: 1,
  subject: 'Data Structures and Algorithms',
  lecture: 'DSA_Lecture_1_notes',
  title: 'Lecture 01 · Example',
  timeMinutes: 3,
  tldr: ['First fact.', 'Second fact.', 'Third fact.'],
  items: [
    {
      topic: '1.1 Model',
      tier: 1,
      facts: ['A move removes x in 1..3.', 'State is the remaining count.'],
    },
    {
      topic: '1.2 Pairing',
      tier: 2,
      facts: ['Reply with 4 − x.'],
      formulas: ['\\[ x_{reply} = 4 - x \\]'],
      table: { columns: ['x', 'reply'], rows: [['1', '3'], ['2', '2'], ['3']] },
      check: { q: 'Opponent takes 2?', a: 'Take 2.' },
    },
  ],
};

describe('parseRevisionSheet', () => {
  it('normalizes a valid sheet', () => {
    const sheet = parseRevisionSheet(base);
    expect(sheet).not.toBeNull();
    expect(sheet!.items).toHaveLength(2);
    expect(sheet!.items[1].tier).toBe(2);
    expect(sheet!.items[1].check).toEqual({ q: 'Opponent takes 2?', a: 'Take 2.' });
    // Ragged table rows are padded to the column count.
    expect(sheet!.items[1].table!.rows[2]).toEqual(['3', '']);
  });

  it('rejects a sheet with no usable items', () => {
    expect(parseRevisionSheet({ ...base, items: [] })).toBeNull();
    expect(parseRevisionSheet({ ...base, items: [{ topic: 'x', facts: [] }] })).toBeNull();
    expect(parseRevisionSheet(null)).toBeNull();
  });

  it('derives a TL;DR and time estimate when missing', () => {
    const sheet = parseRevisionSheet({
      ...base,
      tldr: undefined,
      timeMinutes: undefined,
    });
    expect(sheet!.tldr).toEqual(['A move removes x in 1..3.', 'State is the remaining count.']);
    expect(estimateRevisionMinutes(sheet!)).toBeGreaterThanOrEqual(2);
  });
});

describe('revision helpers', () => {
  it('counts words across all fields', () => {
    const sheet = parseRevisionSheet(base)!;
    expect(revisionWordCount(sheet)).toBeGreaterThan(20);
  });

  it('escapes HTML outside math but still renders formulas', () => {
    const rendered = renderRevisionText('Use <script>alert(1)</script> and \\(x < y\\).');
    expect(rendered).not.toContain('<script>');
    expect(rendered).toContain('&lt;script&gt;');
    expect(rendered).toContain('katex');
  });
});
