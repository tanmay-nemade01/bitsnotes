import type { Subtopic, Topic } from './topicSplitter';

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'
]);

/**
 * Balances any unclosed HTML tags in a sliced HTML string by appending
 * the matching closing tags in reverse order.
 */
export function balanceHtml(html: string): string {
  const stack: string[] = [];
  const tagRegex = /<\/?([a-zA-Z0-9]+)(?:\s+[^>]*?)?(\/?)>/g;
  let match: RegExpExecArray | null;

  while ((match = tagRegex.exec(html)) !== null) {
    const fullTag = match[0];
    const tagName = match[1].toLowerCase();
    const isSelfClosing = match[2] === '/' || VOID_TAGS.has(tagName);
    const isClosing = fullTag.startsWith('</');

    if (isSelfClosing) continue;

    if (isClosing) {
      const idx = stack.lastIndexOf(tagName);
      if (idx !== -1) {
        stack.splice(idx, 1);
      }
    } else {
      stack.push(tagName);
    }
  }

  let balanced = html;
  while (stack.length > 0) {
    balanced += `</${stack.pop()}>`;
  }
  return balanced;
}

/**
 * Strips any stray leading closing tags (e.g. `</div>`, `</blockquote>`) caused by slicing.
 */
export function cleanLeadingClosingTags(html: string): string {
  return html.replace(/^\s*(?:<\/[a-zA-Z0-9]+>\s*)+/, '');
}

export interface GatedContentResult {
  teaserTopics: Topic[];
  blurredHtml: string;
}

/* ─── Preview sizing knobs ─────────────────────────────────────────────────── */

/** Share of the full lecture body text that signed-out visitors can read. */
const PREVIEW_RATIO = 0.1;
/** Floor so very short notes still get a substantial, professional teaser. */
const MIN_PREVIEW_CHARS = 350;
/** Ceiling (relative to lecture size) so tiny notes keep most content gated. */
const MAX_PREVIEW_RATIO = 0.5;

/** Blurred snippet rendered between the readable preview and the wall card. */
const BLUR_BLOCK_LIMIT = 4;
const BLUR_CHAR_LIMIT = 600;
/** A blur snippet shorter than this is not worth rendering at all. */
const MIN_BLUR_CHARS = 80;

/** Block-level closing tags treated as safe slice boundaries. */
const BLOCK_CLOSE_TAGS = 'p|ul|ol|pre|table|blockquote';

interface ContentBlock {
  topicIndex: number;
  /** Slice offsets within `allTopics[topicIndex].html`. */
  start: number;
  end: number;
  /** Visible text length of the block (tags stripped). */
  textLen: number;
}

function textLength(html: string): number {
  return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().length;
}

/**
 * Slices one topic's html into block-level units at safe closing-tag
 * boundaries. Content without any recognizable block closer (or a trailing
 * remainder after the last one) becomes a single indivisible block.
 */
function findBlocks(topicIndex: number, html: string): ContentBlock[] {
  if (!html || html.trim().length === 0) return [];

  const blocks: ContentBlock[] = [];
  const closeRegex = new RegExp(`</(?:${BLOCK_CLOSE_TAGS})>`, 'gi');
  let start = 0;
  let m: RegExpExecArray | null;

  while ((m = closeRegex.exec(html)) !== null) {
    const end = m.index + m[0].length;
    blocks.push({ topicIndex, start, end, textLen: textLength(html.slice(start, end)) });
    start = end;
  }

  if (start < html.length) {
    blocks.push({ topicIndex, start, end: html.length, textLen: textLength(html.slice(start)) });
  }

  return blocks;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whether `html` still contains the anchor id injected for a subtopic. */
function hasAnchorId(html: string, slug: string): boolean {
  return new RegExp(`\\bid\\s*=\\s*["']${escapeRegExp(slug)}["']`).test(html);
}

/** Keeps only subtopics whose heading actually survived the slice. */
function filterSubtopics(subtopics: Subtopic[], html: string): Subtopic[] {
  if (!subtopics || subtopics.length === 0) return [];
  return subtopics.filter((st) => hasAnchorId(html, st.slug));
}

/**
 * Splits the full lecture for non-signed-in visitors into:
 *
 *  1. A readable teaser of roughly PREVIEW_RATIO (10%) of the total notes,
 *     measured across every topic — not just the first one — so the wall
 *     no longer appears after a couple of lines on long lectures.
 *  2. A short blurred preview snippet that renders directly above the
 *     sign-in wall card.
 *
 * Very short lectures get a clamped preview (at least MIN_PREVIEW_CHARS of
 * text, never more than MAX_PREVIEW_RATIO of the whole note) so there is
 * always something meaningful to read, while most content stays gated.
 */
export function getGatedContent(allTopics: Topic[]): GatedContentResult {
  if (!allTopics || allTopics.length === 0) {
    return { teaserTopics: [], blurredHtml: '' };
  }

  const blocks: ContentBlock[] = [];
  allTopics.forEach((topic, topicIndex) => {
    blocks.push(...findBlocks(topicIndex, topic.html));
  });
  if (blocks.length === 0) {
    return { teaserTopics: [], blurredHtml: '' };
  }

  const totalChars = blocks.reduce((sum, b) => sum + b.textLen, 0);
  const previewBudget = Math.min(
    Math.max(totalChars * PREVIEW_RATIO, MIN_PREVIEW_CHARS),
    totalChars * MAX_PREVIEW_RATIO,
  );

  // Readable preview: accumulate whole blocks until the budget is reached.
  let clearEnd = 0;
  let acc = 0;
  for (let i = 0; i < blocks.length; i++) {
    acc += blocks[i].textLen;
    clearEnd = i;
    if (acc >= previewBudget) break;
  }
  const lastClear = blocks[clearEnd];

  // Blurred snippet: the next few blocks right after the preview cut.
  let blurEnd = clearEnd;
  let blurAcc = 0;
  let blurCount = 0;
  for (let i = clearEnd + 1; i < blocks.length; i++) {
    blurAcc += blocks[i].textLen;
    blurCount += 1;
    blurEnd = i;
    if (blurAcc >= BLUR_CHAR_LIMIT || blurCount >= BLUR_BLOCK_LIMIT) break;
  }
  const lastBlur = blurEnd > clearEnd ? blocks[blurEnd] : null;

  // Whole topics that fit entirely inside the preview stay untouched; the
  // straddling topic is included up to the cut and rebalanced.
  const teaserTopics: Topic[] = [];
  for (let ti = 0; ti <= lastClear.topicIndex; ti++) {
    const topic = allTopics[ti];
    if (ti < lastClear.topicIndex) {
      teaserTopics.push(topic);
      continue;
    }
    const sliced = topic.html.slice(0, lastClear.end);
    teaserTopics.push({
      ...topic,
      html: balanceHtml(sliced),
      subtopics: filterSubtopics(topic.subtopics, sliced),
    });
  }

  // Blur html continues from the exact preview cut, possibly across topics.
  let blurredHtml = '';
  if (lastBlur) {
    let raw = '';
    for (let ti = lastClear.topicIndex; ti <= lastBlur.topicIndex; ti++) {
      const topic = allTopics[ti];
      const from = ti === lastClear.topicIndex ? lastClear.end : 0;
      const to = ti === lastBlur.topicIndex ? lastBlur.end : topic.html.length;
      raw += topic.html.slice(from, to);
    }
    blurredHtml = balanceHtml(cleanLeadingClosingTags(raw));
    if (textLength(blurredHtml) < MIN_BLUR_CHARS) {
      blurredHtml = '';
    }
  }

  return { teaserTopics, blurredHtml };
}
