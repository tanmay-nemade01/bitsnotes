import { renderMathInline } from './mathRender';

/**
 * Revision sheets — the exam-hall line of content.
 *
 * A revision sheet is deliberately NOT a summary of the teaching notes. It is a
 * fact sheet: definitions, thresholds, formulas, classifications, comparisons
 * and traps, stripped of hooks, narratives, derivations and worked examples.
 *
 * Stored as a companion `<notes>_revision.json` next to each lecture, or as a
 * `revision` object inside the embedded lecture metadata.
 */

export interface RevisionTable {
  columns: string[];
  rows: string[][];
}

export interface RevisionCheck {
  q: string;
  a: string;
}

export interface RevisionItem {
  /** Section title the facts belong to, e.g. "1.3 The Pairing Strategy". */
  topic: string;
  /** 1 = must know before the exam; 2 = read if there is time. */
  tier: 1 | 2;
  /** Atomic, fact-only bullets. Target <= 20 words each. */
  facts: string[];
  /** Optional display formulas (LaTeX with single-backslash delimiters). */
  formulas?: string[];
  /** Optional compact comparison/classification table. */
  table?: RevisionTable;
  /** Optional trap stated in the notes. */
  pitfall?: string;
  /** Optional "if asked X, write Y" exam trigger. */
  trigger?: string;
  /** Optional one-question active recall prompt. */
  check?: RevisionCheck;
}

export interface RevisionSheet {
  version: number;
  subject?: string;
  lecture?: string;
  title?: string;
  /** Estimated reading time in minutes (computed when absent). */
  timeMinutes?: number;
  /** Three bullets: "if you remember nothing else". */
  tldr: string[];
  items: RevisionItem[];
}

export interface SubjectRevisionBundle {
  version: number;
  subject: string;
  generatedAt?: string;
  sheets: Record<string, RevisionSheet>;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(asString).filter(Boolean);
}

function normalizeTier(value: unknown): 1 | 2 {
  return value === 2 || value === '2' ? 2 : 1;
}

function parseTable(raw: any): RevisionTable | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const columns = asStringList(raw.columns);
  const rows = Array.isArray(raw.rows)
    ? raw.rows.map(asStringList).filter((row: string[]) => row.length > 0)
    : [];
  if (columns.length < 2 || rows.length === 0) return undefined;
  // Keep rows rectangular so the renderer never emits ragged tables.
  const width = columns.length;
  return {
    columns,
    rows: rows.map((row: string[]) => {
      const next = row.slice(0, width);
      while (next.length < width) next.push('');
      return next;
    }),
  };
}

function parseCheck(raw: any): RevisionCheck | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const q = asString(raw.q);
  const a = asString(raw.a);
  return q && a ? { q, a } : undefined;
}

function parseItem(raw: any): RevisionItem | null {
  if (!raw || typeof raw !== 'object') return null;

  const topic = asString(raw.topic);
  const facts = asStringList(raw.facts);
  if (!topic || facts.length === 0) return null;

  const item: RevisionItem = {
    topic,
    tier: normalizeTier(raw.tier),
    facts: facts.slice(0, 10),
  };

  const formulas = asStringList(raw.formulas);
  if (formulas.length) item.formulas = formulas.slice(0, 4);

  const table = parseTable(raw.table);
  if (table) item.table = table;

  const pitfall = asString(raw.pitfall);
  if (pitfall) item.pitfall = pitfall;

  const trigger = asString(raw.trigger);
  if (trigger) item.trigger = trigger;

  const check = parseCheck(raw.check);
  if (check) item.check = check;

  return item;
}

/**
 * Validate and normalize a revision sheet from disk/R2.
 * Returns null when the payload is not a usable revision sheet.
 */
export function parseRevisionSheet(raw: unknown): RevisionSheet | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as any;

  const items = Array.isArray(data.items)
    ? data.items.map(parseItem).filter((item: RevisionItem | null): item is RevisionItem => Boolean(item))
    : [];

  if (items.length === 0) return null;

  const tldr = asStringList(data.tldr);
  const fallbackTldr = items[0]?.facts.slice(0, 3) ?? [];

  const sheet: RevisionSheet = {
    version: typeof data.version === 'number' ? data.version : 1,
    subject: asString(data.subject) || undefined,
    lecture: asString(data.lecture) || undefined,
    title: asString(data.title) || undefined,
    tldr: (tldr.length ? tldr : fallbackTldr).slice(0, 5),
    items,
  };

  const words = revisionWordCount(sheet);
  sheet.timeMinutes =
    typeof data.timeMinutes === 'number' && data.timeMinutes > 0
      ? Math.round(data.timeMinutes)
      : Math.max(2, Math.round(words / 120));

  return sheet;
}

export function revisionWordCount(sheet: RevisionSheet): number {
  const parts: string[] = [...sheet.tldr];
  for (const item of sheet.items) {
    parts.push(item.topic, ...item.facts);
    if (item.pitfall) parts.push(item.pitfall);
    if (item.trigger) parts.push(item.trigger);
    if (item.check) parts.push(item.check.q, item.check.a);
    if (item.table) {
      parts.push(...item.table.columns, ...item.table.rows.flat());
    }
    if (item.formulas) parts.push(...item.formulas);
  }
  return parts.join(' ').split(/\s+/).filter(Boolean).length;
}

export function estimateRevisionMinutes(sheet: RevisionSheet): number {
  return sheet.timeMinutes && sheet.timeMinutes > 0
    ? sheet.timeMinutes
    : Math.max(2, Math.round(revisionWordCount(sheet) / 120));
}

export function revisionFactCount(sheet: RevisionSheet): number {
  return sheet.items.reduce((total, item) => total + item.facts.length, 0);
}

// ─── Safe rendering ─────────────────────────────────────────────────────────
// Revision strings come from authored JSON. Escape everything outside math so
// a malformed sheet can never inject markup, while LaTeX still renders.

const MATH_SPLIT_RE = /(\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|\$\$[\s\S]*?\$\$|\$[^$\n]+\$)/g;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Render one revision string: escape HTML outside math, then render LaTeX. */
export function renderRevisionText(text: string): string {
  if (!text) return '';
  const escaped = text
    .split(MATH_SPLIT_RE)
    .map((part, index) => (index % 2 === 1 ? part : escapeHtml(part)))
    .join('');
  return renderMathInline(escaped);
}

/** Render a pure-LaTeX formula string (no HTML escaping of math operators). */
export function renderRevisionFormula(formula: string): string {
  if (!formula) return '';
  return renderMathInline(formula);
}
