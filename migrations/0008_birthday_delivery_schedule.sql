CREATE TABLE birthday_send_log_next (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  celebration_date TEXT NOT NULL,
  is_initial INTEGER NOT NULL DEFAULT 0,
  scheduled_at TEXT NOT NULL,
  status TEXT NOT NULL,
  birthday_card_id INTEGER,
  birthday_card_author_user_id INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  claimed_at TEXT,
  next_attempt_at TEXT,
  telegram_message_id INTEGER,
  sent_at TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
  FOREIGN KEY (birthday_card_id) REFERENCES birthday_cards(id) ON DELETE SET NULL
);

INSERT INTO birthday_send_log_next (
  user_id,
  celebration_date,
  is_initial,
  scheduled_at,
  status,
  birthday_card_id,
  birthday_card_author_user_id,
  attempt_count,
  telegram_message_id,
  sent_at,
  error_message,
  created_at
)
SELECT
  user_id,
  celebration_date,
  1,
  COALESCE(sent_at, celebration_date || 'T00:00:00.000Z'),
  status,
  birthday_card_id,
  (
    SELECT birthday_cards.uploaded_by_user_id
    FROM birthday_cards
    WHERE birthday_cards.id = birthday_send_log.birthday_card_id
  ),
  CASE WHEN status IN ('sent', 'failed') THEN 1 ELSE 0 END,
  telegram_message_id,
  sent_at,
  error_message,
  COALESCE(sent_at, celebration_date || 'T00:00:00.000Z')
FROM birthday_send_log;

DROP TABLE birthday_send_log;

ALTER TABLE birthday_send_log_next RENAME TO birthday_send_log;

CREATE UNIQUE INDEX idx_birthday_send_log_initial_unique
  ON birthday_send_log(user_id, celebration_date)
  WHERE is_initial = 1;

CREATE UNIQUE INDEX idx_birthday_send_log_card_unique
  ON birthday_send_log(birthday_card_id)
  WHERE birthday_card_id IS NOT NULL
    AND status IN ('pending', 'failed', 'sending', 'sent');

CREATE UNIQUE INDEX idx_birthday_send_log_member_author_date_unique
  ON birthday_send_log(user_id, celebration_date, birthday_card_author_user_id)
  WHERE birthday_card_author_user_id IS NOT NULL;

CREATE UNIQUE INDEX idx_birthday_send_log_user_slot_unique
  ON birthday_send_log(user_id, scheduled_at);

CREATE INDEX idx_birthday_send_log_due
  ON birthday_send_log(status, celebration_date, next_attempt_at, scheduled_at);
