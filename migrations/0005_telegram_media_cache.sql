CREATE TABLE IF NOT EXISTS telegram_media_cache (
  media_kind TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  file_name TEXT NOT NULL,
  file_id TEXT NOT NULL,
  file_unique_id TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (media_kind, content_sha256)
);
