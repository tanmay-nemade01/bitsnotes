# BitsNotes — Agent Architecture Guide & Context Map

Welcome to **BitsNotes**. This file serves as an architectural index and set of ground rules for AI agents. Always read this file before performing wide directory scans or deep multi-file searches.

---

## 1. Tech Stack & Environment

| Layer | Technology & Details |
|---|---|
| **Framework** | [Astro](https://astro.build) (Static + SSR hybrid via `@astrojs/cloudflare`) |
| **Runtime** | Cloudflare Workers; `wrangler.jsonc` bindings: `NOTES_BUCKET` (R2 bucket `bitsnotes`), `SEND_EMAIL` (transactional email), `ASSETS` |
| **Styling** | Tailwind CSS v4 (`@tailwindcss/vite`) + Design tokens in `src/styles/tokens.css` |
| **Database** | Cloudflare D1 (`bitsnotes_auth`) via `src/db/` |
| **Storage** | Cloudflare R2 (production) / Vite glob imports (local development) |
| **Auth** | OAuth (Google/GitHub) + backup email verification + Turnstile captcha; short-lived JWT access tokens + opaque refresh tokens (30 days, D1) — `src/middleware.ts` & `src/lib/auth/` |
| **AI Chatbot** | OpenRouter LLMs, R2-grounded retrieval, D1 usage tracking with monthly per-user limits |
| **Moderation** | `obscenity`-based profanity/spam screening in `src/lib/moderation/` |
| **Rate Limiting** | Cloudflare rate limiter bindings (comments, feedback, contact, chatbot) |
| **Tests** | Vitest (`npm test`, D1 emulated with `better-sqlite3` + `test/cloudflare-shim.ts`) & Playwright (`npm run test:e2e`) |

---

## 2. Codebase Map: Where Everything Lives

Directly navigate to the files listed below instead of executing repository-wide searches.

### A. Backend Services & Business Logic (`src/lib/`)
*All database queries and business logic live here, not in route files. Services take a `db` handle as a parameter; routes obtain it via `getEnv()`.*

- `src/lib/comments.ts` & `commentsValidation.ts` — D1 queries for comments, thread trees, voting.
- `src/lib/bookmarks.ts` — Bookmarks and collection management.
- `src/lib/progress.ts` — User lecture reading progress & streak tracking.
- `src/lib/users.ts` — User accounts, profiles, and auth record operations.
- `src/lib/auth/` — Full auth stack: `session.ts` (JWT + refresh tokens), `oauth.ts`/`oauthState.ts` (Google/GitHub), `turnstile.ts` (captcha verification), `csrf.ts`, `crypto.ts` (HMAC signing), `email.ts`, `backupEmail.ts`/`backupLink.ts` (account recovery), `access.ts` + `audit.ts` (roles/entitlements/audit log), `db.ts`, `redirect.ts`.
- `src/lib/moderation/` — `profanity.ts`, `spam.ts`, `normalize.ts`, `terms.ts` — UGC screening for comments & feedback.
- `src/lib/chatbotRetrieval.ts` — AI doubt-solver context retrieval (R2 notes + textbook companions).
- `src/lib/chatbotUsage.ts`, `chatbotTracking.ts`, `chatbotSettings.ts`, `openrouterModels.ts` — chatbot monthly limits, request/question tracking, admin-configurable settings, model catalog.
- `src/lib/subjectVisibility.ts` & `lectureVisibility.ts` — two-tier visibility: a public subject can hide individual lectures; subjects with `hide_new_lectures` auto-hide new lectures until an admin publishes them. Hidden lectures are invisible to non-admins everywhere (listings, search, sitemap, bookmarks, direct URLs).
- `src/lib/tags.ts` — Subject tags & homepage section organization.
- `src/lib/supporters.ts` — D1-backed supporter roll & contributed-lecture attribution.
- `src/lib/bitReactions.ts`, `blogInteractions.ts`, `feedback.ts` — bits/blog engagement + page usefulness feedback.
- `src/lib/searchBots.ts` — search-crawler detection; `visitor.ts` — anonymous visitor identity.
- `src/lib/apiHelpers.ts`, `cors.ts`, `getEnv.ts` — Standard JSON response formatters, error wrappers, and the Cloudflare bindings accessor (imports `cloudflare:workers`, no more `locals.runtime.env`).

### B. API Routes (`src/pages/api/`)
*All dynamic API endpoints live here. Every dynamic route file MUST include `export const prerender = false;`.*

- `src/pages/api/auth/` — signin/signout, `callback/[provider]`, `me`, backup-email, link-backup, resend-verification, verify-email, delete-account.
- `src/pages/api/chatbot/` — `chat.ts` (streaming chat), `usage.ts` (per-user quota).
- `src/pages/api/admin/` — Backstage endpoints: `users/` (list & edit), `comments/[id]`, `supporters/[id]`, `tags/` (CRUD, reorder, seed, subject assignment), `subjects/visibility`, `chatbot/` (analytics, models, settings).
- `src/pages/api/v1/` — Public machine-readable API: `manifest.ts`, `subjects.ts`, `subjects/[name]/`, `content/[subject]/`.
- `src/pages/api/comments/` — Comment CRUD, replies, vote & report endpoints.
- `src/pages/api/bookmarks/` & `collections/` — User bookmark management.
- `src/pages/api/progress/` & `feedback/` — Progress tracking & usefulness feedback endpoints.
- `src/pages/api/bits/` & `blog/` — Interactions for bits and blog posts.
- `src/pages/api/user/bootstrap.ts` — First-run account bootstrap.
- `src/pages/api/contact.ts` & `supporters.ts` — CSRF + rate-limited contact form (dispatches via `SEND_EMAIL`) and the supporter roll API.

### C. UI Components (`src/components/`) & Client Scripts
- **Navigation & Layout:** `Navbar.astro`, `Footer.astro`, `ThemeToggle.astro`, `BannerCarousel.astro`.
- **Search:** `SearchModal.astro` (Ctrl+K global search).
- **Comments & Feedback:** `CommentsSection.astro`, `UsefulnessFeedback.astro`.
- **Engagement:** `BookmarkButton.astro`, `CollectionPicker.astro`, `RecentlySaved.astro`, `ProgressBar.astro`.
- **Study Tools:** `PomodoroTimer.astro`, `ChatbotPanel.astro`.
- **Banners & Modals:** `CookieConsent.astro`.
- **Subdirectories:**
  - `src/components/bits/` — Bit feed cards and interactive elements.
  - `src/components/blog/` — Blog article cards, tag filters, author info.
  - `src/components/admin/` — `AdminSidebar.astro`, `StatCard.astro` (backstage widgets).
- **Client scripts (plain JS, not bundled):** `public/chatbot.js` (chatbot slide-out controller & streaming) and `public/auth-features.js` (auth page UX). Complex client logic belongs here or in `src/lib/` — not inline in templates.

### D. Content & Loaders (`src/content/`, `src/utils/`, `src/data/`)
- `src/content/notes/` — 40+ course subjects; each lecture is a self-contained HTML folder (e.g. `DSA_Lecture_1_notes/`) with per-subject `subject.json` metadata.
- `src/content/bits/` & `blog/` — Markdown posts, loaded via `src/utils/bitsLoader.ts` / `blogLoader.ts`, with RSS at `src/pages/bits/rss.xml.ts` & `src/pages/blog/rss.xml.ts`.
- `src/utils/notesLoader.ts` — Loads note content from R2 or local filesystem.
- `src/utils/searchEngine.ts` — Client/server search indexing logic.
- `src/utils/mathRender.ts` — KaTeX math expression rendering.
- `src/utils/htmlParser.ts`, `topicSplitter.ts`, `lectureDisplay.ts`, `gatedContent.ts`, `metadata.ts` — HTML extraction/sanitization, topic splitting, lecture display helpers, auth-gated content checks, SEO metadata.
- `src/data/` — `site.ts` (site metadata), `subjects.ts`, `supporters.ts`.
- `make-transcript-notes-kit-3agent/` — Root-level toolkit: a 3-agent pipeline (Extractor → Teaching Editor → Formatter) that converts raw `.txt` lecture transcripts into lecture-faithful, self-contained HTML notes, plus a standalone Agent 4 revision editor (`SKILL_agent4_revision.md` + `scripts/lint_revision.py`) that turns any finished lecture HTML into a `<name>_revision.json` exam-hall fact sheet. Each agent loads only its phase rules (`SKILL_agent*.md`); the Python scripts lint/verify output before it lands in `src/content/notes/`.
- Revision mode: `src/utils/revision.ts` parses/renders sheets; `src/pages/revise/[subject].astro` is the subject cram page; the viewer renders a mobile-first `Notes | Revise` panel; `scripts/upload-notes.mjs` publishes `revision/{subject}/{folder}.json` and a per-subject `all.json` bundle to R2.
- *Root prompt/runbook files (`BLOG-TUTORIAL.md`, `COMPANION-LOCAL.md`, `*-PROMPT.md`, `MONETIZATION-ROADMAP.md`) are local-only and git-ignored — do not treat them as part of the repo contract.*

### E. Pages & Layouts (`src/pages/`, `src/layouts/`)
- `src/layouts/` — `BaseLayout.astro`, `AdminLayout.astro` (backstage chrome), `BlogPostLayout.astro`.
- Public pages: `index`, `subject/[subject]`, `view/[...path]` + `view/[id]`, `bits/`, `blog/` (+ `tag/`), `bookmarks`, `account`, `support`, `contact`, `about`, `privacy`, `terms`, `disclaimer`, `auth/signin`, `auth/verify-email`, `404`, `500`.
- SEO endpoints: `search-index.json.ts`, `sitemap.xml.ts`.
- Admin: `backstage/` — `index` (dashboard), `users`, `comments`, `supporters`, `tags`, `settings`. Gated by admin role and served under a stricter enforcing CSP.

### F. Database Schema & Migrations (`src/db/`)
- `src/db/schema.sql` — Single source of truth for D1 tables: users, identities, entitlements, verification/refresh tokens, auth events, collections, bookmarks, reading & topic progress, comments (votes, reports), admin users, page feedback, blog likes/follows, chatbot usage/requests/questions, app settings, bit reactions, supporters, tags, subject tags, subject & lecture settings.
- `src/db/migrations/` — Versioned migration files (002–018) documenting each schema change.
- Migrations apply the whole idempotent `schema.sql` via `npm run db:migrate:*` — individual migration files are records, not run one-by-one.

### G. Styling System (`src/styles/`)
- `src/styles/tokens.css` — **Primary design tokens** (colors, typography, theme variables).
- `src/styles/global.css` — Tailwind imports and global base layer.
- `src/styles/lecture-notes.css`, `prose.css`, `chatbot.css`, `bits.css`, `blog.css` — Per-subsystem formatting rules.

---

## 3. Critical Rules for AI Agents

1. **Never Search or Read Giant Generated Files:**
   - `worker-configuration.d.ts` (~566 KB) — Cloudflare auto-generated types (regenerate with `npm run generate-types`).
   - `.*-upload-cache.json` — Synchronization cache files.
   - `dist/`, `.astro/`, `.wrangler/`, `playwright-report/`, `.pytest_cache/` — Build artifacts.

2. **Design Tokens Over Hardcoded CSS:**
   - Always reference CSS variables defined in `src/styles/tokens.css` or Tailwind theme utility classes. Do not hardcode random hex values in markup.

3. **Database Interaction Standards:**
   - Use Cloudflare D1 prepared statements. Routes resolve bindings with `getEnv()` and pass `env.DB` into `src/lib/` services:
     ```ts
     const env = await getEnv(context);
     const result = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
     ```
   - Keep SQL queries inside `src/lib/` service files, not inline inside Astro page templates.

4. **Component Modularity (Avoid Bloat):**
   - When adding features to large files (like `CommentsSection.astro` or `support.astro`), extract complex client scripts or child UI chunks into `src/lib/`, `public/*.js`, or subcomponents instead of inlining hundreds of new lines.

5. **Respect Visibility Controls:**
   - Anything that lists, searches, sitemaps, or deep-links subjects/lectures must filter through `subjectVisibility.ts` + `lectureVisibility.ts`. Hidden lectures must remain invisible to non-admins, including on direct URLs.

6. **Security Guards on Public Endpoints:**
   - Auth, contact, and chatbot POST endpoints require CSRF checks and Turnstile verification where applicable (`src/lib/auth/csrf.ts`, `turnstile.ts`), and are rate-limited via the Cloudflare rate limiter bindings.
   - All user-generated content (comments, feedback) must pass through `src/lib/moderation/`.
   - `src/middleware.ts` applies a report-only CSP to content pages and a stricter enforcing CSP on auth/admin routes — update it when adding new external scripts or styles.

---

## 4. Key Verification Commands

```bash
# Full build verification (astro check + build + theme color audit)
npm run build

# Verify TypeScript & Astro types only
npx astro check

# Run unit tests (Vitest)
npm test

# Run end-to-end tests (Playwright)
npm run test:e2e

# Regenerate worker-configuration.d.ts after binding changes
npm run generate-types

# Apply schema.sql to the local D1 database (use db:migrate:remote for prod)
npm run db:migrate:local

# Upload content bundles to R2
npm run upload-notes   # also: upload-blog, upload-bits, upload-companion

# Report revision-sheet coverage (add --missing to list gaps)
npm run revision:status -- --missing

# Scaffold new content
npm run blog:new       # also: bits:new
```
