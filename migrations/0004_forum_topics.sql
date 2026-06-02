CREATE TABLE IF NOT EXISTS forum_topics (
  chat_id INTEGER NOT NULL,
  message_thread_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  is_closed INTEGER NOT NULL DEFAULT 0,
  is_hidden INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_observed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_event_id INTEGER,
  PRIMARY KEY (chat_id, message_thread_id)
);

CREATE INDEX IF NOT EXISTS idx_forum_topics_chat_active_name
  ON forum_topics(chat_id, is_closed, is_hidden, name);

CREATE INDEX IF NOT EXISTS idx_forum_topics_last_observed
  ON forum_topics(chat_id, last_observed_at DESC);
