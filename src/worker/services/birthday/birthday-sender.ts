import type { Env } from "../../../shared/env";
import { readGroupSettings } from "../settings/group-settings";
import { fetchTelegramChatMember, isActiveTelegramChatMember } from "../telegram/fetch-chat-member";
import { sendTelegramMessage, sendTelegramPhoto, TelegramApiError } from "../telegram/api";
import { birthdayCelebrationDate, localBarcelonaParts } from "./birthday-utils";

type BirthdayCandidateRow = {
  user_id: number;
  username: string | null;
  first_name: string | null;
  nickname: string | null;
  month: number;
  day: number;
  year: number | null;
  wants_ai_card: number;
};

type BirthdayCardMediaRow = {
  id: number;
  r2_key: string;
  file_name: string | null;
  mime_type: string | null;
};

type BirthdayCardRow = BirthdayCardMediaRow & {
  uploaded_by_user_id: number;
};

type BirthdayWindowRow = {
  id: number;
};

type BirthdayDeliveryRow = {
  id: number;
  user_id: number;
  celebration_date: string;
  is_initial: number;
  scheduled_at: string;
  birthday_card_id: number | null;
  attempt_count: number;
  username: string | null;
  first_name: string | null;
  nickname: string | null;
  year: number | null;
  r2_key: string | null;
  file_name: string | null;
  mime_type: string | null;
  card_state: string | null;
  card_deleting_at: string | null;
};

type ScheduledDeliveryRow = {
  scheduled_at: string;
};

type CountRow = {
  count: number;
};

const TELEGRAM_RETRY_ATTEMPTS = 3;
const QUARTER_HOUR_MS = 15 * 60 * 1000;
const TELEGRAM_RETRY_DELAY_MS = 60 * 1000;
const SCHEDULE_SCAN_MARGIN_MS = 3 * 60 * 60 * 1000;

class BirthdayCardMediaMissingError extends Error {}

export async function runBirthdayGreetingSender(
  env: Env,
  now = new Date(),
): Promise<{ checked: number; sent: number; skipped: number }> {
  await reconcileConfirmedCardDeliveries(env);

  const local = localBarcelonaParts(now);
  await expirePastDeliveries(env, local.date);
  if (isAtOrAfterInitialGreeting(local.hour, local.minute)) {
    const candidates = await findBirthdayCandidates(env, local.year, local.date);
    for (const candidate of candidates) {
      await planBirthdayDeliveries(env, candidate, local.date, now);
    }
  }

  const dueDeliveries = await findDueDeliveries(env, now);
  if (dueDeliveries.length === 0) {
    return { checked: 0, sent: 0, skipped: 0 };
  }

  const groups = await readGroupSettings(env);
  const processedUsers = new Set<number>();
  let checked = 0;
  let sent = 0;
  let skipped = 0;

  for (const delivery of dueDeliveries) {
    if (processedUsers.has(delivery.user_id)) {
      continue;
    }
    processedUsers.add(delivery.user_id);

    const claimed = await claimDelivery(env, delivery.id, now);
    if (!claimed) {
      continue;
    }
    checked += 1;
    const caption = birthdayCaption(delivery, localBarcelonaParts(now).year);
    let telegramDeliveryAccepted = false;

    try {
      const chatMember = await fetchTelegramChatMemberWithRetry(env, groups.auditChatId, delivery.user_id);
      if (!isActiveTelegramChatMember(chatMember)) {
        await markDeliverySkipped(env, delivery.id, "member is not active");
        skipped += 1;
        continue;
      }
      if (delivery.birthday_card_id && (
        delivery.card_state !== "available" || delivery.card_deleting_at !== null
      )) {
        await markDeliverySkipped(env, delivery.id, "birthday card is not available");
        skipped += 1;
        continue;
      }

      let messageId: number | null = null;
      try {
        const message = await (delivery.birthday_card_id && delivery.r2_key
          ? sendCard(env, groups.auditChatId, {
              id: delivery.birthday_card_id,
              r2_key: delivery.r2_key,
              file_name: delivery.file_name,
              mime_type: delivery.mime_type,
            }, caption)
          : sendTelegramMessage(env, groups.auditChatId, caption));
        messageId = message.message_id ?? null;
        telegramDeliveryAccepted = true;
      } catch (error) {
        if (error instanceof TelegramApiError || error instanceof BirthdayCardMediaMissingError) {
          throw error;
        }
        // Telegram does not support idempotency keys. An absent response is treated as delivered.
        telegramDeliveryAccepted = true;
      }

      if (delivery.birthday_card_id) {
        await markCardUsed(env, delivery.birthday_card_id, delivery.user_id, now);
      }
      await markDeliverySent(env, delivery.id, messageId, now);
      sent += 1;
    } catch (error) {
      if (telegramDeliveryAccepted) {
        throw error;
      }

      let failure = error;
      if (error instanceof BirthdayCardMediaMissingError) {
        if (delivery.is_initial !== 1) {
          await markDeliverySkipped(env, delivery.id, error.message);
          skipped += 1;
          continue;
        }

        await detachDeliveryCard(env, delivery.id);
        let fallbackMessageId: number | null = null;
        let fallbackDelivered = false;
        try {
          const fallbackMessage = await sendTelegramMessage(env, groups.auditChatId, caption);
          fallbackMessageId = fallbackMessage.message_id ?? null;
          fallbackDelivered = true;
        } catch (fallbackError) {
          if (fallbackError instanceof TelegramApiError) {
            failure = fallbackError;
          } else {
            fallbackDelivered = true;
          }
        }
        if (fallbackDelivered) {
          await markDeliverySent(env, delivery.id, fallbackMessageId, now);
          sent += 1;
          continue;
        }
      }
      if (delivery.attempt_count >= 1) {
        await markDeliverySkipped(
          env,
          delivery.id,
          failure instanceof Error ? failure.message : "birthday send failed",
        );
        skipped += 1;
        continue;
      }
      await markDeliveryFailed(
        env,
        delivery.id,
        failure instanceof Error ? failure.message : "birthday send failed",
        new Date(now.getTime() + TELEGRAM_RETRY_DELAY_MS),
      );
      skipped += 1;
    }
  }

  return { checked, sent, skipped };
}

function isAtOrAfterInitialGreeting(hour: number, minute: number): boolean {
  return hour > 9 || (hour === 9 && minute >= 15);
}

async function findBirthdayCandidates(
  env: Env,
  year: number,
  celebrationDate: string,
): Promise<BirthdayCandidateRow[]> {
  const rows = await env.DB.prepare(`
      SELECT
        users.user_id,
        users.username,
        users.first_name,
        users.nickname,
        birthday_preferences.month,
        birthday_preferences.day,
        birthday_preferences.year,
        birthday_preferences.wants_ai_card
      FROM birthday_preferences
      INNER JOIN users ON users.user_id = birthday_preferences.user_id
      WHERE COALESCE(users.last_membership_status, 'member') IN ('member', 'administrator', 'creator', 'restricted')
      ORDER BY users.user_id ASC
    `)
    .all<BirthdayCandidateRow>();

  return rows.results.filter((row) => (
    birthdayCelebrationDate({ month: row.month, day: row.day, year: row.year }, year) === celebrationDate
  ));
}

async function planBirthdayDeliveries(
  env: Env,
  candidate: BirthdayCandidateRow,
  celebrationDate: string,
  now: Date,
): Promise<void> {
  const existing = await env.DB.prepare(`
      SELECT scheduled_at
      FROM birthday_send_log
      WHERE user_id = ? AND celebration_date = ?
      ORDER BY scheduled_at, id
    `)
    .bind(candidate.user_id, celebrationDate)
    .all<ScheduledDeliveryRow>();
  const occupied = new Set(existing.results.map((row) => row.scheduled_at));
  let hasInitial = await hasInitialDelivery(env, candidate.user_id, celebrationDate);

  const cards = await env.DB.prepare(`
      SELECT id, r2_key, file_name, mime_type, uploaded_by_user_id
      FROM birthday_cards
      WHERE scope_type = 'member'
        AND user_id = ?
        AND state = 'available'
        AND deleting_at IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM birthday_send_log
          WHERE birthday_send_log.birthday_card_id = birthday_cards.id
            AND birthday_send_log.status IN ('pending', 'failed', 'sending', 'sent')
        )
      ORDER BY uploaded_at ASC, id ASC
    `)
    .bind(candidate.user_id)
    .all<BirthdayCardRow>();

  for (const card of cards.results) {
    const isInitial = !hasInitial;
    const scheduledAt = isInitial
      ? initialDeliveryTime(celebrationDate, now)
      : nextCardDeliveryTime(celebrationDate, now, occupied);
    const inserted = await insertDelivery(
      env,
      candidate.user_id,
      celebrationDate,
      card.id,
      card.uploaded_by_user_id,
      isInitial,
      scheduledAt,
      now,
    );
    if (inserted) {
      occupied.add(scheduledAt);
      hasInitial ||= isInitial;
      continue;
    }

    hasInitial = await hasInitialDelivery(env, candidate.user_id, celebrationDate);
  }

  if (hasInitial) {
    return;
  }

  const genericCard = candidate.wants_ai_card === 1
    ? await findGenericBirthdayCard(env, celebrationDate)
    : null;
  const scheduledAt = initialDeliveryTime(celebrationDate, now);
  const inserted = await insertDelivery(
    env,
    candidate.user_id,
    celebrationDate,
    genericCard?.id ?? null,
    genericCard?.uploaded_by_user_id ?? null,
    true,
    scheduledAt,
    now,
  );
  if (!inserted && genericCard) {
    await insertDelivery(
      env,
      candidate.user_id,
      celebrationDate,
      null,
      null,
      true,
      scheduledAt,
      now,
    );
  }
}

async function hasInitialDelivery(env: Env, userId: number, celebrationDate: string): Promise<boolean> {
  const row = await env.DB.prepare(`
      SELECT COUNT(*) AS count
      FROM birthday_send_log
      WHERE user_id = ? AND celebration_date = ? AND is_initial = 1
    `)
    .bind(userId, celebrationDate)
    .first<CountRow>();

  return (row?.count ?? 0) > 0;
}

async function insertDelivery(
  env: Env,
  userId: number,
  celebrationDate: string,
  cardId: number | null,
  cardAuthorUserId: number | null,
  isInitial: boolean,
  scheduledAt: string,
  now: Date,
): Promise<boolean> {
  const result = await env.DB.prepare(`
      INSERT OR IGNORE INTO birthday_send_log (
        user_id,
        celebration_date,
        is_initial,
        scheduled_at,
        status,
        birthday_card_id,
        birthday_card_author_user_id,
        created_at
      )
      SELECT ?, ?, ?, ?, 'pending', ?, ?, ?
      WHERE EXISTS (
          SELECT 1
          FROM birthday_preferences
          WHERE birthday_preferences.user_id = ?
        )
        AND (
          ? IS NULL
          OR EXISTS (
            SELECT 1
            FROM birthday_cards
            WHERE birthday_cards.id = ?
              AND birthday_cards.state = 'available'
              AND birthday_cards.deleting_at IS NULL
          )
        )
    `)
    .bind(
      userId,
      celebrationDate,
      isInitial ? 1 : 0,
      scheduledAt,
      cardId,
      cardAuthorUserId,
      now.toISOString(),
      userId,
      cardId,
      cardId,
    )
    .run();

  return result.meta.changes === 1;
}

function initialDeliveryTime(celebrationDate: string, now: Date): string {
  const planned = findBarcelonaInstant(celebrationDate, 9, 15);
  return new Date(Math.max(planned.getTime(), roundUpToQuarterHour(now).getTime())).toISOString();
}

function nextCardDeliveryTime(
  celebrationDate: string,
  now: Date,
  occupied: Set<string>,
): string {
  const earliest = roundUpToQuarterHour(new Date(now.getTime() + QUARTER_HOUR_MS));
  const randomSlots = birthdayDaySlots(celebrationDate)
    .filter((slot) => slot >= earliest.getTime() && !occupied.has(new Date(slot).toISOString()));
  if (randomSlots.length > 0) {
    const randomIndex = Math.floor(Math.random() * randomSlots.length);
    return new Date(randomSlots[randomIndex]).toISOString();
  }

  const endOfRandomWindow = findBarcelonaInstant(celebrationDate, 20, 0).getTime();
  const latestOccupied = [...occupied].reduce(
    (latest, value) => Math.max(latest, new Date(value).getTime()),
    endOfRandomWindow,
  );
  let overflow = Math.max(endOfRandomWindow, latestOccupied, earliest.getTime() - QUARTER_HOUR_MS);
  do {
    overflow += QUARTER_HOUR_MS;
  } while (occupied.has(new Date(overflow).toISOString()));

  return new Date(overflow).toISOString();
}

function birthdayDaySlots(celebrationDate: string): number[] {
  const start = findBarcelonaInstant(celebrationDate, 9, 30).getTime();
  const end = findBarcelonaInstant(celebrationDate, 20, 0).getTime();
  const slots: number[] = [];
  for (let instant = start; instant <= end; instant += QUARTER_HOUR_MS) {
    slots.push(instant);
  }
  return slots;
}

function findBarcelonaInstant(date: string, hour: number, minute: number): Date {
  const utcMidnight = Date.parse(`${date}T00:00:00.000Z`);
  for (
    let instant = utcMidnight - SCHEDULE_SCAN_MARGIN_MS;
    instant <= utcMidnight + 27 * 60 * 60 * 1000;
    instant += QUARTER_HOUR_MS
  ) {
    const local = localBarcelonaParts(new Date(instant));
    if (local.date === date && local.hour === hour && local.minute === minute) {
      return new Date(instant);
    }
  }

  throw new Error(`Barcelona time ${date} ${hour}:${minute} does not exist`);
}

function roundUpToQuarterHour(input: Date): Date {
  return new Date(Math.ceil(input.getTime() / QUARTER_HOUR_MS) * QUARTER_HOUR_MS);
}

async function findGenericBirthdayCard(
  env: Env,
  celebrationDate: string,
): Promise<BirthdayCardRow | null> {
  const windowRows = await env.DB.prepare(`
      SELECT id
      FROM birthday_windows
      WHERE enabled = 1
        AND starts_on <= ?
        AND ends_on >= ?
      ORDER BY starts_on ASC, id ASC
    `)
    .bind(celebrationDate, celebrationDate)
    .all<BirthdayWindowRow>();
  const windowIds = windowRows.results.map((row) => row.id);

  if (windowIds.length > 0) {
    return env.DB.prepare(`
        SELECT id, r2_key, file_name, mime_type, uploaded_by_user_id
        FROM birthday_cards
        WHERE state = 'available'
          AND deleting_at IS NULL
          AND NOT EXISTS (
            SELECT 1
            FROM birthday_send_log
            WHERE birthday_send_log.birthday_card_id = birthday_cards.id
              AND birthday_send_log.status IN ('pending', 'failed', 'sending', 'sent')
          )
          AND (
            scope_type = 'global'
            OR (scope_type = 'window' AND window_id IN (${windowIds.map(() => "?").join(", ")}))
          )
        ORDER BY
          CASE scope_type WHEN 'window' THEN 0 ELSE 1 END,
          RANDOM()
        LIMIT 1
      `)
      .bind(...windowIds)
      .first<BirthdayCardRow>();
  }

  return env.DB.prepare(`
      SELECT id, r2_key, file_name, mime_type, uploaded_by_user_id
      FROM birthday_cards
      WHERE state = 'available'
        AND deleting_at IS NULL
        AND scope_type = 'global'
        AND NOT EXISTS (
          SELECT 1
          FROM birthday_send_log
          WHERE birthday_send_log.birthday_card_id = birthday_cards.id
            AND birthday_send_log.status IN ('pending', 'failed', 'sending', 'sent')
        )
      ORDER BY RANDOM()
      LIMIT 1
    `)
    .first<BirthdayCardRow>();
}

async function findDueDeliveries(env: Env, now: Date): Promise<BirthdayDeliveryRow[]> {
  const celebrationDate = localBarcelonaParts(now).date;
  const sentBefore = new Date(now.getTime() - QUARTER_HOUR_MS).toISOString();
  const rows = await env.DB.prepare(`
      SELECT
        birthday_send_log.id,
        birthday_send_log.user_id,
        birthday_send_log.celebration_date,
        birthday_send_log.is_initial,
        birthday_send_log.scheduled_at,
        birthday_send_log.birthday_card_id,
        birthday_send_log.attempt_count,
        users.username,
        users.first_name,
        users.nickname,
        birthday_preferences.year,
        birthday_cards.r2_key,
        birthday_cards.file_name,
        birthday_cards.mime_type,
        birthday_cards.state AS card_state,
        birthday_cards.deleting_at AS card_deleting_at
      FROM birthday_send_log
      INNER JOIN users ON users.user_id = birthday_send_log.user_id
      LEFT JOIN birthday_preferences ON birthday_preferences.user_id = birthday_send_log.user_id
      LEFT JOIN birthday_cards ON birthday_cards.id = birthday_send_log.birthday_card_id
      WHERE (
          birthday_send_log.status = 'pending'
          OR (
            birthday_send_log.status = 'failed'
            AND birthday_send_log.next_attempt_at <= ?
          )
        )
        AND birthday_send_log.celebration_date = ?
        AND birthday_send_log.scheduled_at <= ?
        AND NOT EXISTS (
          SELECT 1
          FROM birthday_send_log AS recent_delivery
          WHERE recent_delivery.user_id = birthday_send_log.user_id
            AND recent_delivery.status = 'sent'
            AND recent_delivery.sent_at > ?
        )
      ORDER BY birthday_send_log.scheduled_at, birthday_send_log.id
    `)
    .bind(now.toISOString(), celebrationDate, now.toISOString(), sentBefore)
    .all<BirthdayDeliveryRow>();

  return rows.results;
}

async function expirePastDeliveries(env: Env, celebrationDate: string): Promise<void> {
  await env.DB.prepare(`
      UPDATE birthday_send_log
      SET status = 'expired',
          claimed_at = NULL,
          next_attempt_at = NULL,
          error_message = 'birthday delivery date has passed'
      WHERE celebration_date < ?
        AND status IN ('pending', 'failed', 'sending')
    `)
    .bind(celebrationDate)
    .run();
}

async function claimDelivery(env: Env, deliveryId: number, now: Date): Promise<boolean> {
  const result = await env.DB.prepare(`
      UPDATE birthday_send_log
      SET status = 'sending',
          attempt_count = attempt_count + 1,
          claimed_at = ?,
          error_message = NULL
      WHERE id = ?
        AND (
          status = 'pending'
          OR (status = 'failed' AND next_attempt_at <= ?)
        )
    `)
    .bind(now.toISOString(), deliveryId, now.toISOString())
    .run();

  return result.meta.changes === 1;
}

async function reconcileConfirmedCardDeliveries(env: Env): Promise<void> {
  await env.DB.prepare(`
      UPDATE birthday_send_log
      SET status = 'sent',
          sent_at = (
            SELECT birthday_cards.used_at
            FROM birthday_cards
            WHERE birthday_cards.id = birthday_send_log.birthday_card_id
          ),
          claimed_at = NULL,
          next_attempt_at = NULL,
          error_message = NULL
      WHERE status = 'sending'
        AND birthday_card_id IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM birthday_cards
          WHERE birthday_cards.id = birthday_send_log.birthday_card_id
            AND birthday_cards.state = 'used'
            AND birthday_cards.used_for_user_id = birthday_send_log.user_id
        )
    `)
    .run();
}

async function markCardUsed(env: Env, cardId: number, userId: number, now: Date): Promise<void> {
  await env.DB.prepare(`
      UPDATE birthday_cards
      SET state = 'used',
          used_at = ?,
          used_for_user_id = ?
      WHERE id = ? AND state = 'available'
    `)
    .bind(now.toISOString(), userId, cardId)
    .run();
}

async function markDeliverySent(
  env: Env,
  deliveryId: number,
  messageId: number | null,
  now: Date,
): Promise<void> {
  await env.DB.prepare(`
      UPDATE birthday_send_log
      SET status = 'sent',
          telegram_message_id = ?,
          sent_at = ?,
          claimed_at = NULL,
          next_attempt_at = NULL,
          error_message = NULL
      WHERE id = ? AND status = 'sending'
    `)
    .bind(messageId, now.toISOString(), deliveryId)
    .run();
}

async function markDeliveryFailed(
  env: Env,
  deliveryId: number,
  errorMessage: string,
  nextAttemptAt: Date,
): Promise<void> {
  await env.DB.prepare(`
      UPDATE birthday_send_log
      SET status = 'failed',
          claimed_at = NULL,
          next_attempt_at = ?,
          error_message = ?
      WHERE id = ? AND status = 'sending'
    `)
    .bind(nextAttemptAt.toISOString(), errorMessage, deliveryId)
    .run();
}

async function markDeliverySkipped(env: Env, deliveryId: number, reason: string): Promise<void> {
  await env.DB.prepare(`
      UPDATE birthday_send_log
      SET status = 'skipped',
          claimed_at = NULL,
          next_attempt_at = NULL,
          error_message = ?
      WHERE id = ? AND status = 'sending'
    `)
    .bind(reason, deliveryId)
    .run();
}

async function detachDeliveryCard(env: Env, deliveryId: number): Promise<void> {
  await env.DB.prepare(`
      UPDATE birthday_send_log
      SET birthday_card_id = NULL
      WHERE id = ? AND status = 'sending'
    `)
    .bind(deliveryId)
    .run();
}

async function sendCard(
  env: Env,
  chatId: number,
  card: BirthdayCardMediaRow,
  caption: string,
): Promise<{ message_id: number }> {
  let blob: Blob;
  try {
    const object = await env.MEDIA_BUCKET.get(card.r2_key);
    if (!object) {
      throw new BirthdayCardMediaMissingError("birthday card media is missing");
    }
    blob = await r2ObjectToBlob(object, card.mime_type ?? "image/png");
  } catch (error) {
    if (error instanceof BirthdayCardMediaMissingError) {
      throw error;
    }
    throw new BirthdayCardMediaMissingError("birthday card media could not be read");
  }

  return sendTelegramPhoto(env, chatId, blob, card.file_name ?? "birthday-card.png", caption);
}

async function fetchTelegramChatMemberWithRetry(
  env: Env,
  chatId: number,
  userId: number,
): Promise<Awaited<ReturnType<typeof fetchTelegramChatMember>>> {
  const member = await retryTelegram(() => fetchTelegramChatMember(env, chatId, userId), {
    shouldRetryResult: (result) => result === null,
  });
  if (member === null) {
    throw new Error("member status check failed");
  }

  return member;
}

async function retryTelegram<T>(
  operation: () => Promise<T>,
  options: {
    shouldRetryResult?: (result: T) => boolean;
  } = {},
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= TELEGRAM_RETRY_ATTEMPTS; attempt += 1) {
    try {
      const result = await operation();
      if (attempt < TELEGRAM_RETRY_ATTEMPTS && options.shouldRetryResult?.(result)) {
        continue;
      }

      return result;
    } catch (error) {
      lastError = error;
      if (attempt === TELEGRAM_RETRY_ATTEMPTS) {
        break;
      }
    }
  }

  if (lastError) {
    throw lastError;
  }

  return operation();
}

async function r2ObjectToBlob(
  object: R2ObjectBody | { body: BodyInit; httpMetadata?: { contentType?: string } },
  mimeType: string,
): Promise<Blob> {
  const maybeWithArrayBuffer = object as { arrayBuffer?: () => Promise<ArrayBuffer> };
  if (typeof maybeWithArrayBuffer.arrayBuffer === "function") {
    return new Blob([await maybeWithArrayBuffer.arrayBuffer()], { type: mimeType });
  }

  const body = (object as { body?: BodyInit }).body;
  if (typeof body === "string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    return new Blob([body], { type: mimeType });
  }
  if (body instanceof ReadableStream) {
    return new Response(body).blob();
  }

  return new Blob([], { type: mimeType });
}

function birthdayCaption(
  candidate: Pick<BirthdayCandidateRow, "user_id" | "username" | "first_name" | "nickname" | "year">,
  localYear: number,
): string {
  const name = candidate.first_name
    || candidate.nickname
    || (candidate.username ? `@${candidate.username}` : `user ${candidate.user_id}`);
  const age = candidate.year ? ` (${localYear - candidate.year})` : "";
  const mention = candidate.username ? `@${candidate.username}` : name;
  return `Per molts anys, ${mention}${age}!`;
}
