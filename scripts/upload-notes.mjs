import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { renderMathInHtml, containsMath } from '../src/utils/mathRender.ts';

const BUCKET_NAME = 'bitsnotes';
const NOTES_DIR = path.join(process.cwd(), 'src/content/notes');
const CACHE_FILE = path.join(process.cwd(), '.notes-upload-cache.json');
const STAGING_DIR = path.join(process.cwd(), '.notes-staging');
const WRANGLER_BIN = path.join(process.cwd(), 'node_modules', 'wrangler', 'bin', 'wrangler.js');

const DEFAULT_CONCURRENCY = 30;
const BULK_CHUNK_SIZE = 200; // Commit cache after every <=200 files so large syncs are resumable
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_BUDGET = 1050; // Safety margin under Cloudflare's 1,200 req / 5 min API limit
const MAX_CHUNK_RETRIES = 2;

// Colors for console output
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const BOLD = '\x1b[1m';
const RESET = '\x1b[0m';

const ARGS = process.argv.slice(2);
const FORCE_UPLOAD = ARGS.includes('--force') || ARGS.includes('-f');
const DRY_RUN = ARGS.includes('--dry-run');

function parseConcurrency() {
  let raw = process.env.UPLOAD_CONCURRENCY;
  for (let i = 0; i < ARGS.length; i++) {
    const arg = ARGS[i];
    if (arg === '--concurrency') {
      raw = ARGS[i + 1];
      break;
    }
    if (arg.startsWith('--concurrency=')) {
      raw = arg.slice('--concurrency='.length);
      break;
    }
  }
  if (raw === undefined) return DEFAULT_CONCURRENCY;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    console.error(`${RED}Invalid --concurrency value "${raw}". Expected a positive integer >= 1.${RESET}`);
    process.exit(1);
  }
  return parsed;
}

const CONCURRENCY = parseConcurrency();

if (FORCE_UPLOAD) {
  console.log(`${YELLOW}Force mode enabled: Bypassing cache checks for all files.${RESET}\n`);
}
if (DRY_RUN) {
  console.log(`${YELLOW}Dry-run mode enabled: No files will be written to disk or uploaded to R2.${RESET}\n`);
}

// ─── Cache & MD5 Helpers ──────────────────────────────────────────────────────

const TEXT_HASH_EXTENSIONS = new Set(['.html', '.htm', '.json', '.css', '.js', '.mjs', '.svg', '.txt', '.md']);

let uploadCache = {};
let cacheMigrated = false;
if (fs.existsSync(CACHE_FILE)) {
  try {
    uploadCache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
  } catch {
    console.warn(`${YELLOW}Warning: Could not parse .notes-upload-cache.json. Starting fresh sync.${RESET}`);
  }
}

function getRawFileMd5(filePath) {
  try {
    const content = fs.readFileSync(filePath);
    return crypto.createHash('md5').update(content).digest('hex');
  } catch {
    return '';
  }
}

function getFileMd5(filePath) {
  try {
    const ext = path.extname(filePath).toLowerCase();
    if (TEXT_HASH_EXTENSIONS.has(ext)) {
      const normalized = fs.readFileSync(filePath, 'utf-8').replace(/\r\n/g, '\n');
      return crypto.createHash('md5').update(normalized, 'utf-8').digest('hex');
    }
    return getRawFileMd5(filePath);
  } catch {
    return '';
  }
}

function saveCache() {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(uploadCache, null, 2), 'utf-8');
  } catch (err) {
    console.error(`${RED}Warning: Failed to save upload cache file: ${err.message}${RESET}`);
  }
}

function getCachedHash(key) {
  // Exact key only. A case-insensitive hit means the R2 object lives under a
  // different key than the manifest will request — still upload the new key.
  return uploadCache[key];
}

function updateCacheEntry(key, hash) {
  const lowerKey = key.toLowerCase();
  for (const existingKey of Object.keys(uploadCache)) {
    if (existingKey.toLowerCase() === lowerKey && existingKey !== key) {
      delete uploadCache[existingKey];
    }
  }
  uploadCache[key] = hash;
}

function isCacheHit(remoteKey, normalizedHash, filePath) {
  if (FORCE_UPLOAD) return false;
  const cached = getCachedHash(remoteKey);
  if (!cached) return false;
  if (cached === normalizedHash) return true;

  if (filePath && TEXT_HASH_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
    const rawHash = getRawFileMd5(filePath);
    if (cached === rawHash) {
      updateCacheEntry(remoteKey, normalizedHash);
      cacheMigrated = true;
      return true;
    }
  }
  return false;
}

// ─── Metadata Helpers ────────────────────────────────────────────────────────

function extractEmbeddedMetadata(htmlContent) {
  const match = htmlContent.match(
    /<script\s+[^>]*id=["']lecture-metadata["'][^>]*>([\s\S]*?)<\/script>/i
  );
  if (!match) return null;
  try {
    return JSON.parse(match[1].trim());
  } catch {
    return null;
  }
}

function getFallbackMetadata(lectureName, subjectName) {
  let subject = subjectName || 'General Course Notes';
  let displayTitle = lectureName;
  
  const parts = lectureName.split(' - ');
  if (parts.length >= 2) {
    subject = parts[0].trim();
    displayTitle = parts.slice(1).join(' - ').trim();
  }

  let readableTitle = displayTitle;
  if (/^lecture[\s_-]*\d+$/i.test(displayTitle)) {
    const num = displayTitle.match(/\d+/)?.[0];
    readableTitle = `Lecture ${num}`;
  } else {
    readableTitle = displayTitle.charAt(0).toUpperCase() + displayTitle.slice(1);
  }

  const formattedDate = new Date().toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  });

  return {
    title: readableTitle,
    subject: subject,
    gradeLevel: 'High School / Undergraduate',
    datePublished: formattedDate,
    targetAudience: `Students studying ${readableTitle} under the ${subject} curriculum.`,
    summary: `This comprehensive study guide covers the essential concepts, equations, and methodologies presented in the ${subject} document '${readableTitle}'.`,
    keyConcepts: [
      `Understand the key definitions, terminology, and course context of ${subject}.`,
      `Analyze the core mechanisms, models, and equations introduced in the ${readableTitle} notes.`,
    ],
    sections: [
      {
        title: 'Section 1: Foundations and Background',
        pages: 'Pages 1-2',
        description: `Overview of basic ${subject} concepts and terminology.`
      }
    ],
    quiz: [],
    pageTranscripts: []
  };
}

function cleanHtmlText(html) {
  let text = html.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ');
  text = text.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ');
  text = text.replace(/<head[^>]*>[\s\S]*?<\/head>/gi, ' ');
  text = text.replace(/<iframe[^>]*>[\s\S]*?<\/iframe>/gi, ' ');
  text = text.replace(/<svg[^>]*>[\s\S]*?<\/svg>/gi, ' ');
  text = text.replace(/<[^>]*>/g, ' ');
  text = text
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  return text.replace(/\s+/g, ' ').trim();
}

// ─── Catalog normalization (mirrors src/utils/lectureDisplay.ts) ────────────
// Kept in sync with the TS helper so the production manifest carries the same
// fields as the dev manifest. Lecture numbers are NEVER derived from an index.

const RESOURCE_KIND_PATTERNS = [
  [/solved/i, 'solved-paper'],
  [/one[_\s-]?sheet/i, 'one-sheet'],
  [/worksheet/i, 'worksheet'],
  [/question[_\s-]?bank/i, 'question-bank'],
  [/concept[_\s-]?map/i, 'concept-map'],
  [/race[_\s-]?card/i, 'race-card'],
];

function detectResourceKind(folderName, metadata) {
  if (metadata && metadata.resourceKind) return metadata.resourceKind;
  for (const [re, kind] of RESOURCE_KIND_PATTERNS) {
    if (re.test(folderName)) return kind;
  }
  return 'lecture';
}

function parseFolderLectureNumbers(folderName) {
  const range =
    folderName.match(/(\d+)[_\s-]*and[_\s-]*(\d+)/i) ??
    folderName.match(/(\d+)\s*[–-]\s*(\d+)/);
  if (range) return { start: parseInt(range[1], 10), end: parseInt(range[2], 10) };
  const single = folderName.match(/lecture[_\s-]*(\d+)/i);
  if (single) return { start: parseInt(single[1], 10) };
  return {};
}

function pad2(n) { return n.toString().padStart(2, '0'); }

function deriveTopicTitle(folderName, metadata) {
  if (metadata && metadata.topicTitle) return metadata.topicTitle;
  if (metadata && metadata.title) return metadata.title;
  let t = folderName;
  t = t.replace(/^[A-Za-z]{2,5}[_\s-]+/, '');
  t = t.replace(/lecture[_\s-]*\d+(?:[_\s-]*and[_\s-]*\d+)?/i, '');
  t = t.replace(/[_\s-]*(notes?|solved|regular|midsem|one[_\s-]?sheet|worksheet|question[_\s-]?bank|concept[_\s-]?map|race[_\s-]?card)\b/gi, '');
  t = t.replace(/[_\s-]+/g, ' ').trim();
  if (t.length > 0) t = t.charAt(0).toUpperCase() + t.slice(1);
  return t;
}

function formatLectureLabel({ lectureNumber, lectureNumberEnd, topicTitle, resourceKind }) {
  const isLecture = resourceKind === 'lecture' || resourceKind === undefined;
  let prefix;
  if (isLecture) {
    if (lectureNumber != null && lectureNumberEnd != null) {
      prefix = `Lectures ${pad2(lectureNumber)}–${pad2(lectureNumberEnd)}`;
    } else if (lectureNumber != null) {
      prefix = `Lecture ${pad2(lectureNumber)}`;
    } else {
      prefix = '';
    }
  } else {
    const labels = {
      'solved-paper': 'Solved Paper',
      'one-sheet': 'One Sheet',
      'worksheet': 'Worksheet',
      'question-bank': 'Question Bank',
      'concept-map': 'Concept Map',
      'race-card': 'Race Card',
    };
    prefix = labels[resourceKind] || 'Resource';
  }
  if (topicTitle) return prefix ? `${prefix} · ${topicTitle}` : topicTitle;
  return prefix;
}

function slugify(text) {
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')           // Replace spaces with -
    .replace(/[^\w\-]+/g, '')       // Remove all non-word chars except -
    .replace(/\-\-+/g, '-')         // Replace multiple - with single -
    .replace(/^-+/, '')             // Trim - from start
    .replace(/-+$/, '');            // Trim - from end
}

function extractCanonicalSlug(htmlContent) {
  if (!htmlContent) return null;
  const match = htmlContent.match(/<link\s+[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["']/i) ||
                htmlContent.match(/<link\s+[^>]*href=["']([^"']+)["'][^>]*rel=["']canonical["']/i);
  if (!match) return null;
  const urlStr = match[1].trim();
  try {
    const urlObj = new URL(urlStr);
    const parts = urlObj.pathname.split('/').filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  } catch {
    const parts = urlStr.split('/').filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return null;
}

function normalizeCatalogEntry({ folderName, fileName, name, metadata, htmlContent, hasRevision }) {
  const resourceKind = detectResourceKind(folderName, metadata);
  const scope = (metadata && metadata.scope) || (resourceKind === 'lecture' ? 'lecture' : 'subject');
  const folderNums = parseFolderLectureNumbers(folderName);
  const lectureNumber = (metadata && metadata.lectureNumber) ?? folderNums.start;
  const lectureNumberEnd = (metadata && metadata.lectureNumberEnd) ?? folderNums.end;
  const topicTitle = deriveTopicTitle(folderName, metadata);
  const metadataSource = (metadata && metadata.metadataSource) || 'fallback';
  const authored = metadataSource !== 'fallback';
  const authoredQuizCount = authored ? (metadata && metadata.quiz ? metadata.quiz.length : 0) : 0;

  const availableModes = (metadata && metadata.availableModes) || (() => {
    const modes = ['notes', 'study-guide'];
    if (!authored) return modes;
    if (metadata && metadata.examRevisionNotes && metadata.examRevisionNotes.length > 0) modes.push('exam-revision');
    if (metadata && metadata.quiz && metadata.quiz.length > 0) modes.push('quiz');
    if (resourceKind !== 'lecture' && !modes.includes('exam-revision')) modes.push('exam-revision');
    return modes;
  })();

  const sortOrder = (metadata && metadata.sortOrder) != null
    ? metadata.sortOrder
    : (resourceKind === 'lecture' ? (lectureNumber != null ? lectureNumber : 999) : 1000);

  const displayTitle = formatLectureLabel({ lectureNumber, lectureNumberEnd, topicTitle, resourceKind });

  const canonicalSlug = extractCanonicalSlug(htmlContent);
  const slug = (metadata && metadata.slug) || canonicalSlug || slugify(topicTitle) || slugify(folderName);

  return {
    name,
    folderName,
    fileName,
    topicTitle,
    displayTitle,
    slug,
    lectureNumber,
    lectureNumberEnd,
    resourceKind,
    availableModes,
    scope,
    sortOrder,
    shortDescription: metadata && metadata.shortDescription,
    topics: metadata && metadata.topics,
    metadataSource,
    authoredQuizCount,
    hasRevision: Boolean(hasRevision) || Boolean(metadata && metadata.revision),
    datePublished: metadata && metadata.datePublished,
    noindex: Boolean(metadata && metadata.noindex),
  };
}

function deduplicateSubjectSlugs(entries) {
  const seen = new Set();
  return entries.map((entry) => {
    if (!seen.has(entry.slug)) {
      seen.add(entry.slug);
      return entry;
    }

    const baseCandidate =
      entry.lectureNumber != null
        ? `${entry.slug}-lecture-${entry.lectureNumber}`
        : `${entry.slug}-${slugify(entry.folderName)}`;

    let candidate = baseCandidate;
    let suffix = 2;
    while (seen.has(candidate)) {
      candidate = `${baseCandidate}-${suffix}`;
      suffix++;
    }

    seen.add(candidate);
    return { ...entry, slug: candidate };
  });
}

function autoFixCanonicalAndOgUrls(htmlContent, expectedUrl) {
  let updated = htmlContent;

  const canonicalUrlMatch = updated.match(/<link\s+rel=["']canonical["']\s+href=["']([^"']+)["']/i) ||
                            updated.match(/<link\s+href=["']([^"']+)["']\s+rel=["']canonical["']/i);
  const canonicalUrl = canonicalUrlMatch ? canonicalUrlMatch[1] : null;

  const ogUrlValMatch = updated.match(/<meta\s+property=["']og:url["']\s+content=["']([^"']+)["']/i) ||
                        updated.match(/<meta\s+content=["']([^"']+)["']\s+property=["']og:url["']/i);
  const ogUrl = ogUrlValMatch ? ogUrlValMatch[1] : null;

  if (canonicalUrl === expectedUrl && ogUrl === expectedUrl) {
    return { updated, fixed: false };
  }

  const canonicalTagMatch = updated.match(/<link\s+[^>]*rel=["']canonical["'][^>]*>/i) ||
                            updated.match(/<link\s+[^>]*href=["'][^"']+["']\s+rel=["']canonical["'][^>]*>/i);

  if (canonicalTagMatch) {
    updated = updated.replace(
      canonicalTagMatch[0],
      `<link rel="canonical" href="${expectedUrl}">`
    );
  } else if (updated.includes('</head>')) {
    updated = updated.replace('</head>', `  <link rel="canonical" href="${expectedUrl}">\n</head>`);
  }

  const ogUrlTagMatch = updated.match(/<meta\s+[^>]*property=["']og:url["'][^>]*>/i) ||
                        updated.match(/<meta\s+[^>]*content=["'][^"']+["']\s+property=["']og:url["'][^>]*>/i);

  if (ogUrlTagMatch) {
    updated = updated.replace(
      ogUrlTagMatch[0],
      `<meta property="og:url" content="${expectedUrl}">`
    );
  } else if (updated.includes('</head>')) {
    updated = updated.replace('</head>', `  <meta property="og:url" content="${expectedUrl}">\n</head>`);
  }

  return { updated, fixed: true };
}

// ─── Main Scanning ──────────────────────────────────────────────────────────

const subjects = [];
const searchIndex = [];
const uploadQueue = []; // Array of { localPath, remoteKey, contentType, hash }
let skippedCount = 0;

const subjectFolders = fs.readdirSync(NOTES_DIR, { withFileTypes: true })
  .filter(dirent => dirent.isDirectory() && !dirent.name.startsWith('_') && !dirent.name.startsWith('.'))
  .map(dirent => dirent.name);

let totalLectures = 0;

for (const subjectName of subjectFolders) {
  const subjectPath = path.join(NOTES_DIR, subjectName);

  // Read subject.json if present; auto-create starter template if missing
  const subjectJsonPath = path.join(subjectPath, 'subject.json');
  let subjectMeta = null;
  if (fs.existsSync(subjectJsonPath)) {
    try {
      subjectMeta = JSON.parse(fs.readFileSync(subjectJsonPath, 'utf-8'));
    } catch (err) {
      console.warn(`${YELLOW}Warning: Failed to parse ${subjectJsonPath}: ${err.message}${RESET}`);
    }
  }

  if (!subjectMeta) {
    const autoShort = subjectName.split(/\s+/).map(w => w[0]).join('').toUpperCase();
    subjectMeta = {
      name: subjectName,
      shortName: autoShort,
      code: autoShort,
      description: `Lecture notes and study resources for ${subjectName}.`,
      order: 999,
      semester: null,
    };
    if (!DRY_RUN) {
      try {
        fs.writeFileSync(subjectJsonPath, JSON.stringify(subjectMeta, null, 2) + '\n', 'utf-8');
        console.log(`${GREEN}Created template ${subjectJsonPath}. Update semester/description if needed.${RESET}`);
      } catch { /* ignore write failure */ }
    }
  }

  // Queue subject.json for upload to R2 if changed
  if (fs.existsSync(subjectJsonPath)) {
    const subjectJsonHash = getFileMd5(subjectJsonPath);
    const remoteSubjectJsonKey = `notes/${subjectName}/subject.json`;
    if (!isCacheHit(remoteSubjectJsonKey, subjectJsonHash, subjectJsonPath)) {
      uploadQueue.push({
        localPath: subjectJsonPath,
        remoteKey: remoteSubjectJsonKey,
        contentType: 'application/json',
        hash: subjectJsonHash,
      });
    } else {
      skippedCount++;
    }
  }

  const lectureFolders = fs.readdirSync(subjectPath, { withFileTypes: true })
    .filter(dirent => dirent.isDirectory())
    .map(dirent => dirent.name);

  const rawLectures = [];
  const revisionSheets = {};

  for (const lectureFolder of lectureFolders) {
    const lecturePath = path.join(subjectPath, lectureFolder);
    const files = fs.readdirSync(lecturePath);
    
    // Find HTML file (prefer enhanced HTML if present)
    const htmlFile = files.find(f => f.endsWith('_notes_enhanced.html')) || files.find(f => f.endsWith('.html'));
    if (!htmlFile) {
      console.warn(`${YELLOW}Warning: No HTML file found in ${subjectName}/${lectureFolder}${RESET}`);
      continue;
    }

    const htmlPath = path.join(lecturePath, htmlFile);
    const currentHtmlContent = fs.readFileSync(htmlPath, 'utf-8');
    const fileName = htmlFile.replace(/\.html?$/i, '');
    const defaultDisplayName = fileName.replace(/_/g, ' ');

    // Find companion JSON or extract embedded metadata
    let metadata = null;
    const jsonFile = files.find(
      f => f.endsWith('.json')
        && !f.endsWith('_enhancement_audit.json')
        && !f.endsWith('_revision.json')
    );
    if (jsonFile) {
      try {
        metadata = JSON.parse(fs.readFileSync(path.join(lecturePath, jsonFile), 'utf-8'));
      } catch (err) {
        console.error(`${RED}Error parsing JSON metadata in ${subjectName}/${lectureFolder}: ${err.message}${RESET}`);
      }
    }
    
    if (!metadata) {
      metadata = extractEmbeddedMetadata(currentHtmlContent);
    }
    if (!metadata) {
      metadata = getFallbackMetadata(defaultDisplayName, subjectName);
    }

    const displayName = defaultDisplayName;

    // Normalize into a catalog entry (carries display title, lecture number,
    // resource kind, authored quiz count, etc.) so the manifest can render the
    // catalog without fetching lecture HTML.
    const catalogEntry = normalizeCatalogEntry({
      subject: subjectName,
      folderName: lectureFolder,
      fileName: fileName,
      name: displayName,
      metadata: metadata,
      hasRevision: files.some(f => f.endsWith('_revision.json')),
    });

    rawLectures.push({
      ...catalogEntry,
      metadata,
      _scan: {
        lectureFolder,
        lecturePath,
        files,
        htmlFile,
        htmlPath,
        currentHtmlContent,
        fileName,
        defaultDisplayName,
        jsonFile,
      },
    });
  }

  // Sort by stable sortOrder first, then deduplicate slugs so canonical URLs
  // and manifest entries never collide within the same subject.
  rawLectures.sort((a, b) => {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return a.displayTitle.localeCompare(b.displayTitle);
  });

  const deduplicatedLectures = deduplicateSubjectSlugs(rawLectures);
  const lecturesList = [];

  for (const item of deduplicatedLectures) {
    const { _scan, ...catalogEntryWithMeta } = item;
    const { metadata, ...catalogEntry } = catalogEntryWithMeta;
    const {
      lectureFolder,
      lecturePath,
      files,
      htmlFile,
      htmlPath,
      fileName,
      defaultDisplayName,
      jsonFile,
    } = _scan;
    let currentHtmlContent = _scan.currentHtmlContent;

    // Auto-fix canonical URL & og:url in HTML content if missing or mismatched
    const subjectSlug = slugify(subjectName);
    const expectedUrl = `https://bitsnotes.com/view/${subjectSlug}/${catalogEntry.slug}`;
    const { updated: fixedHtml, fixed } = autoFixCanonicalAndOgUrls(currentHtmlContent, expectedUrl);
    if (fixed) {
      if (DRY_RUN) {
        console.log(`${YELLOW}[Dry run] Would auto-fix canonical/og:url in ${subjectName}/${lectureFolder}/${htmlFile}${RESET}`);
      } else {
        console.log(`${YELLOW}Auto-fixed canonical/og:url in ${subjectName}/${lectureFolder}/${htmlFile}${RESET}`);
        fs.writeFileSync(htmlPath, fixedHtml, 'utf-8');
      }
      currentHtmlContent = fixedHtml;
    }

    // Retain the raw metadata so getLectureContent() can return it to the
    // viewer (scope, resourceKind, topicTitle, summary, quiz, etc.).
    lecturesList.push({ ...catalogEntry, metadata });

    totalLectures++;

    // Add HTML note to upload queue ONLY if it changed or was fixed
    const htmlHash = getFileMd5(htmlPath);
    const remoteHtmlKey = `notes/${subjectName}/${lectureFolder}/${htmlFile}`;
    if (fixed || !isCacheHit(remoteHtmlKey, htmlHash, htmlPath)) {
      let uploadLocalPath = htmlPath;
      if (containsMath(currentHtmlContent) && !currentHtmlContent.includes('class="katex"')) {
        const renderedHtml = renderMathInHtml(currentHtmlContent);
        const stageFolder = path.join(STAGING_DIR, subjectName, lectureFolder);
        fs.mkdirSync(stageFolder, { recursive: true });
        uploadLocalPath = path.join(stageFolder, htmlFile);
        fs.writeFileSync(uploadLocalPath, renderedHtml, 'utf-8');
      }

      uploadQueue.push({
        localPath: uploadLocalPath,
        remoteKey: remoteHtmlKey,
        contentType: 'text/html',
        hash: htmlHash
      });
    } else {
      skippedCount++;
    }

    // Add JSON metadata to upload queue ONLY if it changed
    if (jsonFile) {
      const jsonPath = path.join(lecturePath, jsonFile);
      const jsonHash = getFileMd5(jsonPath);
      const remoteJsonKey = `notes/${subjectName}/${lectureFolder}/${jsonFile}`;
      if (!isCacheHit(remoteJsonKey, jsonHash, jsonPath)) {
        uploadQueue.push({
          localPath: jsonPath,
          remoteKey: remoteJsonKey,
          contentType: 'application/json',
          hash: jsonHash
        });
      } else {
        skippedCount++;
      }
    }

    // Revision sheet companion — the exam-hall line of content.
    const revisionFile = files.find(f => f.endsWith('_revision.json'));
    if (revisionFile) {
      const revisionPath = path.join(lecturePath, revisionFile);
      try {
        const revisionSheet = JSON.parse(fs.readFileSync(revisionPath, 'utf-8'));
        if (revisionSheet && Array.isArray(revisionSheet.items) && revisionSheet.items.length > 0) {
          revisionSheets[lectureFolder] = revisionSheet;
          const revisionHash = getFileMd5(revisionPath);
          const remoteRevisionKey = `revision/${subjectName}/${lectureFolder}.json`;
          if (!isCacheHit(remoteRevisionKey, revisionHash, revisionPath)) {
            uploadQueue.push({
              localPath: revisionPath,
              remoteKey: remoteRevisionKey,
              contentType: 'application/json',
              hash: revisionHash
            });
          } else {
            skippedCount++;
          }
        } else {
          console.warn(`${YELLOW}Warning: ${revisionFile} has no revision items in ${subjectName}/${lectureFolder}${RESET}`);
        }
      } catch (err) {
        console.error(`${RED}Error parsing ${revisionFile} in ${subjectName}/${lectureFolder}: ${err.message}${RESET}`);
      }
    }

    // Add companion CSS files (e.g. per-lecture enhancements CSS) to upload queue
    const cssFiles = files.filter(f => f.endsWith('.css'));
    for (const cssFile of cssFiles) {
      const cssPath = path.join(lecturePath, cssFile);
      const cssHash = getFileMd5(cssPath);
      const remoteCssKey = `notes/${subjectName}/${lectureFolder}/${cssFile}`;
      if (!isCacheHit(remoteCssKey, cssHash, cssPath)) {
        uploadQueue.push({
          localPath: cssPath,
          remoteKey: remoteCssKey,
          contentType: 'text/css',
          hash: cssHash
        });
      } else {
        skippedCount++;
      }
    }

    // Add companion JS files (e.g. per-lecture enhancements JS) to upload queue
    const jsFiles = files.filter(f => f.endsWith('.js'));
    for (const jsFile of jsFiles) {
      const jsPath = path.join(lecturePath, jsFile);
      const jsHash = getFileMd5(jsPath);
      const remoteJsKey = `notes/${subjectName}/${lectureFolder}/${jsFile}`;
      if (!isCacheHit(remoteJsKey, jsHash, jsPath)) {
        uploadQueue.push({
          localPath: jsPath,
          remoteKey: remoteJsKey,
          contentType: 'application/javascript',
          hash: jsHash
        });
      } else {
        skippedCount++;
      }
    }

    // Add generic companion assets (images, graphics, sub-components) to upload queue
    const mediaExtensions = ['.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif'];
    const mediaFiles = files.filter(f => mediaExtensions.some(ext => f.toLowerCase().endsWith(ext)));
    for (const mediaFile of mediaFiles) {
      const mediaPath = path.join(lecturePath, mediaFile);
      const mediaHash = getFileMd5(mediaPath);
      const remoteMediaKey = `notes/${subjectName}/${lectureFolder}/${mediaFile}`;
      let cType = 'application/octet-stream';
      if (mediaFile.toLowerCase().endsWith('.svg')) cType = 'image/svg+xml';
      else if (mediaFile.toLowerCase().endsWith('.png')) cType = 'image/png';
      else if (mediaFile.toLowerCase().endsWith('.jpg') || mediaFile.toLowerCase().endsWith('.jpeg')) cType = 'image/jpeg';
      else if (mediaFile.toLowerCase().endsWith('.webp')) cType = 'image/webp';
      else if (mediaFile.toLowerCase().endsWith('.gif')) cType = 'image/gif';

      if (!isCacheHit(remoteMediaKey, mediaHash, mediaPath)) {
        uploadQueue.push({
          localPath: mediaPath,
          remoteKey: remoteMediaKey,
          contentType: cType,
          hash: mediaHash
        });
      } else {
        skippedCount++;
      }
    }

    // Add to search index — store compact metadata & headings for fast client-side search.
    const parts = [];
    if (catalogEntry.topicTitle) parts.push(catalogEntry.topicTitle);
    const kwMatch = currentHtmlContent.match(/<meta\s+name=["']keywords["']\s+content=["']([\s\S]*?)["']/i);
    if (kwMatch && kwMatch[1]) parts.push(kwMatch[1]);
    const descMatch = currentHtmlContent.match(/<meta\s+name=["']description["']\s+content=["']([\s\S]*?)["']/i);
    if (descMatch && descMatch[1]) parts.push(descMatch[1]);

    const sections = [];
    const seenSlugs = new Set();
    const headingRe = /<(h2|h3)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
    let hMatch;
    while ((hMatch = headingRe.exec(currentHtmlContent)) !== null && sections.length < 25) {
      const attrs = hMatch[2] || '';
      const rawTitle = hMatch[3].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      if (!rawTitle || rawTitle.length > 120) continue;
      const idMatch = attrs.match(/\bid=["']([^"']+)["']/i);
      const secSlug = idMatch ? idMatch[1] : slugify(rawTitle);
      if (!secSlug || seenSlugs.has(secSlug)) continue;
      seenSlugs.add(secSlug);
      sections.push({ title: rawTitle, slug: secSlug });
      parts.push(rawTitle);
    }

    if (metadata) {
      if (Array.isArray(metadata.sections)) {
        for (const sec of metadata.sections) {
          if (sec.title) parts.push(sec.title);
        }
      }
      if (Array.isArray(metadata.keyConcepts)) {
        parts.push(metadata.keyConcepts.slice(0, 12).join(' '));
      }
      if (typeof metadata.summary === 'string' && metadata.summary) {
        parts.push(metadata.summary.slice(0, 400));
      }
    }
    const cleanText = parts.join(' ').replace(/\s+/g, ' ').trim();
    const snippet = (descMatch && descMatch[1]) || (parts.length > 0 ? parts[0] : '');
    const title = catalogEntry.displayTitle || defaultDisplayName;
    searchIndex.push({
      type: 'note',
      indexVersion: 2,
      title,
      subject: subjectName,
      folderName: lectureFolder,
      slug: catalogEntry.slug,
      topicTitle: catalogEntry.topicTitle || '',
      text: cleanText,
      snippet: snippet.slice(0, 300),
      sections
    });
  }

  // Build one small bundle per subject so the cram page makes a single fetch.
  if (Object.keys(revisionSheets).length > 0) {
    const sortedRevisionSheets = {};
    for (const key of Object.keys(revisionSheets).sort()) {
      sortedRevisionSheets[key] = revisionSheets[key];
    }
    const bundleHash = crypto
      .createHash('md5')
      .update(JSON.stringify({ version: 1, subject: subjectName, sheets: sortedRevisionSheets }), 'utf-8')
      .digest('hex');
    const remoteBundleKey = `revision/${subjectName}/all.json`;

    if (!isCacheHit(remoteBundleKey, bundleHash, null)) {
      const bundle = {
        version: 1,
        subject: subjectName,
        generatedAt: new Date().toISOString(),
        sheets: sortedRevisionSheets,
      };
      const bundleDir = path.join(STAGING_DIR, 'revision', subjectName);
      fs.mkdirSync(bundleDir, { recursive: true });
      const bundlePath = path.join(bundleDir, 'all.json');
      fs.writeFileSync(bundlePath, JSON.stringify(bundle, null, 2), 'utf-8');
      uploadQueue.push({
        localPath: bundlePath,
        remoteKey: remoteBundleKey,
        contentType: 'application/json',
        hash: bundleHash,
      });
    } else {
      skippedCount++;
    }
  }

  // Sort lectures by their stable sortOrder (real lecture number, never index).
  lecturesList.sort((a, b) => {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return a.displayTitle.localeCompare(b.displayTitle);
  });

  subjects.push({
    name: subjectName,
    shortName: subjectMeta.shortName || subjectName,
    code: subjectMeta.code || subjectMeta.shortName || subjectName,
    description: subjectMeta.description || `Lecture notes and study resources for ${subjectName}.`,
    order: typeof subjectMeta.order === 'number' ? subjectMeta.order : 999,
    semester: typeof subjectMeta.semester === 'number' ? subjectMeta.semester : undefined,
    lectureCount: lecturesList.length,
    lectures: lecturesList
  });
}

// Scan blog posts for search index
const BLOG_DIR = path.join(process.cwd(), 'src/content/blog');
if (fs.existsSync(BLOG_DIR)) {
  const blogFolders = fs.readdirSync(BLOG_DIR, { withFileTypes: true })
    .filter(dirent => dirent.isDirectory())
    .map(dirent => dirent.name);

  for (const blogFolder of blogFolders) {
    const blogPath = path.join(BLOG_DIR, blogFolder);
    const htmlPath = path.join(blogPath, 'index.html');
    const jsonPath = path.join(blogPath, 'index.json');

    if (fs.existsSync(htmlPath)) {
      const rawHtml = fs.readFileSync(htmlPath, 'utf-8');
      let title = blogFolder;
      let description = '';
      if (fs.existsSync(jsonPath)) {
        try {
          const meta = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
          if (meta.title) title = meta.title;
          if (meta.description) description = meta.description;
        } catch {}
      }
      const cleanText = cleanHtmlText(rawHtml);
      searchIndex.push({
        type: 'blog',
        title,
        subject: 'Blog',
        folderName: blogFolder,
        slug: blogFolder,
        topicTitle: description,
        text: cleanText,
        snippet: cleanText.slice(0, 300)
      });
    }
  }
}

const BITS_DIR = path.join(process.cwd(), 'src/content/bits');
if (fs.existsSync(BITS_DIR)) {
  const bitFolders = fs.readdirSync(BITS_DIR, { withFileTypes: true })
    .filter((dirent) => dirent.isDirectory())
    .map((dirent) => dirent.name);

  for (const bitFolder of bitFolders) {
    const bitPath = path.join(BITS_DIR, bitFolder);
    const jsonPath = path.join(bitPath, 'index.json');
    const htmlPath = path.join(bitPath, 'index.html');
    if (!fs.existsSync(jsonPath)) continue;
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
    } catch {
      continue;
    }
    if (!meta || meta.draft) continue;
    const rawHtml = fs.existsSync(htmlPath) ? fs.readFileSync(htmlPath, 'utf-8') : '';
    const extra = rawHtml ? cleanHtmlText(rawHtml) : '';
    const cleanText = [meta.text, meta.title, meta.imageAlt, meta.link?.title, extra]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    const title = (meta.title && String(meta.title).trim())
      || (meta.text ? String(meta.text).replace(/\s+/g, ' ').trim().slice(0, 80) : bitFolder);
    searchIndex.push({
      type: 'bit',
      title,
      subject: 'Bits',
      folderName: bitFolder,
      slug: bitFolder,
      topicTitle: meta.link?.title || '',
      text: cleanText,
      snippet: cleanText.slice(0, 300),
    });
  }
}

// Sort subjects alphabetically
subjects.sort((a, b) => a.name.localeCompare(b.name));

const timestamp = new Date().toISOString();
const versionHash = crypto.createHash('sha256').update(timestamp + totalLectures).digest('hex').substring(0, 16);

const manifest = {
  version: versionHash,
  subjects_count: subjects.length,
  total_lectures: totalLectures,
  updatedAt: timestamp,
  subjects: subjects
};

// Write manifest and search index to temporary local files
const manifestPath = path.join(process.cwd(), '.notes-manifest.json');
const searchIndexPath = path.join(process.cwd(), '.search-index.json');

fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
fs.writeFileSync(searchIndexPath, JSON.stringify(searchIndex), 'utf-8');

// Manifest and Search Index are ALWAYS uploaded last, after all content batches succeed
const finalIndexFiles = [
  {
    localPath: manifestPath,
    remoteKey: 'notes-manifest.json',
    contentType: 'application/json',
  },
  {
    localPath: searchIndexPath,
    remoteKey: 'search-index.json',
    contentType: 'application/json',
  },
];

const totalQueuedCount = uploadQueue.length + finalIndexFiles.length;
console.log(`Found ${subjects.length} subjects and ${totalLectures} lectures.`);
console.log(`Smart Sync Status: ${skippedCount} file(s) are already up-to-date and skipped.`);
console.log(
  `Queueing ${totalQueuedCount} files (${uploadQueue.length} content + ${finalIndexFiles.length} index) ` +
  `to upload to R2 bucket "${BUCKET_NAME}" at concurrency ${CONCURRENCY}...\n`
);

// ─── Bulk Parallel Uploader (wrangler r2 bulk put) ───────────────────────────

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildBulkBatches(items, chunkSize) {
  const byType = new Map();
  for (const item of items) {
    const ct = item.contentType || 'application/octet-stream';
    if (!byType.has(ct)) byType.set(ct, []);
    byType.get(ct).push(item);
  }
  const batches = [];
  for (const [contentType, group] of byType) {
    for (let i = 0; i < group.length; i += chunkSize) {
      batches.push({ contentType, items: group.slice(i, i + chunkSize) });
    }
  }
  return batches;
}

function runWranglerBulkPut({ manifestFile, contentType, concurrency }) {
  const args = [
    'r2', 'bulk', 'put', BUCKET_NAME,
    '--filename', manifestFile,
    '--content-type', contentType,
    '--concurrency', String(concurrency),
    '--remote',
    '--force',
  ];

  const useLocalBin = fs.existsSync(WRANGLER_BIN);
  const cmd = useLocalBin ? process.execPath : 'npx';
  const cmdArgs = useLocalBin ? [WRANGLER_BIN, ...args] : ['wrangler', ...args];
  const spawnOpts = {
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(useLocalBin ? {} : { shell: process.platform === 'win32' }),
  };

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, cmdArgs, spawnOpts);
    let stderrBuf = '';

    child.stdout.on('data', (chunk) => {
      process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
      process.stderr.write(chunk);
    });
    child.on('error', (err) => {
      reject(err);
    });
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`wrangler r2 bulk put exited with code ${code}${stderrBuf ? `: ${stderrBuf.trim()}` : ''}`));
      }
    });
  });
}

const rateLimitState = {
  windowStartMs: 0,
  requestsInWindow: 0,
};

async function uploadBatches(batches, { concurrency, label }) {
  if (batches.length === 0) return;

  fs.mkdirSync(STAGING_DIR, { recursive: true });
  const batchPrefix = label.toLowerCase().replace(/[^a-z0-9]+/g, '-');

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    const batchNum = i + 1;

    if (rateLimitState.requestsInWindow > 0) {
      const elapsed = Date.now() - rateLimitState.windowStartMs;
      if (elapsed >= RATE_LIMIT_WINDOW_MS) {
        rateLimitState.windowStartMs = 0;
        rateLimitState.requestsInWindow = 0;
      } else if (rateLimitState.requestsInWindow + batch.items.length > RATE_LIMIT_BUDGET) {
        const waitMs = (rateLimitState.windowStartMs + RATE_LIMIT_WINDOW_MS - Date.now()) + 2000;
        if (waitMs > 0) {
          console.log(
            `${YELLOW}API rate-limit pacing: pausing ${Math.ceil(waitMs / 1000)}s ` +
            `(${rateLimitState.requestsInWindow}/${RATE_LIMIT_BUDGET} requests used in current 5-min window)...${RESET}`
          );
          await sleep(waitMs);
        }
        rateLimitState.windowStartMs = 0;
        rateLimitState.requestsInWindow = 0;
      }
    }

    const bulkManifestPath = path.join(STAGING_DIR, `bulk-${batchPrefix}-${batchNum}.json`);
    const entries = batch.items.map((item) => ({ key: item.remoteKey, file: item.localPath }));
    fs.writeFileSync(bulkManifestPath, JSON.stringify(entries), 'utf-8');

    console.log(
      `[${label} Batch ${batchNum}/${batches.length}] Uploading ${batch.items.length} ` +
      `${batch.contentType} file(s) (concurrency ${concurrency})...`
    );

    let lastErr = null;
    for (let attempt = 1; attempt <= MAX_CHUNK_RETRIES + 1; attempt++) {
      try {
        if (rateLimitState.windowStartMs === 0) {
          rateLimitState.windowStartMs = Date.now();
        }
        await runWranglerBulkPut({
          manifestFile: bulkManifestPath,
          contentType: batch.contentType,
          concurrency,
        });
        rateLimitState.requestsInWindow += batch.items.length;
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        rateLimitState.requestsInWindow += batch.items.length;
        if (attempt > MAX_CHUNK_RETRIES) break;

        const isRateLimit = /429|too many requests|rate.?limit/i.test(err.message);
        const backoffMs = isRateLimit
          ? Math.max(60_000, rateLimitState.windowStartMs ? (rateLimitState.windowStartMs + RATE_LIMIT_WINDOW_MS - Date.now() + 2000) : 60_000)
          : 5000 * attempt;

        console.warn(
          `${YELLOW}${label} batch ${batchNum} attempt ${attempt}/${MAX_CHUNK_RETRIES + 1} failed ` +
          `(${isRateLimit ? 'rate-limited' : 'error'}); retrying in ${Math.ceil(backoffMs / 1000)}s...${RESET}`
        );
        await sleep(backoffMs);
        if (isRateLimit) {
          rateLimitState.windowStartMs = 0;
          rateLimitState.requestsInWindow = 0;
        }
      }
    }

    if (lastErr) {
      throw lastErr;
    }

    let updatedCache = false;
    for (const item of batch.items) {
      if (item.hash) {
        updateCacheEntry(item.remoteKey, item.hash);
        updatedCache = true;
      }
    }
    if (updatedCache) {
      saveCache();
    }
  }
}

try {
  const contentBatches = buildBulkBatches(uploadQueue, BULK_CHUNK_SIZE);
  const finalBatches = buildBulkBatches(finalIndexFiles, BULK_CHUNK_SIZE);

  if (DRY_RUN) {
    console.log(`${BOLD}Dry-run upload plan:${RESET}`);
    if (contentBatches.length === 0) {
      console.log('  Content batches: none (all note files are up-to-date).');
    } else {
      contentBatches.forEach((b, idx) => {
        const sample = b.items.slice(0, 2).map((item) => item.remoteKey).join(', ');
        console.log(
          `  [Content Batch ${idx + 1}/${contentBatches.length}] ${b.items.length} file(s) ` +
          `(${b.contentType}) e.g. ${sample}${b.items.length > 2 ? ', ...' : ''}`
        );
      });
    }
    finalBatches.forEach((b, idx) => {
      console.log(
        `  [Final Index Batch ${idx + 1}/${finalBatches.length}] ${b.items.length} file(s) ` +
        `(${b.contentType}): ${b.items.map((item) => item.remoteKey).join(', ')}`
      );
    });
    console.log(`\n${GREEN}${BOLD}Dry run completed. No uploads or canonical verification performed.${RESET}\n`);
  } else {
    if (contentBatches.length > 0) {
      await uploadBatches(contentBatches, { concurrency: CONCURRENCY, label: 'Content' });
    } else {
      console.log(`No notes files have changed. Uploading updated manifest and search index...`);
    }

    await uploadBatches(finalBatches, { concurrency: CONCURRENCY, label: 'Index' });
    if (cacheMigrated) {
      saveCache();
    }
    console.log(`\n${GREEN}${BOLD}Success! Sync to R2 completed successfully.${RESET}\n`);

    // Run canonical URL verification script after upload completes
    execSync('node scripts/verify-canonical-urls.mjs', { stdio: 'inherit' });
  }
} catch (err) {
  console.error(`\n${RED}${BOLD}Sync completed with errors:${RESET} ${err.message}`);
  process.exitCode = 1;
} finally {
  // Clean up temporary files and staging directory
  if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
  if (fs.existsSync(searchIndexPath)) fs.unlinkSync(searchIndexPath);
  if (fs.existsSync(STAGING_DIR)) {
    try { fs.rmSync(STAGING_DIR, { recursive: true, force: true }); } catch {}
  }
}
