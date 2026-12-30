import { env } from 'cloudflare:workers';
import { getFallbackMetadata } from './metadata';
import type { DocumentMetadata, ResourceKind, AvailableMode, ResourceScope, MetadataSource } from './metadata';
import { normalizeCatalogEntry, deduplicateSubjectSlugs, type RawCatalogEntry, slugify } from './lectureDisplay';
import { renderMathInHtml, containsMath } from './mathRender';
import { parseRevisionSheet, type RevisionSheet, type SubjectRevisionBundle } from './revision';
import { getSubjectInfo, type SubjectInfo } from '../data/subjects';

function getEdgeCache(): Cache | undefined {
  if (typeof caches !== 'undefined' && (caches as any)?.default) {
    return (caches as any).default as Cache;
  }
  return (globalThis as any)?.caches?.default as Cache | undefined;
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface SubjectSummary {
  name: string;
  lectureCount: number;
  shortName?: string;
  description?: string;
  order?: number;
  code?: string;
  semester?: number;
}

export interface LectureSummary {
  name: string;
  folderName: string;
}

export interface LectureContent {
  htmlContent: string;
  cssContent?: string;
  jsContent?: string;
  metadata: Record<string, any> | null;
  fileName: string;
}

/** A catalog entry carried in the manifest — enough to render without fetching HTML. */
export interface CatalogLecture {
  name: string;
  folderName: string;
  fileName: string;
  topicTitle: string;
  displayTitle: string;
  slug: string;
  lectureNumber?: number;
  lectureNumberEnd?: number;
  resourceKind: ResourceKind;
  availableModes: AvailableMode[];
  scope: ResourceScope;
  sortOrder: number;
  shortDescription?: string;
  topics?: string[];
  metadataSource: MetadataSource;
  authoredQuizCount: number;
  /** Whether a revision sheet exists for this resource. */
  hasRevision?: boolean;
  /** Publication date from embedded/companion metadata. */
  datePublished?: string;
  /** Exclude this resource from search indexing and the sitemap. */
  noindex?: boolean;
}

interface LectureEntry {
  name: string;
  folderName: string;
  fileName: string;
  metadata: any;
  htmlContent?: string | null;
}

interface SubjectEntry {
  name: string;
  lectureCount: number;
  shortName?: string;
  description?: string;
  order?: number;
  code?: string;
  semester?: number;
  lectures: LectureEntry[];
}

export interface CatalogSubject {
  subject: string;
  shortName?: string;
  description?: string;
  order?: number;
  code?: string;
  semester?: number;
  lectureCount: number;
  lectures: CatalogLecture[];
}

interface NotesManifest {
  version: string;
  subjects_count: number;
  total_lectures: number;
  updatedAt: string;
  subjects: SubjectEntry[];
}

// ─── Vite Glob Imports for local development ─────────────────────────────────
// Standard lazy glob imports. HTML files are loaded on-demand per lecture view,
// keeping server startup and catalog builds lightning-fast (<10ms).
const htmlFiles = import.meta.env.DEV
  ? (import.meta.glob('/src/content/notes/**/*.html', { query: '?raw', import: 'default' }) as Record<string, any>)
  : {};

const cssFiles = import.meta.env.DEV
  ? (import.meta.glob('/src/content/notes/**/*.css', { query: '?raw', import: 'default' }) as Record<string, any>)
  : {};

const jsFiles = import.meta.env.DEV
  ? (import.meta.glob('/src/content/notes/**/*.js', { query: '?raw', import: 'default' }) as Record<string, any>)
  : {};

const jsonFiles = import.meta.env.DEV
  ? (import.meta.glob('/src/content/notes/**/*.json', { import: 'default' }) as Record<string, any>)
  : {};

const revisionFiles = import.meta.env.DEV
  ? (import.meta.glob('/src/content/notes/**/*_revision.json', { import: 'default' }) as Record<string, any>)
  : {};

async function resolveGlobEntry<T = string>(entry: any): Promise<T | null> {
  if (!entry) return null;
  if (typeof entry === 'function') {
    return (await entry()) as T;
  }
  return entry as T;
}

/** Vite glob keys preserve on-disk casing; Windows/git can disagree with the manifest. */
function findGlobKey(
  files: Record<string, any>,
  exactKey: string,
  folderPrefix: string,
  suffix: string
): string | undefined {
  if (files[exactKey]) return exactKey;
  const lowerExact = exactKey.toLowerCase();
  const lowerPrefix = folderPrefix.toLowerCase();
  const lowerSuffix = suffix.toLowerCase();
  const keys = Object.keys(files);
  return (
    keys.find((k) => k.toLowerCase() === lowerExact) ||
    keys.find((k) => k.toLowerCase().startsWith(lowerPrefix) && k.toLowerCase().endsWith(lowerSuffix))
  );
}

function findLectureEntry(subject: SubjectEntry, lectureFolderName: string) {
  return (
    subject.lectures.find((l) => l.folderName === lectureFolderName) ||
    subject.lectures.find((l) => l.folderName.toLowerCase() === lectureFolderName.toLowerCase())
  );
}

/** Dev-only: does a `<folder>/*_revision.json` companion exist on disk? */
function hasLocalRevision(subjectName: string, folderName: string): boolean {
  const prefix = `/src/content/notes/${subjectName}/${folderName}/`.toLowerCase();
  return Object.keys(revisionFiles).some(
    (key) => key.toLowerCase().startsWith(prefix) && key.toLowerCase().endsWith('_revision.json')
  );
}


// ─── Shared Helpers ──────────────────────────────────────────────────────────

function extractEmbeddedMetadata(htmlContent: string): Record<string, any> | null {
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

// ─── Manifest Fetching with TTL Cache ───────────────────────────────────────

let manifestCache: NotesManifest | null = null;
let lastFetchedTime = 0;

let devManifestCache: NotesManifest | null = null;
let devLastFetchedTime = 0;
let devManifestInFlight: Promise<NotesManifest> | null = null;

export async function getManifest(): Promise<NotesManifest> {
  const now = Date.now();

  // Development: scan local filesystem (cached for 5 min in dev; rebuilding
  // reads every lecture HTML through the workerd→vite bridge, so only pay
  // that cost when note files have actually been added/removed).
  if (import.meta.env.DEV) {
    if (devManifestCache && (now - devLastFetchedTime < 300000)) {
      return devManifestCache;
    }
    if (!devManifestInFlight) {
      devManifestInFlight = buildLocalManifest()
        .then((manifest) => {
          devManifestCache = manifest;
          devLastFetchedTime = Date.now();
          devManifestInFlight = null;
          return manifest;
        })
        .catch((err) => {
          devManifestInFlight = null;
          throw err;
        });
    }
    return devManifestInFlight;
  }

  // Production: fetch from R2 with 30-second in-memory TTL cache.
  // In-memory caching in the isolate keeps hot requests fast (~0ms) while
  // ensuring new uploads to R2 are reflected within 30s across all isolates.
  // Note: We deliberately avoid caching under an unversioned URL in caches.default
  // so new R2 uploads are never trapped behind stale 24-hour edge caches.
  if (manifestCache && (now - lastFetchedTime < 30000)) {
    return manifestCache;
  }

  const bucket = (env as any).NOTES_BUCKET;
  if (!bucket) {
    console.error('[notesLoader] NOTES_BUCKET binding not found. Ensure wrangler.jsonc contains the R2 binding.');
    return { version: 'empty', subjects_count: 0, total_lectures: 0, updatedAt: '', subjects: [] };
  }

  try {
    // Actively evict any stale 24-hour unversioned manifest from the edge Cache API if present
    const cache = getEdgeCache();
    if (cache) {
      const staleKey = new Request('https://bitsnotes.com/__cache/notes-manifest.json');
      cache.delete(staleKey).catch(() => {});
    }

    let obj = await bucket.get('notes-manifest.json');
    if (!obj) {
      console.warn('[notesLoader] notes-manifest.json not found in R2 bucket.');
      return { version: 'empty', subjects_count: 0, total_lectures: 0, updatedAt: '', subjects: [] };
    }
    const manifest = (await obj.json()) as NotesManifest;

    manifestCache = manifest;
    lastFetchedTime = now;
    return manifest;
  } catch (err: any) {
    console.error('[notesLoader] Error fetching notes-manifest.json from R2:', err.message);
    return { version: 'error', subjects_count: 0, total_lectures: 0, updatedAt: '', subjects: [] };
  }
}

// Scans local notes directory and builds in-memory manifest for development
async function buildLocalManifest(): Promise<NotesManifest> {
  const subjectsMap = new Map<string, LectureEntry[]>();
  let totalLectures = 0;

  // Group html files by lecture folder to prefer _notes_enhanced.html if present
  const folderEntriesMap = new Map<string, Array<{ key: string; subjectName: string; lectureFolder: string; fileName: string }>>();

  for (const key of Object.keys(htmlFiles)) {
    // Key format: /src/content/notes/Subject Name/Lecture Folder/File Name.html
    const match = key.match(/^\/src\/content\/notes\/([^\/]+)\/([^\/]+)\/([^\/]+)\.html$/);
    if (!match) continue;

    const subjectName = match[1];
    if (subjectName.startsWith('_') || subjectName.startsWith('.')) continue;
    const lectureFolder = match[2];
    const fileName = match[3];

    const folderKey = `${subjectName}/${lectureFolder}`;
    if (!folderEntriesMap.has(folderKey)) {
      folderEntriesMap.set(folderKey, []);
    }
    folderEntriesMap.get(folderKey)!.push({ key, subjectName, lectureFolder, fileName });
  }

  const folderEntries = [...folderEntriesMap.values()];

  // Load lecture HTML/metadata in parallel batches. Each entry is an
  // independent dynamic import through the workerd→vite bridge; running them
  // concurrently cuts the dev manifest rebuild from ~20s down to a few seconds.
  const BATCH_SIZE = 16;
  for (let batchStart = 0; batchStart < folderEntries.length; batchStart += BATCH_SIZE) {
    const batch = folderEntries.slice(batchStart, batchStart + BATCH_SIZE);
    const results = await Promise.all(batch.map(async (entries) => {
      const selected = entries.find((e) => e.fileName.endsWith('_notes_enhanced')) || entries[0];
      const { key, subjectName, lectureFolder, fileName } = selected;

      const defaultDisplayName = fileName.replace(/_/g, ' ');

      // Load HTML and look for companion JSON
      const jsonKey = `/src/content/notes/${subjectName}/${lectureFolder}/${fileName}.json`;
      let metadata: Record<string, any> | null = null;
      if (jsonFiles[jsonKey]) {
        try {
          metadata = await resolveGlobEntry<Record<string, any>>(jsonFiles[jsonKey]);
        } catch (err: any) {
          console.error(`[notesLoader] Error loading local json for ${subjectName}/${lectureFolder}:`, err.message);
        }
      }

      let htmlContent: string | null = null;
      if (!metadata || (!metadata.topicTitle && !metadata.title)) {
        try {
          htmlContent = (await resolveGlobEntry<string>(htmlFiles[key])) || null;
        } catch { /* optional */ }
      }

      if (!metadata && htmlContent) {
        metadata = extractEmbeddedMetadata(htmlContent);
      }

      if (!metadata) {
        metadata = getFallbackMetadata(defaultDisplayName, subjectName);
      }

      return { subjectName, lectureFolder, fileName, displayName: defaultDisplayName, metadata };
    }));

    for (const result of results) {
      const { subjectName, lectureFolder, fileName, displayName, metadata } = result;

      if (!subjectsMap.has(subjectName)) {
        subjectsMap.set(subjectName, []);
      }

      subjectsMap.get(subjectName)!.push({
        name: displayName,
        folderName: lectureFolder,
        fileName: fileName,
        metadata: metadata,
      });

      totalLectures++;
    }
  }

  const subjectsList: SubjectEntry[] = [];
  for (const [subjectName, lecturesList] of subjectsMap.entries()) {
    // Normalize each entry into a catalog entry and sort by its stable sortOrder
    // (which is derived from the real lecture number, never an array index).
    const sortedLectures = lecturesList
      .map((lec) => {
        const raw: RawCatalogEntry = {
          subject: subjectName,
          folderName: lec.folderName,
          fileName: lec.fileName,
          name: lec.name,
          metadata: lec.metadata as DocumentMetadata | null,
          htmlContent: lec.htmlContent,
          hasRevision: Boolean(lec.metadata?.revision) || hasLocalRevision(subjectName, lec.folderName),
        };
        // Keep the normalized catalog fields AND the raw metadata so that
        // getLectureContent() can return the original metadata (scope,
        // resourceKind, topicTitle, summary, quiz, etc.) to the viewer.
        return { ...normalizeCatalogEntry(raw), metadata: lec.metadata };
      })
      .sort((a, b) => a.sortOrder - b.sortOrder || a.displayTitle.localeCompare(b.displayTitle));
    const catalogLectures = deduplicateSubjectSlugs(sortedLectures);

    const subjectJsonPath = `/src/content/notes/${subjectName}/subject.json`;
    let subjectMeta: any = null;
    if (jsonFiles[subjectJsonPath]) {
      try {
        subjectMeta = await resolveGlobEntry(jsonFiles[subjectJsonPath]);
      } catch { /* optional */ }
    }
    const fallback = getSubjectInfo(subjectName);
    const shortName = subjectMeta?.shortName || fallback.shortName;
    const description = subjectMeta?.description || fallback.description;
    const order = typeof subjectMeta?.order === 'number' ? subjectMeta.order : fallback.order;
    const code = subjectMeta?.code || fallback.code;
    const semester = typeof subjectMeta?.semester === 'number' ? subjectMeta.semester : fallback.semester;

    subjectsList.push({
      name: subjectName,
      shortName,
      description,
      order,
      code,
      semester,
      lectureCount: catalogLectures.length,
      lectures: catalogLectures as unknown as LectureEntry[]
    });
  }

  subjectsList.sort((a, b) => a.name.localeCompare(b.name));

  return {
    version: 'dev-manifest',
    subjects_count: subjectsList.length,
    total_lectures: totalLectures,
    updatedAt: new Date().toISOString(),
    subjects: subjectsList
  };
}

// ─── Public API ──────────────────────────────────────────────────────────────

/** List all subjects with their lecture counts and metadata. */
export async function listSubjects(): Promise<SubjectSummary[]> {
  const manifest = await getManifest();
  return manifest.subjects.map(s => ({
    name: s.name,
    lectureCount: s.lectureCount,
    shortName: s.shortName,
    description: s.description,
    order: s.order,
    code: s.code,
    semester: s.semester,
  }));
}

/** Get a subject by its raw name or its slugified name. */
export async function getSubjectByNameOrSlug(nameOrSlug: string): Promise<SubjectSummary | null> {
  const subjects = await listSubjects();
  const matched = subjects.find(s => slugify(s.name) === slugify(nameOrSlug) || s.name === nameOrSlug);
  return matched || null;
}

/** Returns full subject info (from manifest if present, falling back to static config). */
export async function getSubjectDetails(subjectName: string): Promise<SubjectInfo> {
  const manifest = await getManifest();
  const s = manifest.subjects.find(
    (item) => item.name === subjectName || slugify(item.name) === slugify(subjectName)
  );
  if (s && (s.description || s.shortName || s.semester !== undefined)) {
    return {
      name: s.name,
      shortName: s.shortName || s.name,
      description: s.description || 'Lecture notes and study resources for this subject.',
      order: s.order,
      code: s.code,
      semester: s.semester,
    };
  }
  return getSubjectInfo(subjectName);
}

/** List all lectures within a subject, as normalized catalog entries. */
export async function listLectures(subjectName: string): Promise<CatalogLecture[]> {
  const manifest = await getManifest();
  const subject = manifest.subjects.find(s => s.name === subjectName);
  if (!subject) return [];
  return deduplicateSubjectSlugs(subject.lectures.map((l: any) => ({
    name: l.name,
    folderName: l.folderName,
    fileName: l.fileName,
    topicTitle: l.topicTitle,
    displayTitle: l.displayTitle,
    slug: l.slug || slugify(l.topicTitle || l.name),
    lectureNumber: l.lectureNumber,
    lectureNumberEnd: l.lectureNumberEnd,
    resourceKind: l.resourceKind,
    availableModes: l.availableModes,
    scope: l.scope,
    sortOrder: l.sortOrder,
    shortDescription: l.shortDescription,
    topics: l.topics,
    metadataSource: l.metadataSource,
    authoredQuizCount: l.authoredQuizCount,
    hasRevision: l.hasRevision,
    datePublished: l.datePublished || l.metadata?.datePublished,
    noindex: Boolean(l.noindex || l.metadata?.noindex),
  })));
}

/**
 * Phase 2.5 — Return the full catalog (all subjects + their normalized
 * resources) in a single manifest read. Prefer this over repeated
 * `listSubjects()` + `listLectures()` calls.
 */
export async function listCatalog(): Promise<CatalogSubject[]> {
  const manifest = await getManifest();
  return manifest.subjects.map((s) => ({
    subject: s.name,
    shortName: s.shortName,
    description: s.description,
    order: s.order,
    code: s.code,
    semester: s.semester,
    lectureCount: s.lectureCount,
    lectures: deduplicateSubjectSlugs(s.lectures.map((l: any) => ({
      name: l.name,
      folderName: l.folderName,
      fileName: l.fileName,
      topicTitle: l.topicTitle,
      displayTitle: l.displayTitle,
      slug: l.slug || slugify(l.topicTitle || l.name),
      lectureNumber: l.lectureNumber,
      lectureNumberEnd: l.lectureNumberEnd,
      resourceKind: l.resourceKind,
      availableModes: l.availableModes,
      scope: l.scope,
      sortOrder: l.sortOrder,
      shortDescription: l.shortDescription,
      topics: l.topics,
      metadataSource: l.metadataSource,
      authoredQuizCount: l.authoredQuizCount,
      hasRevision: l.hasRevision,
      datePublished: l.datePublished || l.metadata?.datePublished,
      noindex: Boolean(l.noindex || l.metadata?.noindex),
    }))),
  }));
}

/** Phase 2.5 — Alias of `listLectures` for subject-scoped catalog access. */
export async function listSubjectResources(subjectName: string): Promise<CatalogLecture[]> {
  return listLectures(subjectName);
}


/** Get the full HTML content and metadata for a specific lecture. */
export async function getLectureContent(subjectName: string, lectureFolderName: string): Promise<LectureContent | null> {
  const manifest = await getManifest();
  const subject = manifest.subjects.find(s => s.name === subjectName);
  if (!subject) return null;

  const lecture = findLectureEntry(subject, lectureFolderName);
  if (!lecture) return null;

  let htmlContent = '';
  let cssContent = '';
  let jsContent = '';
  
  if (import.meta.env.DEV) {
    // Development: load using Vite glob import
    try {
      const folderPrefix = `/src/content/notes/${subjectName}/${lecture.folderName}/`;
      const key = `${folderPrefix}${lecture.fileName}.html`;
      const htmlKey = findGlobKey(htmlFiles, key, folderPrefix, '.html');
      if (htmlKey) {
        htmlContent = (await resolveGlobEntry<string>(htmlFiles[htmlKey])) || '';
      } else {
        console.error(`[notesLoader] Local file not found in glob: ${key}`);
        return null;
      }

      // Load companion CSS if present
      const cssKeys = Object.keys(cssFiles).filter(k => k.toLowerCase().startsWith(folderPrefix.toLowerCase()) && k.endsWith('.css'));
      for (const cssKey of cssKeys) {
        try {
          const c = await resolveGlobEntry<string>(cssFiles[cssKey]);
          if (c) cssContent += '\n' + c;
        } catch (err: any) {
          console.warn(`[notesLoader] Error loading local CSS for ${subjectName}/${lectureFolderName}:`, err.message);
        }
      }

      // Load companion JS if present
      const jsKeys = Object.keys(jsFiles).filter(k => k.toLowerCase().startsWith(folderPrefix.toLowerCase()) && k.endsWith('.js'));
      for (const jsKey of jsKeys) {
        try {
          const j = await resolveGlobEntry<string>(jsFiles[jsKey]);
          if (j) jsContent += '\n' + j;
        } catch (err: any) {
          console.warn(`[notesLoader] Error loading local JS for ${subjectName}/${lectureFolderName}:`, err.message);
        }
      }
    } catch (err: any) {
      console.error(`[notesLoader] Error reading local note: ${err.message}`);
      return null;
    }

    // Pre-render LaTeX → KaTeX at serve time in dev if math is present and not pre-rendered.
    if (!htmlContent.includes('class="katex"') && containsMath(htmlContent)) {
      htmlContent = renderMathInHtml(htmlContent);
    }
  } else {
    // Production: fetch HTML file from Cloudflare R2
    const bucket = (env as any).NOTES_BUCKET;
    if (!bucket) {
      console.error('[notesLoader] NOTES_BUCKET binding not found in production.');
      return null;
    }

    // Edge cache read (keyed by manifest version): a warm entry skips the R2
    // round-trips AND any processing entirely.
    const cache = getEdgeCache();
    const cacheKey = new Request(`https://bitsnotes.com/__cache/lecture-v2/${encodeURIComponent(manifest.version)}/${encodeURIComponent(subjectName)}/${encodeURIComponent(lectureFolderName)}`);
    if (cache) {
      try {
        const hit = await cache.match(cacheKey);
        if (hit) {
          const payload = (await hit.json()) as { htmlContent?: string; cssContent?: string; jsContent?: string };
          return {
            htmlContent: payload.htmlContent || '',
            cssContent: payload.cssContent || '',
            jsContent: payload.jsContent || '',
            metadata: lecture.metadata,
            fileName: lecture.fileName,
          };
        }
      } catch { /* cache read is best-effort */ }
    }

    const folderPrefixKey = `notes/${subjectName}/${lectureFolderName}/`;
    const key = `${folderPrefixKey}${lecture.fileName}.html`;
    try {
      let obj = await bucket.get(key);
      if (!obj) {
        // R2 keys are case-sensitive; Windows/git folder casing often drifts
        // from the manifest (`_notes` vs `_Notes`). Fall back to a subject list.
        const subjectPrefix = `notes/${subjectName}/`;
        try {
          const listRes = await bucket.list({ prefix: subjectPrefix });
          const lowerKey = key.toLowerCase();
          const lowerFolder = folderPrefixKey.toLowerCase();
          const match = listRes?.objects?.find((item: { key: string }) => item.key.toLowerCase() === lowerKey)
            || listRes?.objects?.find((item: { key: string }) =>
              item.key.toLowerCase().startsWith(lowerFolder) && item.key.toLowerCase().endsWith('.html')
            );
          if (match) obj = await bucket.get(match.key);
        } catch { /* list is best-effort */ }
      }
      if (!obj) {
        console.warn(`[notesLoader] R2 Object not found: ${key}`);
        return null;
      }
      htmlContent = await obj.text();

      // Pre-render fallback: R2 notes uploaded with upload-notes.mjs already have
      // KaTeX math pre-rendered. Only run runtime KaTeX if the note has unrendered math.
      if (!htmlContent.includes('class="katex"') && containsMath(htmlContent)) {
        htmlContent = renderMathInHtml(htmlContent);
      }

      // Fetch optional companion CSS and JS from R2
      try {
        const listRes = await bucket.list({ prefix: `notes/${subjectName}/` });
        const lowerFolder = folderPrefixKey.toLowerCase();
        if (listRes && listRes.objects) {
          for (const item of listRes.objects) {
            if (!item.key.toLowerCase().startsWith(lowerFolder)) continue;
            if (item.key.endsWith('.css')) {
              const cObj = await bucket.get(item.key);
              if (cObj) cssContent += '\n' + (await cObj.text());
            } else if (item.key.endsWith('.js')) {
              const jObj = await bucket.get(item.key);
              if (jObj) jsContent += '\n' + (await jObj.text());
            }
          }
        }
      } catch {
        // Fallback candidate keys if bucket.list is unpermitted
        const basePrefix = lecture.fileName.replace(/_notes(_enhanced)?$/i, '');
        const candidateJsKeys = [
          `${folderPrefixKey}${lecture.fileName}.js`,
          `${folderPrefixKey}${basePrefix}_enhancements.js`,
          `${folderPrefixKey}${basePrefix}.js`
        ];
        for (const jKey of candidateJsKeys) {
          try {
            const jsObj = await bucket.get(jKey);
            if (jsObj) { jsContent += '\n' + (await jsObj.text()); break; }
          } catch { /* optional */ }
        }
      }

      // Cache the full lecture payload at the edge, versioned by the manifest
      // version so a new content upload invalidates it (Phase 8.8). No
      // unbounded in-memory map — rely on the Cache API instead.
      if (cache) {
        try {
          const cached = new Response(JSON.stringify({ htmlContent, cssContent, jsContent }), {
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'public, max-age=86400',
              'ETag': `"${manifest.version}"`,
            },
          });
          cache.put(cacheKey, cached).catch(() => {});
        } catch { /* best-effort */ }
      }
    } catch (err: any) {
      console.error(`[notesLoader] Error fetching note from R2 (${key}):`, err.message);
      return null;
    }
  }

  return {
    htmlContent,
    cssContent,
    jsContent,
    metadata: lecture.metadata,
    fileName: lecture.fileName
  };
}

// ─── Revision Sheets ─────────────────────────────────────────────────────────

function parseSubjectRevisionBundle(raw: any, subjectName: string): SubjectRevisionBundle {
  const sheets: Record<string, RevisionSheet> = {};
  const rawSheets = raw && typeof raw === 'object' && raw.sheets && typeof raw.sheets === 'object'
    ? raw.sheets
    : {};

  for (const [folderName, value] of Object.entries(rawSheets)) {
    const sheet = parseRevisionSheet(value);
    if (sheet) sheets[folderName] = sheet;
  }

  return {
    version: typeof raw?.version === 'number' ? raw.version : 1,
    subject: typeof raw?.subject === 'string' && raw.subject ? raw.subject : subjectName,
    generatedAt: typeof raw?.generatedAt === 'string' ? raw.generatedAt : undefined,
    sheets,
  };
}

/**
 * Load the revision sheet for one lecture.
 *
 * Resolution order:
 *   1. `<notes folder>/*_revision.json` companion (dev) / `revision/{subject}/{folder}.json` (R2)
 *   2. `revision` object embedded in the lecture metadata
 */
export async function getLectureRevision(
  subjectName: string,
  lectureFolderName: string
): Promise<RevisionSheet | null> {
  const manifest = await getManifest();
  const manifestSubject = manifest.subjects.find(
    (s) => s.name === subjectName || slugify(s.name) === slugify(subjectName)
  );
  const manifestLecture = manifestSubject ? findLectureEntry(manifestSubject, lectureFolderName) : undefined;
  const embeddedRevision = (manifestLecture as any)?.metadata?.revision;

  // The uploaded manifest records whether a sheet exists. Skip the R2 miss
  // entirely for the ~48 lectures per subject that have no revision yet.
  if ((manifestLecture as any)?.hasRevision === false && !embeddedRevision) {
    return null;
  }

  if (import.meta.env.DEV) {
    const prefix = `/src/content/notes/${subjectName}/${lectureFolderName}/`.toLowerCase();
    const key = Object.keys(revisionFiles).find(
      (item) => item.toLowerCase().startsWith(prefix) && item.toLowerCase().endsWith('_revision.json')
    );
    if (key) {
      try {
        const sheet = parseRevisionSheet(await resolveGlobEntry(revisionFiles[key]));
        if (sheet) return sheet;
      } catch { /* fall through to embedded metadata */ }
    }
  } else {
    const bucket = (env as any).NOTES_BUCKET;
    const cache = getEdgeCache();
    const cacheKey = new Request(
      `https://bitsnotes.com/__cache/revision-v1/${encodeURIComponent(manifest.version)}/${encodeURIComponent(subjectName)}/${encodeURIComponent(lectureFolderName)}`
    );

    if (cache) {
      try {
        const hit = await cache.match(cacheKey);
        if (hit) {
          const payload = (await hit.json()) as { sheet?: unknown };
          const sheet = parseRevisionSheet(payload?.sheet);
          if (sheet) return sheet;
        }
      } catch { /* best effort */ }
    }

    if (bucket) {
      const key = `revision/${subjectName}/${lectureFolderName}.json`;
      try {
        let obj = await bucket.get(key);
        if (!obj) {
          // R2 keys are case-sensitive, same fallback as lecture HTML.
          const listRes = await bucket.list({ prefix: `revision/${subjectName}/` });
          const lowerKey = key.toLowerCase();
          const match = (listRes?.objects || []).find(
            (item: { key: string }) => item.key.toLowerCase() === lowerKey
          );
          if (match) obj = await bucket.get(match.key);
        }
        if (obj) {
          const sheet = parseRevisionSheet(await obj.json());
          if (sheet) {
            if (cache) {
              try {
                cache.put(cacheKey, new Response(JSON.stringify({ sheet }), {
                  headers: {
                    'Content-Type': 'application/json',
                    'Cache-Control': 'public, max-age=86400',
                    'ETag': `"${manifest.version}"`,
                  },
                })).catch(() => {});
              } catch { /* best effort */ }
            }
            return sheet;
          }
        }
      } catch (err: any) {
        console.warn(`[notesLoader] Error fetching revision sheet (${key}):`, err.message);
      }
    }
  }

  // Embedded fallback: `metadata.revision` in the lecture HTML.
  const subject = manifest.subjects.find(
    (s) => s.name === subjectName || slugify(s.name) === slugify(subjectName)
  );
  if (subject) {
    const lecture = findLectureEntry(subject, lectureFolderName);
    if (lecture?.metadata?.revision) {
      return parseRevisionSheet(lecture.metadata.revision);
    }
  }

  return null;
}

/**
 * Load every revision sheet for a subject.
 *
 * Production reads the pre-built `revision/{subject}/all.json` bundle. If the
 * bundle is missing it falls back to listing and fetching the per-lecture keys.
 * Development composes the bundle from the local `_revision.json` files.
 */
export async function getSubjectRevision(subjectName: string): Promise<SubjectRevisionBundle> {
  const empty: SubjectRevisionBundle = { version: 1, subject: subjectName, sheets: {} };
  const manifest = await getManifest();

  if (!import.meta.env.DEV) {
    const manifestSubject = manifest.subjects.find(
      (s) => s.name === subjectName || slugify(s.name) === slugify(subjectName)
    );
    // Old manifests have no flag (undefined), so only skip when explicitly false.
    if (manifestSubject && (manifestSubject.lectures as any[]).every((l) => l.hasRevision === false)) {
      return empty;
    }
  }

  if (import.meta.env.DEV) {
    const prefix = `/src/content/notes/${subjectName}/`.toLowerCase();
    const sheets: Record<string, RevisionSheet> = {};
    for (const key of Object.keys(revisionFiles)) {
      const lower = key.toLowerCase();
      if (!lower.startsWith(prefix) || !lower.endsWith('_revision.json')) continue;
      const rest = key.slice(`/src/content/notes/${subjectName}/`.length);
      const folderName = rest.split('/')[0];
      if (!folderName) continue;
      try {
        const sheet = parseRevisionSheet(await resolveGlobEntry(revisionFiles[key]));
        if (sheet) sheets[folderName] = sheet;
      } catch { /* skip malformed sheet */ }
    }
    return { version: 1, subject: subjectName, sheets };
  }

  const bucket = (env as any).NOTES_BUCKET;
  if (!bucket) return empty;

  const cache = getEdgeCache();
  const cacheKey = new Request(
    `https://bitsnotes.com/__cache/revision-bundle-v1/${encodeURIComponent(manifest.version)}/${encodeURIComponent(subjectName)}`
  );

  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const payload = await hit.json();
        return parseSubjectRevisionBundle(payload, subjectName);
      }
    } catch { /* best effort */ }
  }

  try {
    const bundleKey = `revision/${subjectName}/all.json`;
    const obj = await bucket.get(bundleKey);
    if (obj) {
      const bundle = parseSubjectRevisionBundle(await obj.json(), subjectName);
      if (cache) {
        try {
          cache.put(cacheKey, new Response(JSON.stringify(bundle), {
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'public, max-age=86400',
              'ETag': `"${manifest.version}"`,
            },
          })).catch(() => {});
        } catch { /* best effort */ }
      }
      return bundle;
    }

    // Bundle missing: compose from per-lecture keys.
    const listRes = await bucket.list({ prefix: `revision/${subjectName}/` });
    const keys = (listRes?.objects || [])
      .map((item: { key: string }) => item.key)
      .filter((key: string) => key.endsWith('.json') && !key.endsWith('/all.json'));

    const sheets: Record<string, RevisionSheet> = {};
    for (let i = 0; i < keys.length; i += 12) {
      const chunk = keys.slice(i, i + 12);
      const results = await Promise.all(chunk.map(async (key: string) => {
        try {
          const item = await bucket.get(key);
          if (!item) return null;
          const sheet = parseRevisionSheet(await item.json());
          if (!sheet) return null;
          const folderName = key.slice(`revision/${subjectName}/`.length).replace(/\.json$/i, '');
          return [folderName, sheet] as const;
        } catch {
          return null;
        }
      }));
      for (const result of results) {
        if (result) sheets[result[0]] = result[1];
      }
    }

    return { version: 1, subject: subjectName, sheets };
  } catch (err: any) {
    console.warn(`[notesLoader] Error loading revision bundle for ${subjectName}:`, err.message);
    return empty;
  }
}

export async function resolveLectureFolderName(subjectName: string, lectureSlugOrFolderName: string): Promise<string | null> {
  const lectures = await listLectures(subjectName);
  const bySlug = lectures.find((l) => l.slug === lectureSlugOrFolderName);
  if (bySlug) return bySlug.folderName;

  // Match by folder name (user might have used folder name in URL)
  const byFolder = lectures.find((l) => l.folderName === lectureSlugOrFolderName);
  if (byFolder) return byFolder.folderName;

  // Direct match by display name
  const byName = lectures.find((l) => l.name === lectureSlugOrFolderName);
  if (byName) return byName.folderName;

  return null;
}

/** Legacy redirect parser (kept for backward compatibility with old /view/[id] URLs). */
export function parseLegacyLectureFolder(folderName: string): { subject: string; lecture: string } | null {
  const match = folderName.match(/^(.+?)\s*-\s*(Lecture\b.+)$/i);
  if (!match) return null;
  return { subject: match[1].trim(), lecture: match[2].trim() };
}
