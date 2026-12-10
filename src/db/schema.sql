-- ═══════════════════════════════════════════════════════════════════════════════
-- BitsNotes Auth & User Features Schema
-- Run: wrangler d1 execute bitsnotes_auth --file=src/db/schema.sql --remote
-- ═══════════════════════════════════════════════════════════════════════════════

-- ─── Auth: Users ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id              TEXT PRIMARY KEY,            -- UUID v7
  email           TEXT NOT NULL UNIQUE,
  email_verified_at INTEGER,                   -- NULL until verified
  display_name    TEXT,
  avatar_url      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',  -- pending|active|suspended|deleted
  -- Backup email (WILP 2025 cohort only). Existing DBs: apply migrations/008_backup_email.sql
  -- which also creates the partial unique index idx_users_backup_email_verified.
  backup_email             TEXT,
  backup_email_verified_at INTEGER,
  -- Tags and timed access (migrations/012_user_tags_and_access.sql)
  tags                     TEXT NOT NULL DEFAULT 'normal',  -- 'batchmate' | 'normal'
  access_expires_at        INTEGER DEFAULT 1805155199999,   -- Epoch ms when access expires (15 March 2027 23:59:59.999 UTC)
  chatbot_limit            INTEGER DEFAULT NULL              -- Daily chatbot limit override (NULL = default 20)
);

-- ─── Auth: OAuth Identities ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS identities (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider        TEXT NOT NULL,               -- 'google' | 'github'
  provider_uid    TEXT NOT NULL,               -- provider's stable user id
  created_at      INTEGER NOT NULL,
  UNIQUE(provider, provider_uid)
);

-- ─── Auth: Entitlements ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS entitlements (
  user_id         TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tier            TEXT NOT NULL DEFAULT 'free',   -- free|pro|...
  expires_at      INTEGER,                        -- NULL = never expires
  source          TEXT NOT NULL DEFAULT 'manual',  -- manual|stripe|...
  updated_at      INTEGER NOT NULL
);

-- ─── Auth: Email Verification Tokens ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS verification_tokens (
  token_hash      TEXT PRIMARY KEY,            -- SHA-256 of token
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose         TEXT NOT NULL,               -- 'signup' | 'email_change'
  expires_at      INTEGER NOT NULL,
  consumed_at     INTEGER,
  created_at      INTEGER NOT NULL
);

-- ─── Auth: Refresh Tokens ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash      TEXT PRIMARY KEY,            -- SHA-256 of opaque token
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  revoked_at      INTEGER,
  replaced_by     TEXT                         -- token_hash of successor after rotation
);

-- ─── Auth: Audit Log ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS auth_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         TEXT,
  event           TEXT NOT NULL,               -- signup|login|logout|verify|failed_login|...
  provider        TEXT,
  ip              TEXT,
  ua              TEXT,
  created_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_identities_provider_uid ON identities(provider, provider_uid);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_backup_email_verified ON users(backup_email) WHERE backup_email_verified_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_auth_events_user ON auth_events(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user ON refresh_tokens(user_id);

-- ─── Bookmarks & Collections ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS collections (
  id              TEXT PRIMARY KEY,            -- UUID v7
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  sort_order      INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  UNIQUE(user_id, name)
);

CREATE TABLE IF NOT EXISTS bookmarks (
  id              TEXT PRIMARY KEY,            -- UUID v7
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  collection_id   TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  subject         TEXT NOT NULL,
  lecture         TEXT NOT NULL,
  display_name    TEXT NOT NULL,
  created_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bookmarks_user ON bookmarks(user_id);
CREATE INDEX IF NOT EXISTS idx_bookmarks_coll ON bookmarks(user_id, collection_id);
CREATE INDEX IF NOT EXISTS idx_collections_user ON collections(user_id);

-- ─── Reading Progress ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS reading_progress (
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject         TEXT NOT NULL,
  lecture         TEXT NOT NULL,
  read_pct        INTEGER NOT NULL DEFAULT 0,  -- 0-100, max scroll ever reached
  last_read_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, subject, lecture)
);

CREATE TABLE IF NOT EXISTS topic_progress (
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject         TEXT NOT NULL,
  lecture         TEXT NOT NULL,
  topic_id        TEXT NOT NULL,
  read_pct        INTEGER NOT NULL DEFAULT 0,  -- 0-100
  last_read_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, subject, lecture, topic_id)
);

-- ─── Engagement: Comments (Phase 4) ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS comments (
  id                TEXT PRIMARY KEY,
  page_type         TEXT NOT NULL,
  subject           TEXT NOT NULL,
  lecture           TEXT,
  parent_id         TEXT,                        -- Self-referential: NULL = top-level, else a comment id (reply)
  depth             INTEGER NOT NULL DEFAULT 0,  -- Nesting depth (0 = top-level)
  display_name      TEXT NOT NULL,
  body              TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'published',
  moderation_reason TEXT,
  author_token_hash TEXT NOT NULL,
  author_user_id    TEXT,                        -- NULL for anon; user.id when signed in
  author_email_hash TEXT,                        -- SHA-256 of email+secret when signed in (privacy-safe tracking)
  score             INTEGER NOT NULL DEFAULT 0,  -- Net votes (up − down)
  report_count      INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  deleted_at        INTEGER
);

CREATE INDEX IF NOT EXISTS idx_comments_parent
  ON comments (parent_id, created_at ASC);

-- ─── Comment Votes (Reddit-style up/down) ─────────────────────────────────
CREATE TABLE IF NOT EXISTS comment_votes (
  id            TEXT PRIMARY KEY,
  comment_id    TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  voter_hash    TEXT NOT NULL,                   -- Hashed visitor id or user id
  value         INTEGER NOT NULL,                -- 1 (up) | -1 (down)
  created_at    INTEGER NOT NULL,
  UNIQUE(comment_id, voter_hash)
);

CREATE INDEX IF NOT EXISTS idx_comment_votes_comment
  ON comment_votes (comment_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_comments_page
  ON comments (page_type, subject, lecture, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_status
  ON comments (status, created_at DESC);

CREATE TABLE IF NOT EXISTS comment_reports (
  id            TEXT PRIMARY KEY,
  comment_id    TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  reporter_hash TEXT NOT NULL,
  reason        TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  UNIQUE(comment_id, reporter_hash)
);

CREATE INDEX IF NOT EXISTS idx_comment_reports_comment
  ON comment_reports (comment_id, created_at DESC);

CREATE TABLE IF NOT EXISTS admin_users (
  user_id     TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_users_created
  ON admin_users (created_at DESC);

-- ─── Engagement: Page Feedback (Phase 5) ─────────────────────────────────
CREATE TABLE IF NOT EXISTS page_feedback (
  id            TEXT PRIMARY KEY,                 -- UUID v7
  page_type     TEXT NOT NULL,                    -- 'lecture' | 'subject'
  subject       TEXT NOT NULL,                    -- Manifest subject name
  lecture       TEXT,                             -- Folder name; NULL for subject page
  visitor_hash  TEXT NOT NULL,                    -- HMAC of functional visitor cookie
  value         INTEGER NOT NULL,                 -- 1 useful / -1 not yet
  reason        TEXT,                             -- Optional, <=300 chars, NOT public in v1
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE(page_type, subject, lecture, visitor_hash)
);

CREATE INDEX IF NOT EXISTS idx_feedback_page
  ON page_feedback (page_type, subject, lecture, value);
CREATE INDEX IF NOT EXISTS idx_feedback_visitor
  ON page_feedback (visitor_hash, page_type, subject, lecture);

-- ─── Blog Likes ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS blog_likes (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slug          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  UNIQUE(user_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_blog_likes_slug ON blog_likes(slug);
CREATE INDEX IF NOT EXISTS idx_blog_likes_user ON blog_likes(user_id);

-- ─── Blog Follows ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS blog_follows (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  author        TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  UNIQUE(user_id, author)
);

CREATE INDEX IF NOT EXISTS idx_blog_follows_author ON blog_follows(author);
CREATE INDEX IF NOT EXISTS idx_blog_follows_user ON blog_follows(user_id);

-- ─── Chatbot Usage Tracking ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS chatbot_usage (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  usage_date    TEXT NOT NULL,             -- YYYY-MM-DD (UTC daily period) or legacy YYYY-MM
  message_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, usage_date)
);

CREATE INDEX IF NOT EXISTS idx_chatbot_usage_date
  ON chatbot_usage (usage_date, user_id);

-- ─── Chatbot Request Tracking ──────────────────────────────────────────────
-- One row per request lifecycle (pending → success/error). The question text
-- lives in chatbot_questions and joins 1:1 on request_id. Chatbot responses are
-- never stored. `reserved` marks rows that hold a daily quota slot.
CREATE TABLE IF NOT EXISTS chatbot_requests (
  request_id        TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id   TEXT,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'success', 'error')),
  error_code        TEXT,
  http_status       INTEGER,
  model             TEXT,
  usage_month       TEXT NOT NULL,                    -- YYYY-MM-DD (UTC quota day; legacy rows may be YYYY-MM)
  created_at        INTEGER NOT NULL,
  finished_at       INTEGER,
  latency_ms        INTEGER,
  prompt_tokens     INTEGER,
  completion_tokens INTEGER,
  reserved          INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_chatbot_requests_user_month
  ON chatbot_requests (user_id, usage_month, status);

CREATE INDEX IF NOT EXISTS idx_chatbot_requests_month_status
  ON chatbot_requests (usage_month, status);

CREATE INDEX IF NOT EXISTS idx_chatbot_requests_status_created
  ON chatbot_requests (status, created_at);

CREATE INDEX IF NOT EXISTS idx_chatbot_requests_user_created
  ON chatbot_requests (user_id, created_at);

CREATE INDEX IF NOT EXISTS idx_chatbot_requests_conversation
  ON chatbot_requests (conversation_id);

CREATE INDEX IF NOT EXISTS idx_chatbot_requests_created
  ON chatbot_requests (created_at);

CREATE TABLE IF NOT EXISTS chatbot_questions (
  request_id       TEXT PRIMARY KEY REFERENCES chatbot_requests(request_id) ON DELETE CASCADE,
  conversation_id  TEXT NOT NULL,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question_text    TEXT NOT NULL,
  turn_index       INTEGER NOT NULL DEFAULT 0,
  subject          TEXT,
  lecture_folder   TEXT,
  lecture_title    TEXT,
  lecture_number   INTEGER,
  include_textbook INTEGER NOT NULL DEFAULT 1,
  page_url         TEXT,
  created_at       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chatbot_questions_conversation
  ON chatbot_questions (conversation_id, created_at);

CREATE INDEX IF NOT EXISTS idx_chatbot_questions_subject
  ON chatbot_questions (subject, created_at);

CREATE INDEX IF NOT EXISTS idx_chatbot_questions_user
  ON chatbot_questions (user_id, created_at);

CREATE INDEX IF NOT EXISTS idx_chatbot_questions_created
  ON chatbot_questions (created_at);

-- ─── App Settings (admin-managed key/value) ────────────────────────────────
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
);

-- ─── Bit Reactions ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS bit_reactions (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slug          TEXT NOT NULL,
  emoji         TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  UNIQUE(user_id, slug, emoji)
);

CREATE INDEX IF NOT EXISTS idx_bit_reactions_slug ON bit_reactions(slug);
CREATE INDEX IF NOT EXISTS idx_bit_reactions_user ON bit_reactions(user_id);

-- ─── Supporters (Wall of Gratitude) ────────────────────────────────────────
-- Managed from /admin at runtime so new backers appear instantly (no redeploy).
-- Mirrors `src/db/migrations/007_supporters.sql`.
CREATE TABLE IF NOT EXISTS supporters (
  id             TEXT PRIMARY KEY,                  -- UUID v7
  name           TEXT NOT NULL,
  tier           TEXT NOT NULL DEFAULT 'supporter', -- chai|fuel|meal|sponsor|supporter
  tier_label     TEXT,                              -- Optional display override
  message        TEXT,                              -- Optional public note
  avatar_url     TEXT,
  supporter_date TEXT,                              -- Free-form, e.g. '2026-09'
  created_at     INTEGER NOT NULL,                  -- Epoch ms; drives newest-first order
  created_by     TEXT,                              -- Admin user id that added the row
  lectures_contributed INTEGER DEFAULT 0,           -- Number of lectures contributed
  UNIQUE(name)
);

CREATE INDEX IF NOT EXISTS idx_supporters_created
  ON supporters (created_at DESC);

-- Seed the backers that previously lived in `src/data/supporters.ts`.
-- Fixed ids + INSERT OR IGNORE keep this idempotent.
INSERT OR IGNORE INTO supporters (id, name, tier, tier_label, created_at, created_by)
VALUES
  ('0199a000-0000-7000-8000-000000000001', 'Tanu Tapli',  'supporter', 'Supporter', 1757000000000, NULL),
  ('0199a000-0000-7000-8000-000000000002', 'Rajat Singh', 'supporter', 'Supporter', 1757000001000, NULL),
  ('0199a000-0000-7000-8000-000000000003', 'Chinmay Das', 'supporter', 'Supporter', 1757000002000, NULL);

-- ─── Subject Tags & Section Organization ──────────────────────────────────
-- Managed dynamically by admin from /admin.
-- Mirrors `src/db/migrations/009_subject_tags.sql`.
CREATE TABLE IF NOT EXISTS tags (
  id            TEXT PRIMARY KEY,                  -- UUID v7
  name          TEXT NOT NULL UNIQUE,              -- Display name (e.g. 'Featured', 'Semester 2')
  slug          TEXT NOT NULL UNIQUE,              -- Slug for URL anchors / keys (e.g. 'featured')
  description   TEXT,                              -- Subtitle/description shown under section header
  color         TEXT NOT NULL DEFAULT 'accent',    -- Badge color theme: accent, amber, emerald, blue, purple, rose, cyan
  display_order INTEGER NOT NULL DEFAULT 0,        -- Homepage section order (lower = higher up)
  is_visible    INTEGER NOT NULL DEFAULT 1,        -- 1 = shown on homepage, 0 = hidden/draft
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tags_order
  ON tags (display_order ASC, created_at ASC);

CREATE TABLE IF NOT EXISTS subject_tags (
  id            TEXT PRIMARY KEY,                  -- UUID v7
  subject_name  TEXT NOT NULL,                     -- Canonical subject/folder name
  tag_id        TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  display_order INTEGER NOT NULL DEFAULT 0,        -- Subject ordering within this tag section
  created_at    INTEGER NOT NULL,
  UNIQUE(subject_name, tag_id)
);

CREATE INDEX IF NOT EXISTS idx_subject_tags_tag
  ON subject_tags (tag_id, display_order ASC);

CREATE INDEX IF NOT EXISTS idx_subject_tags_subject
  ON subject_tags (subject_name);

INSERT OR IGNORE INTO tags (id, name, slug, description, color, display_order, is_visible, created_at, updated_at)
VALUES
  ('0199c000-0000-7000-8000-000000000001', 'Featured', 'featured', 'Core recommended subjects and flagship lecture notes.', 'amber', 0, 1, 1757000000000, 1757000000000),
  ('0199c000-0000-7000-8000-000000000002', 'Semester 2', 'semester-2', 'Second semester postgraduate AI & ML modules.', 'emerald', 1, 1, 1757000001000, 1757000001000),
  ('0199c000-0000-7000-8000-000000000003', 'Semester 1', 'semester-1', 'First semester foundational courses and prerequisites.', 'blue', 2, 1, 1757000002000, 1757000002000),
  ('0199c000-0000-7000-8000-000000000004', 'Basics', 'basics', 'Introductory and refresher materials.', 'purple', 3, 1, 1757000003000, 1757000003000);

-- ─── Subject Visibility (Hidden / Draft Subjects) ──────────────────────────
-- Managed by admins from /backstage/tags.
-- Allows hiding a subject and all its lectures completely from non-admin users.
-- Hidden subjects (is_public = 0) are completely invisible to non-admins
-- and only viewable by admins for previewing.
CREATE TABLE IF NOT EXISTS subject_settings (
  subject_name        TEXT PRIMARY KEY,            -- Canonical subject folder name
  is_public           INTEGER NOT NULL DEFAULT 1,  -- 1 = public to everyone, 0 = hidden (admin preview only)
  hide_new_lectures   INTEGER NOT NULL DEFAULT 0,  -- 1 = lectures without an explicit lecture_settings row are hidden
  updated_at          INTEGER NOT NULL,
  updated_by          TEXT                         -- Admin user_id who modified it
);

CREATE INDEX IF NOT EXISTS idx_subject_settings_public
  ON subject_settings (is_public);

-- ─── Lecture Visibility (Hidden / Draft Lectures) ────────────────────────────
-- Managed by admins from /backstage/tags.
-- Allows hiding individual lectures within an otherwise public subject.
-- Hidden lectures are completely invisible to non-admins (listings, search,
-- sitemap, bookmarks and direct URLs) but remain previewable by admins.
-- Mirrors `src/db/migrations/017_lecture_visibility.sql`.
CREATE TABLE IF NOT EXISTS lecture_settings (
  subject_name   TEXT NOT NULL,                    -- Canonical subject folder name
  lecture_folder TEXT NOT NULL,                    -- Canonical lecture folder name (stable identifier)
  is_public      INTEGER NOT NULL DEFAULT 1,       -- 1 = public to everyone, 0 = hidden (admin preview only)
  updated_at     INTEGER NOT NULL,
  updated_by     TEXT,                             -- Admin user_id who modified it
  PRIMARY KEY (subject_name, lecture_folder)
);

CREATE INDEX IF NOT EXISTS idx_lecture_settings_public
  ON lecture_settings (is_public);

CREATE INDEX IF NOT EXISTS idx_lecture_settings_subject
  ON lecture_settings (subject_name);

-- ─── Study Features: Quiz Attempts, Revision Progress, Chatbot RLHF, User Notes ──
-- Mirrors `src/db/migrations/019_study_features.sql`.
CREATE TABLE IF NOT EXISTS quiz_attempts (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject       TEXT NOT NULL,
  lecture       TEXT NOT NULL,
  score         INTEGER NOT NULL,
  total         INTEGER NOT NULL,
  wrong_indices TEXT NOT NULL DEFAULT '[]',
  created_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_quiz_attempts_user_lec
  ON quiz_attempts (user_id, subject, lecture, created_at DESC);

CREATE TABLE IF NOT EXISTS revision_progress (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject    TEXT NOT NULL,
  card_key   TEXT NOT NULL,
  checked    INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, subject, card_key)
);

CREATE INDEX IF NOT EXISTS idx_revision_progress_user_subj
  ON revision_progress (user_id, subject);

CREATE TABLE IF NOT EXISTS chatbot_feedback (
  id         TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES chatbot_requests(request_id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating     INTEGER NOT NULL CHECK (rating IN (-1, 1)),
  reason     TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(request_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_chatbot_feedback_created
  ON chatbot_feedback (created_at DESC);

CREATE TABLE IF NOT EXISTS user_notes (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject    TEXT NOT NULL,
  lecture    TEXT NOT NULL,
  topic_slug TEXT NOT NULL DEFAULT '',
  body       TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(user_id, subject, lecture, topic_slug)
);

CREATE INDEX IF NOT EXISTS idx_user_notes_user_lec
  ON user_notes (user_id, subject, lecture);



