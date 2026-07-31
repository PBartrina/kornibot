import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { closeD1Databases, SqliteD1Database } from "../helpers/worker-test-env";

const contexts: SqliteD1Database[] = [];

afterEach(() => {
  closeD1Databases(contexts);
});

describe("schema baseline", () => {
  it("keeps current schema plus additive migrations without course corrections", () => {
    const migrationsDir = resolve(process.cwd(), "migrations");
    const files = readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort();
    const migration = readFileSync(join(migrationsDir, "0001_current_schema.sql"), "utf8");
    const birthdayMigration = readFileSync(join(migrationsDir, "0002_birthday_almanac.sql"), "utf8");

    expect(files).toEqual([
      "0001_current_schema.sql",
      "0002_birthday_almanac.sql",
      "0003_birthday_window_uniqueness.sql",
      "0004_forum_topics.sql",
      "0005_telegram_media_cache.sql",
      "0006_birthday_portrait_consent.sql",
      "0007_birthday_card_author_uniqueness.sql",
      "0008_birthday_delivery_schedule.sql",
    ]);
    expect(migration).not.toMatch(/\bALTER\s+TABLE\b/i);
    expect(migration).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(migration).not.toMatch(/\bRENAME\s+TO\b/i);
    expect(migration).not.toContain("_cf_KV");
    expect(migration).not.toContain("d1_migrations");
    expect(birthdayMigration).toContain("CREATE TABLE IF NOT EXISTS birthday_preferences");
    expect(birthdayMigration).toContain("CREATE TABLE IF NOT EXISTS birthday_cards");
    expect(birthdayMigration).toContain("CREATE TABLE IF NOT EXISTS birthday_windows");
    expect(birthdayMigration).toContain("CREATE TABLE IF NOT EXISTS birthday_send_log");
    expect(birthdayMigration).toContain("CREATE TABLE IF NOT EXISTS bot_flow_states");
  });

  it("creates the current production-shaped app schema", () => {
    const db = new SqliteD1Database();
    contexts.push(db);

    const tables = db.sqlite.prepare(`
      SELECT name
      FROM sqlite_master
      WHERE type = 'table'
        AND name NOT LIKE 'sqlite_%'
      ORDER BY name
    `).all().map((row) => (row as { name: string }).name);

    expect(tables).toEqual([
      "activity_blips",
      "audit_group_resets",
      "auth_roles",
      "birthday_cards",
      "birthday_preferences",
      "birthday_send_log",
      "birthday_windows",
      "bot_flow_states",
      "dashboard_access_hourly",
      "forum_topics",
      "hourly_group_metrics",
      "hourly_user_metrics",
      "media_objects",
      "member_status_checks",
      "message_metric_targets",
      "message_reactions",
      "message_replies",
      "message_versions",
      "messages",
      "monthly_user_snapshots",
      "raw_events",
      "reaction_events",
      "settings",
      "telegram_chats",
      "telegram_media_cache",
      "user_membership_events",
      "user_membership_periods",
      "users",
    ]);

    expect(tableColumns(db, "raw_events")).toEqual([
      "id",
      "update_id",
      "received_at",
      "event_kind",
      "chat_id",
      "message_id",
      "actor_user_id",
      "payload_json",
      "projected_at",
    ]);
    expect(tableColumns(db, "messages")).toEqual([
      "chat_id",
      "message_id",
      "from_user_id",
      "sent_at",
      "message_type",
      "reply_to_message_id",
      "thread_root_message_id",
      "current_text",
      "current_caption",
      "has_media",
      "is_currently_visible",
      "last_known_edit_at",
      "deleted_at",
      "last_event_id",
      "message_thread_id",
    ]);
    expect(tableColumns(db, "users")).toEqual([
      "user_id",
      "username",
      "first_name",
      "last_name",
      "is_bot",
      "language_code",
      "updated_at",
      "nickname",
      "first_seen_at",
      "last_seen_at",
      "profile_photo_file_id",
      "profile_photo_file_unique_id",
      "profile_photo_width",
      "profile_photo_height",
      "profile_photo_checked_at",
      "last_membership_status",
      "last_joined_at",
      "last_left_at",
      "profile_photo_r2_key",
      "profile_photo_mime_type",
      "profile_photo_size_bytes",
      "last_membership_checked_at",
    ]);
    expect(tableColumns(db, "dashboard_access_hourly")).toEqual([
      "user_id",
      "username",
      "role",
      "last_access_at",
    ]);
    expect(tableColumns(db, "birthday_preferences")).toEqual([
      "user_id",
      "month",
      "day",
      "year",
      "wants_ai_card",
      "prompt_ideas_json",
      "created_at",
      "updated_at",
      "allows_portrait_use",
    ]);
    expect(tableColumns(db, "birthday_cards")).toEqual([
      "id",
      "scope_type",
      "window_id",
      "user_id",
      "state",
      "r2_key",
      "file_name",
      "mime_type",
      "size_bytes",
      "width",
      "height",
      "uploaded_by_user_id",
      "uploaded_at",
      "used_at",
      "used_for_user_id",
      "disabled_at",
      "deleting_at",
      "delete_token",
    ]);
    expect(tableColumns(db, "birthday_windows")).toEqual([
      "id",
      "preset_key",
      "label",
      "starts_on",
      "ends_on",
      "color",
      "enabled",
      "created_at",
      "updated_at",
    ]);
    expect(tableColumns(db, "birthday_send_log")).toEqual([
      "id",
      "user_id",
      "celebration_date",
      "is_initial",
      "scheduled_at",
      "status",
      "birthday_card_id",
      "birthday_card_author_user_id",
      "attempt_count",
      "claimed_at",
      "next_attempt_at",
      "telegram_message_id",
      "sent_at",
      "error_message",
      "created_at",
    ]);
    expect(tableColumns(db, "bot_flow_states")).toEqual([
      "user_id",
      "flow",
      "step",
      "state_json",
      "updated_at",
      "expires_at",
    ]);
    expect(tableColumns(db, "forum_topics")).toEqual([
      "chat_id",
      "message_thread_id",
      "name",
      "is_closed",
      "is_hidden",
      "created_at",
      "last_observed_at",
      "updated_at",
      "last_event_id",
    ]);
    expect(tableColumns(db, "telegram_media_cache")).toEqual([
      "media_kind",
      "content_sha256",
      "file_name",
      "file_id",
      "file_unique_id",
      "updated_at",
    ]);
    expect(indexes(db)).toEqual([
      "idx_activity_blips_user_period",
      "idx_auth_roles_role_active",
      "idx_birthday_cards_member_author_available_unique",
      "idx_birthday_cards_scope_state",
      "idx_birthday_cards_user_state",
      "idx_birthday_cards_window_state",
      "idx_birthday_preferences_month_day",
      "idx_birthday_send_log_card_unique",
      "idx_birthday_send_log_due",
      "idx_birthday_send_log_initial_unique",
      "idx_birthday_send_log_member_author_date_unique",
      "idx_birthday_send_log_user_slot_unique",
      "idx_birthday_windows_dates",
      "idx_birthday_windows_preset_start_unique",
      "idx_dashboard_access_hourly_last_access",
      "idx_forum_topics_chat_active_name",
      "idx_forum_topics_last_observed",
      "idx_hourly_user_metrics_user_bucket",
      "idx_media_objects_chat_message",
      "idx_media_objects_file_unique_id",
      "idx_media_objects_kind_created_at",
      "idx_media_objects_message_file_unique",
      "idx_member_status_checks_time",
      "idx_member_status_checks_user_time",
      "idx_message_metric_targets_user",
      "idx_message_reactions_message",
      "idx_message_reactions_reactor",
      "idx_message_replies_parent",
      "idx_message_replies_root",
      "idx_message_versions_chat_message_version",
      "idx_messages_from_user_sent_at",
      "idx_messages_reply_to",
      "idx_messages_sent_at",
      "idx_messages_thread_id",
      "idx_messages_thread_root",
      "idx_messages_visible_sent_at",
      "idx_monthly_user_snapshots_user_month",
      "idx_raw_events_actor_user",
      "idx_raw_events_chat_message",
      "idx_raw_events_event_kind_received_at",
      "idx_raw_events_projected_at",
      "idx_raw_events_received_at",
      "idx_reaction_events_message_time",
      "idx_reaction_events_reactor_time",
      "idx_reaction_events_source_raw_event_reaction_key",
      "idx_telegram_chats_last_activity",
      "idx_user_membership_events_chat_time",
      "idx_user_membership_events_source_user_type",
      "idx_user_membership_events_user_time",
      "idx_user_membership_periods_join_source_user",
      "idx_user_membership_periods_leave_source_user",
      "idx_user_membership_periods_open",
      "idx_user_membership_periods_user_time",
      "idx_users_username",
    ]);
  });

  it("deduplicates preset birthday windows before enforcing uniqueness", () => {
    const migrationsDir = resolve(process.cwd(), "migrations");
    const db = new DatabaseSync(":memory:");

    try {
      db.exec(readFileSync(join(migrationsDir, "0001_current_schema.sql"), "utf8"));
      db.exec(readFileSync(join(migrationsDir, "0002_birthday_almanac.sql"), "utf8"));
      db.exec("DROP INDEX IF EXISTS idx_birthday_windows_preset_start_unique");
      db.exec(`
        INSERT INTO users (user_id, updated_at)
        VALUES (999, '2026-05-01T00:00:00.000Z');

        INSERT INTO birthday_windows (
          id,
          preset_key,
          label,
          starts_on,
          ends_on,
          color,
          enabled,
          updated_at
        )
        VALUES
          (1, 'nadal', 'Nadal', '2026-12-20', '2027-01-06', '#7ab7ff', 1, '2026-05-01T00:00:00.000Z'),
          (2, 'nadal', 'Nadal', '2026-12-20', '2027-01-06', '#7ab7ff', 1, '2026-05-01T00:00:00.000Z');

        INSERT INTO birthday_cards (
          id,
          scope_type,
          window_id,
          state,
          r2_key,
          uploaded_by_user_id
        )
        VALUES (10, 'window', 2, 'available', 'birthday/cards/window/nadal', 999);
      `);

      db.exec(readFileSync(join(migrationsDir, "0003_birthday_window_uniqueness.sql"), "utf8"));

      expect(db.prepare("SELECT COUNT(*) AS count FROM birthday_windows").get()).toEqual({ count: 1 });
      expect(db.prepare("SELECT window_id FROM birthday_cards WHERE id = 10").get()).toEqual({ window_id: 1 });
      expect(() => {
        db.prepare(`
          INSERT INTO birthday_windows (
            preset_key,
            label,
            starts_on,
            ends_on,
            color,
            enabled,
            updated_at
          )
          VALUES ('nadal', 'Nadal', '2026-12-20', '2027-01-06', '#7ab7ff', 1, '2026-05-01T00:00:00.000Z')
        `).run();
      }).toThrow();
    } finally {
      db.close();
    }
  });

  it("allows one available member card per author and recipient", () => {
    const db = new SqliteD1Database();
    contexts.push(db);
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, updated_at)
      VALUES
        (100, 'Ada', '2026-07-30T10:00:00.000Z'),
        (200, 'Lin', '2026-07-30T10:00:00.000Z');

      INSERT INTO birthday_cards (
        scope_type,
        user_id,
        state,
        r2_key,
        uploaded_by_user_id
      )
      VALUES ('member', 200, 'available', 'birthday/cards/member/200/first.png', 100);
    `);

    expect(() => {
      db.sqlite.exec(`
        INSERT INTO birthday_cards (
          scope_type,
          user_id,
          state,
          r2_key,
          uploaded_by_user_id
        )
        VALUES ('member', 200, 'available', 'birthday/cards/member/200/second.png', 100);
      `);
    }).toThrow();

    expect(() => {
      db.sqlite.exec(`
        INSERT INTO birthday_cards (
          scope_type,
          user_id,
          state,
          r2_key,
          uploaded_by_user_id
        )
        VALUES ('member', 200, 'used', 'birthday/cards/member/200/used.png', 100);
      `);
    }).not.toThrow();
  });

  it("preserves the newest legacy member card before enforcing author uniqueness", () => {
    const migrationsDir = resolve(process.cwd(), "migrations");
    const db = new DatabaseSync(":memory:");

    try {
      db.exec(readFileSync(join(migrationsDir, "0001_current_schema.sql"), "utf8"));
      db.exec("DROP INDEX idx_birthday_cards_member_author_available_unique");
      db.exec(`
        INSERT INTO users (user_id, first_name, updated_at)
        VALUES (200, 'Lin', '2026-07-30T10:00:00.000Z');

        INSERT INTO birthday_cards (
          id,
          scope_type,
          user_id,
          state,
          r2_key,
          uploaded_by_user_id,
          uploaded_at
        )
        VALUES
          (10, 'member', 200, 'available', 'birthday/cards/member/200/older.png', 100, '2026-07-29T10:00:00.000Z'),
          (11, 'member', 200, 'available', 'birthday/cards/member/200/newer.png', 100, '2026-07-30T10:00:00.000Z'),
          (12, 'member', 200, 'available', 'birthday/cards/member/200/other-author.png', 300, '2026-07-28T10:00:00.000Z');
      `);

      db.exec(readFileSync(join(migrationsDir, "0007_birthday_card_author_uniqueness.sql"), "utf8"));

      expect(db.prepare(`
        SELECT id, state, disabled_at IS NOT NULL AS has_disabled_at
        FROM birthday_cards
        ORDER BY id
      `).all()).toEqual([
        { id: 10, state: "disabled", has_disabled_at: 1 },
        { id: 11, state: "available", has_disabled_at: 0 },
        { id: 12, state: "available", has_disabled_at: 0 },
      ]);
      expect(() => {
        db.exec(`
          INSERT INTO birthday_cards (
            scope_type,
            user_id,
            state,
            r2_key,
            uploaded_by_user_id
          )
          VALUES ('member', 200, 'available', 'birthday/cards/member/200/duplicate.png', 100);
        `);
      }).toThrow();
    } finally {
      db.close();
    }
  });

  it("preserves legacy birthday send rows when rebuilding the delivery queue", () => {
    const migrationsDir = resolve(process.cwd(), "migrations");
    const db = new DatabaseSync(":memory:");

    try {
      db.exec(`
        CREATE TABLE users (
          user_id INTEGER PRIMARY KEY
        );
        CREATE TABLE birthday_cards (
          id INTEGER PRIMARY KEY,
          uploaded_by_user_id INTEGER NOT NULL
        );
        CREATE TABLE birthday_send_log (
          user_id INTEGER NOT NULL,
          celebration_date TEXT NOT NULL,
          status TEXT NOT NULL,
          birthday_card_id INTEGER,
          telegram_message_id INTEGER,
          sent_at TEXT,
          error_message TEXT,
          PRIMARY KEY (user_id, celebration_date)
        );

        INSERT INTO users (user_id)
        VALUES (100);
        INSERT INTO birthday_cards (id, uploaded_by_user_id)
        VALUES (10, 300);
        INSERT INTO birthday_send_log (
          user_id,
          celebration_date,
          status,
          birthday_card_id,
          telegram_message_id,
          sent_at
        )
        VALUES (
          100,
          '2026-05-31',
          'sent',
          10,
          700,
          '2026-05-31T07:15:01.000Z'
        );
      `);

      db.exec(readFileSync(join(migrationsDir, "0008_birthday_delivery_schedule.sql"), "utf8"));

      expect(db.prepare(`
        SELECT
          id,
          user_id,
          celebration_date,
          is_initial,
          scheduled_at,
          status,
          birthday_card_id,
          birthday_card_author_user_id,
          attempt_count,
          telegram_message_id,
          sent_at
        FROM birthday_send_log
      `).get()).toEqual({
        id: 1,
        user_id: 100,
        celebration_date: "2026-05-31",
        is_initial: 1,
        scheduled_at: "2026-05-31T07:15:01.000Z",
        status: "sent",
        birthday_card_id: 10,
        birthday_card_author_user_id: 300,
        attempt_count: 1,
        telegram_message_id: 700,
        sent_at: "2026-05-31T07:15:01.000Z",
      });
    } finally {
      db.close();
    }
  });

  it("allows only one birthday delivery per recipient and quarter-hour slot", () => {
    const db = new SqliteD1Database();
    contexts.push(db);
    db.sqlite.exec(`
      INSERT INTO users (user_id, updated_at)
      VALUES (100, '2026-05-01T00:00:00.000Z');

      INSERT INTO birthday_send_log (
        user_id,
        celebration_date,
        is_initial,
        scheduled_at,
        status
      )
      VALUES (
        100,
        '2026-05-31',
        0,
        '2026-05-31T10:15:00.000Z',
        'pending'
      );
    `);

    expect(() => {
      db.sqlite.exec(`
        INSERT INTO birthday_send_log (
          user_id,
          celebration_date,
          is_initial,
          scheduled_at,
          status
        )
        VALUES (
          100,
          '2026-05-31',
          0,
          '2026-05-31T10:15:00.000Z',
          'pending'
        );
      `);
    }).toThrow();
  });
});

function tableColumns(db: SqliteD1Database, tableName: string): string[] {
  return db.sqlite.prepare(`PRAGMA table_info(${JSON.stringify(tableName)})`)
    .all()
    .map((row) => (row as { name: string }).name);
}

function indexes(db: SqliteD1Database): string[] {
  return db.sqlite.prepare(`
    SELECT name
    FROM sqlite_master
    WHERE type = 'index'
      AND name NOT LIKE 'sqlite_%'
    ORDER BY name
  `).all().map((row) => (row as { name: string }).name);
}
