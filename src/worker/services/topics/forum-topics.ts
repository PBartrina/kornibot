import type { NormalizedMessageUpdate } from "../telegram/normalize-update";

type D1DatabaseLike = Pick<D1Database, "prepare">;

export type ForumTopicRow = {
  messageThreadId: number;
  name: string;
};

type ForumTopicRecord = {
  message_thread_id: number;
  name: string;
};

const ACTIVE_TOPIC_WINDOW_MONTHS = 1;

export async function projectForumTopicFromMessage(
  db: D1DatabaseLike,
  update: NormalizedMessageUpdate,
  rawEventId: number,
): Promise<void> {
  if (update.messageThreadId !== null) {
    await touchObservedTopic(db, update);
  }

  const event = update.forumTopicEvent;
  if (!event || event.messageThreadId === null) {
    return;
  }

  if (event.eventType === "created" && event.name) {
    if (event.source === "reply_root") {
      await db.prepare(`
          INSERT OR IGNORE INTO forum_topics (
            chat_id,
            message_thread_id,
            name,
            is_closed,
            is_hidden,
            created_at,
            last_observed_at,
            updated_at,
            last_event_id
          )
          VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?)
        `)
        .bind(
          update.chatId,
          event.messageThreadId,
          event.name,
          update.observedAt,
          update.observedAt,
          update.observedAt,
          rawEventId,
        )
        .run();
      return;
    }

    await db.prepare(`
        INSERT INTO forum_topics (
          chat_id,
          message_thread_id,
          name,
          is_closed,
          is_hidden,
          created_at,
          last_observed_at,
          updated_at,
          last_event_id
        )
        VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?)
        ON CONFLICT(chat_id, message_thread_id) DO UPDATE SET
          name = excluded.name,
          is_closed = 0,
          is_hidden = 0,
          created_at = forum_topics.created_at,
          last_observed_at = excluded.last_observed_at,
          updated_at = excluded.updated_at,
          last_event_id = excluded.last_event_id
      `)
      .bind(
        update.chatId,
        event.messageThreadId,
        event.name,
        update.observedAt,
        update.observedAt,
        update.observedAt,
        rawEventId,
      )
      .run();
    return;
  }

  if (event.eventType === "edited") {
    if (!event.name) {
      return;
    }

    await db.prepare(`
        INSERT INTO forum_topics (
          chat_id,
          message_thread_id,
          name,
          is_closed,
          is_hidden,
          created_at,
          last_observed_at,
          updated_at,
          last_event_id
        )
        VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?)
        ON CONFLICT(chat_id, message_thread_id) DO UPDATE SET
          name = excluded.name,
          last_observed_at = excluded.last_observed_at,
          updated_at = excluded.updated_at,
          last_event_id = excluded.last_event_id
      `)
      .bind(
        update.chatId,
        event.messageThreadId,
        event.name,
        update.observedAt,
        update.observedAt,
        update.observedAt,
        rawEventId,
      )
      .run();
    return;
  }

  if (event.eventType === "closed" || event.eventType === "reopened") {
    await db.prepare(`
        UPDATE forum_topics
        SET is_closed = ?,
            last_observed_at = ?,
            updated_at = ?,
            last_event_id = ?
        WHERE chat_id = ?
          AND message_thread_id = ?
      `)
      .bind(
        event.eventType === "closed" ? 1 : 0,
        update.observedAt,
        update.observedAt,
        rawEventId,
        update.chatId,
        event.messageThreadId,
      )
      .run();
  }
}

export async function listActiveForumTopics(
  db: D1DatabaseLike,
  chatId: number,
  now = new Date(),
): Promise<ForumTopicRow[]> {
  const activeSince = topicActivityCutoff(now);
  const rows = await db.prepare(`
      SELECT message_thread_id, name
      FROM forum_topics
      WHERE chat_id = ?
        AND is_closed = 0
        AND is_hidden = 0
        AND last_observed_at IS NOT NULL
        AND last_observed_at >= ?
      ORDER BY name COLLATE NOCASE ASC, message_thread_id ASC
    `)
    .bind(chatId, activeSince)
    .all<ForumTopicRecord>();

  return rows.results.map((row) => ({
    messageThreadId: row.message_thread_id,
    name: row.name,
  }));
}

export async function getActiveForumTopic(
  db: D1DatabaseLike,
  chatId: number,
  messageThreadId: number,
  now = new Date(),
): Promise<ForumTopicRow | null> {
  const activeSince = topicActivityCutoff(now);
  const row = await db.prepare(`
      SELECT message_thread_id, name
      FROM forum_topics
      WHERE chat_id = ?
        AND message_thread_id = ?
        AND is_closed = 0
        AND is_hidden = 0
        AND last_observed_at IS NOT NULL
        AND last_observed_at >= ?
      LIMIT 1
    `)
    .bind(chatId, messageThreadId, activeSince)
    .first<ForumTopicRecord>();

  return row
    ? {
      messageThreadId: row.message_thread_id,
      name: row.name,
    }
    : null;
}

export async function hideForumTopic(
  db: D1DatabaseLike,
  chatId: number,
  messageThreadId: number,
): Promise<void> {
  await db.prepare(`
      UPDATE forum_topics
      SET is_hidden = 1,
          updated_at = ?
      WHERE chat_id = ?
        AND message_thread_id = ?
    `)
    .bind(new Date().toISOString(), chatId, messageThreadId)
    .run();
}

async function touchObservedTopic(db: D1DatabaseLike, update: NormalizedMessageUpdate): Promise<void> {
  await db.prepare(`
      UPDATE forum_topics
      SET last_observed_at = ?,
          updated_at = ?
      WHERE chat_id = ?
        AND message_thread_id = ?
    `)
    .bind(update.observedAt, update.observedAt, update.chatId, update.messageThreadId)
    .run();
}

function topicActivityCutoff(now: Date): string {
  const cutoff = new Date(now.getTime());
  cutoff.setMonth(cutoff.getMonth() - ACTIVE_TOPIC_WINDOW_MONTHS);
  return cutoff.toISOString();
}
