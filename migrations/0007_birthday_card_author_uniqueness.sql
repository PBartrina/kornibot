ALTER TABLE birthday_cards
  ADD COLUMN deleting_at TEXT;

ALTER TABLE birthday_cards
  ADD COLUMN delete_token TEXT;

UPDATE birthday_cards
SET state = 'disabled',
    disabled_at = COALESCE(disabled_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
WHERE scope_type = 'member'
  AND state = 'available'
  AND EXISTS (
    SELECT 1
    FROM birthday_cards AS newer
    WHERE newer.scope_type = 'member'
      AND newer.state = 'available'
      AND newer.user_id = birthday_cards.user_id
      AND newer.uploaded_by_user_id = birthday_cards.uploaded_by_user_id
      AND (
        newer.uploaded_at > birthday_cards.uploaded_at
        OR (newer.uploaded_at = birthday_cards.uploaded_at AND newer.id > birthday_cards.id)
      )
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_birthday_cards_member_author_available_unique
  ON birthday_cards(user_id, uploaded_by_user_id)
  WHERE scope_type = 'member'
    AND state = 'available';
