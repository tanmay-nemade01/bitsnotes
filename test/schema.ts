/**
 * Test-only schema for the engagement tables (comments, feedback, admin).
 *
 * This mirrors `src/db/schema.sql` but uses SQLite-compatible syntax so it
 * can run against better-sqlite3 in-memory. The production schema is the
 * source of truth; this file must be kept in sync with the engagement
 * section of `src/db/schema.sql`.
 */

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id              TEXT PRIMARY KEY,
  email           TEXT NOT NULL UNIQUE,
  email_verified_at INTEGER,
  display_name    TEXT,
  avatar_url      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',
  backup_email    TEXT,
  backup_email_verified_at INTEGER,
  tags            TEXT NOT NULL DEFAULT 'normal',
  access_expires_at INTEGER DEFAULT 1805155199999,
  chatbot_limit     INTEGER DEFAULT NULL
);

CREATE TABLE IF NOT EXISTS entitlements (
  user_id         TEXT PRIMARY KEY,
  tier            TEXT NOT NULL DEFAULT 'free',
  expires_at      INTEGER,
  source          TEXT NOT NULL DEFAULT 'manual',
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS identities (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider        TEXT NOT NULL,
  provider_uid    TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  UNIQUE(provider, provider_uid)
);

CREATE TABLE IF NOT EXISTS verification_tokens (
  token_hash      TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose         TEXT NOT NULL,
  expires_at      INTEGER NOT NULL,
  consumed_at     INTEGER,
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash      TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  revoked_at      INTEGER,
  replaced_by     TEXT
);

CREATE TABLE IF NOT EXISTS auth_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         TEXT,
  event           TEXT NOT NULL,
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

CREATE TABLE IF NOT EXISTS admin_users (
  user_id     TEXT PRIMARY KEY,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS comments (
  id                TEXT PRIMARY KEY,
  page_type         TEXT NOT NULL,
  subject           TEXT NOT NULL,
  lecture           TEXT,
  parent_id         TEXT,
  depth             INTEGER NOT NULL DEFAULT 0,
  display_name      TEXT NOT NULL,
  body              TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'published',
  moderation_reason TEXT,
  author_token_hash TEXT NOT NULL,
  author_user_id    TEXT,
  author_email_hash TEXT,
  score             INTEGER NOT NULL DEFAULT 0,
  report_count      INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  deleted_at        INTEGER
);

CREATE INDEX IF NOT EXISTS idx_comments_page
  ON comments (page_type, subject, lecture, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_status
  ON comments (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_parent
  ON comments (parent_id, created_at ASC);

CREATE TABLE IF NOT EXISTS comment_votes (
  id            TEXT PRIMARY KEY,
  comment_id    TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  voter_hash    TEXT NOT NULL,
  value         INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  UNIQUE(comment_id, voter_hash)
);

CREATE INDEX IF NOT EXISTS idx_comment_votes_comment
  ON comment_votes (comment_id, created_at DESC);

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

CREATE TABLE IF NOT EXISTS page_feedback (
  id            TEXT PRIMARY KEY,
  page_type     TEXT NOT NULL,
  subject       TEXT NOT NULL,
  lecture       TEXT,
  visitor_hash  TEXT NOT NULL,
  value         INTEGER NOT NULL,
  reason        TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE(page_type, subject, lecture, visitor_hash)
);

CREATE INDEX IF NOT EXISTS idx_feedback_page
  ON page_feedback (page_type, subject, lecture, value);
CREATE INDEX IF NOT EXISTS idx_feedback_visitor
  ON page_feedback (visitor_hash, page_type, subject, lecture);

CREATE TABLE IF NOT EXISTS reading_progress (
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject         TEXT NOT NULL,
  lecture         TEXT NOT NULL,
  read_pct        INTEGER NOT NULL DEFAULT 0,
  last_read_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, subject, lecture)
);

CREATE TABLE IF NOT EXISTS topic_progress (
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject         TEXT NOT NULL,
  lecture         TEXT NOT NULL,
  topic_id        TEXT NOT NULL,
  read_pct        INTEGER NOT NULL DEFAULT 0,
  last_read_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, subject, lecture, topic_id)
);

CREATE TABLE IF NOT EXISTS collections (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  sort_order      INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  UNIQUE(user_id, name)
);

CREATE TABLE IF NOT EXISTS bookmarks (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  collection_id   TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  subject         TEXT NOT NULL,
  lecture         TEXT NOT NULL,
  display_name    TEXT NOT NULL,
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bit_reactions (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slug          TEXT NOT NULL,
  emoji         TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  UNIQUE(user_id, slug, emoji)
);

CREATE TABLE IF NOT EXISTS blog_likes (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slug          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  UNIQUE(user_id, slug)
);

CREATE TABLE IF NOT EXISTS blog_follows (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  author        TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  UNIQUE(user_id, author)
);

CREATE TABLE IF NOT EXISTS supporters (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  tier           TEXT NOT NULL DEFAULT 'supporter',
  tier_label     TEXT,
  message        TEXT,
  avatar_url     TEXT,
  supporter_date TEXT,
  created_at     INTEGER NOT NULL,
  created_by     TEXT,
  lectures_contributed INTEGER DEFAULT 0,
  UNIQUE(name)
);

CREATE TABLE IF NOT EXISTS chatbot_usage (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  usage_date    TEXT NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, usage_date)
);

CREATE TABLE IF NOT EXISTS chatbot_requests (
  request_id        TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id   TEXT,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'success', 'error')),
  error_code        TEXT,
  http_status       INTEGER,
  model             TEXT,
  usage_month       TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  finished_at       INTEGER,
  latency_ms        INTEGER,
  prompt_tokens     INTEGER,
  completion_tokens INTEGER,
  reserved          INTEGER NOT NULL DEFAULT 0
);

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

CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS tags (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,
  slug          TEXT NOT NULL UNIQUE,
  description   TEXT,
  color         TEXT NOT NULL DEFAULT 'accent',
  display_order INTEGER NOT NULL DEFAULT 0,
  is_visible    INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS subject_tags (
  id            TEXT PRIMARY KEY,
  subject_name  TEXT NOT NULL,
  tag_id        TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  UNIQUE(subject_name, tag_id)
);

CREATE TABLE IF NOT EXISTS subject_settings (
  subject_name        TEXT PRIMARY KEY,
  is_public           INTEGER NOT NULL DEFAULT 1,
  hide_new_lectures   INTEGER NOT NULL DEFAULT 0,
  updated_at          INTEGER NOT NULL,
  updated_by          TEXT
);

CREATE TABLE IF NOT EXISTS lecture_settings (
  subject_name   TEXT NOT NULL,
  lecture_folder TEXT NOT NULL,
  is_public      INTEGER NOT NULL DEFAULT 1,
  updated_at     INTEGER NOT NULL,
  updated_by     TEXT,
  PRIMARY KEY (subject_name, lecture_folder)
);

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
`;

