-- ─── Study Features: Quiz Attempts, Revision Progress, Chatbot RLHF, User Notes ──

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
