import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeD1Databases, FakeR2Bucket, SqliteD1Database } from "../helpers/worker-test-env";
import type { Env } from "../../src/shared/env";
import { runBirthdayGreetingSender } from "../../src/worker/services/birthday/birthday-sender";
import { deleteBirthdayPreference } from "../../src/worker/services/birthday/birthday-service";

const contexts: SqliteD1Database[] = [];
const originalFetch = globalThis.fetch;

function createEnv() {
  const db = new SqliteD1Database();
  const bucket = new FakeR2Bucket();
  contexts.push(db);

  const env: Env = {
    DB: db as unknown as D1Database,
    MEDIA_BUCKET: bucket as unknown as R2Bucket,
    BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "super-secret",
    SESSION_SECRET: "session-secret",
    CORS_ALLOWED_ORIGINS: "",
    INITIAL_AUDIT_CHAT_ID: "-1002829359850",
  };

  return { db, bucket, env };
}

function seedFixture(db: SqliteD1Database): void {
  db.sqlite.exec(`
    INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
    VALUES
      (100, 'ada', 'Ada', 'member', '2026-05-01T00:00:00.000Z'),
      (200, 'lin', 'Lin', 'member', '2026-05-01T00:00:00.000Z');

    INSERT INTO settings (key, value_json)
    VALUES ('groups.audit_chat_id', '-1002829359850');

    INSERT INTO birthday_preferences (user_id, month, day, year, wants_ai_card, prompt_ideas_json)
    VALUES
      (100, 5, 31, 1990, 1, '["books"]'),
      (200, 5, 31, NULL, 1, '[]');

    INSERT INTO birthday_cards (
      id, scope_type, state, r2_key, file_name, mime_type, size_bytes, uploaded_by_user_id
    )
    VALUES
      (1, 'global', 'available', 'birthday/cards/global-one', 'global.png', 'image/png', 8, 999);
  `);
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (input) => {
    const url = new URL(String(input));

    if (url.pathname.endsWith("/getChatMember")) {
      return new Response(JSON.stringify({ ok: true, result: { status: "member" } }), {
        headers: { "content-type": "application/json" },
      });
    }

    if (url.pathname.endsWith("/sendPhoto") || url.pathname.endsWith("/sendMessage")) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 700 } }), {
        headers: { "content-type": "application/json" },
      });
    }

    throw new Error(`unexpected Telegram call: ${url.pathname}`);
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
  closeD1Databases(contexts);
});

describe("birthday greeting sender", () => {
  it("plans and sends every member card in separate quarter-hour deliveries", async () => {
    const { db, bucket, env } = createEnv();
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES (100, 'ada', 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO settings (key, value_json)
      VALUES ('groups.audit_chat_id', '-1002829359850');

      INSERT INTO birthday_preferences (user_id, month, day, year, wants_ai_card, prompt_ideas_json)
      VALUES (100, 5, 31, 1990, 1, '[]');

      INSERT INTO birthday_cards (
        id,
        scope_type,
        user_id,
        state,
        r2_key,
        file_name,
        mime_type,
        uploaded_by_user_id
      )
      VALUES
        (10, 'member', 100, 'available', 'birthday/cards/member/100/one.png', 'one.png', 'image/png', 300),
        (11, 'member', 100, 'available', 'birthday/cards/member/100/two.png', 'two.png', 'image/png', 400),
        (12, 'member', 100, 'available', 'birthday/cards/member/100/three.png', 'three.png', 'image/png', 500);
    `);
    await bucket.put("birthday/cards/member/100/one.png", "one");
    await bucket.put("birthday/cards/member/100/two.png", "two");
    await bucket.put("birthday/cards/member/100/three.png", "three");

    const initial = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z"));
    const planned = db.sqlite.prepare(`
      SELECT birthday_card_id, is_initial, scheduled_at, status
      FROM birthday_send_log
      ORDER BY scheduled_at, id
    `).all() as Array<{
      birthday_card_id: number;
      is_initial: number;
      scheduled_at: string;
      status: string;
    }>;

    expect(initial).toEqual({ checked: 1, sent: 1, skipped: 0 });
    expect(planned).toHaveLength(3);
    expect(planned[0]).toEqual({
      birthday_card_id: 10,
      is_initial: 1,
      scheduled_at: "2026-05-31T07:15:00.000Z",
      status: "sent",
    });

    const scheduledTimes = planned.map((delivery) => new Date(delivery.scheduled_at).getTime());
    expect(new Set(scheduledTimes).size).toBe(3);
    expect(scheduledTimes[1] - scheduledTimes[0]).toBeGreaterThanOrEqual(15 * 60 * 1000);
    expect(scheduledTimes[2] - scheduledTimes[1]).toBeGreaterThanOrEqual(15 * 60 * 1000);
    expect(planned.slice(1).every((delivery) => (
      delivery.scheduled_at >= "2026-05-31T07:30:00.000Z"
      && delivery.scheduled_at <= "2026-05-31T18:00:00.000Z"
      && delivery.status === "pending"
    ))).toBe(true);

    for (const delivery of planned.slice(1)) {
      await runBirthdayGreetingSender(env, new Date(delivery.scheduled_at));
    }
    await runBirthdayGreetingSender(env, new Date(planned[2].scheduled_at));

    expect(vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => String(input).includes("/sendPhoto"))).toHaveLength(3);
    expect(db.sqlite.prepare("SELECT id, state FROM birthday_cards ORDER BY id").all()).toEqual([
      { id: 10, state: "used" },
      { id: 11, state: "used" },
      { id: 12, state: "used" },
    ]);
    expect(db.sqlite.prepare("SELECT status FROM birthday_send_log ORDER BY id").all()).toEqual([
      { status: "sent" },
      { status: "sent" },
      { status: "sent" },
    ]);
  });

  it("reserves one generic image once and logs text fallback for the second member", async () => {
    const { db, bucket, env } = createEnv();
    seedFixture(db);
    await bucket.put("birthday/cards/global-one", "image-one", {
      httpMetadata: { contentType: "image/png" },
    });

    const result = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z"));
    const retry = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:30.000Z"));

    expect(result).toEqual({ checked: 2, sent: 2, skipped: 0 });
    expect(retry).toEqual({ checked: 0, sent: 0, skipped: 0 });
    expect(
      db.sqlite.prepare("SELECT id, state, used_for_user_id FROM birthday_cards").all(),
    ).toEqual([{ id: 1, state: "used", used_for_user_id: 100 }]);
    expect(
      db.sqlite.prepare(`
        SELECT user_id, celebration_date, status, birthday_card_id
        FROM birthday_send_log
        ORDER BY user_id
      `).all(),
    ).toEqual([
      { user_id: 100, celebration_date: "2026-05-31", status: "sent", birthday_card_id: 1 },
      { user_id: 200, celebration_date: "2026-05-31", status: "sent", birthday_card_id: null },
    ]);
    expect(vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => String(input).includes("/sendPhoto"))).toHaveLength(1);
    expect(vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => String(input).includes("/sendMessage"))).toHaveLength(1);
  });

  it("sends an assigned member image without requiring AI consent", async () => {
    const { db, bucket, env } = createEnv();
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES (100, 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO settings (key, value_json)
      VALUES ('groups.audit_chat_id', '-1002829359850');

      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (100, 5, 31, 0, '[]');

      INSERT INTO birthday_cards (
        id,
        scope_type,
        user_id,
        state,
        r2_key,
        file_name,
        mime_type,
        uploaded_by_user_id
      )
      VALUES (
        10,
        'member',
        100,
        'available',
        'birthday/cards/member/100/manual.png',
        'manual.png',
        'image/png',
        300
      );
    `);
    await bucket.put("birthday/cards/member/100/manual.png", "manual-image", {
      httpMetadata: { contentType: "image/png" },
    });

    const result = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z"));

    expect(result).toEqual({ checked: 1, sent: 1, skipped: 0 });
    expect(vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => String(input).includes("/sendPhoto"))).toHaveLength(1);
    expect(db.sqlite.prepare("SELECT state, used_for_user_id FROM birthday_cards WHERE id = 10").get()).toEqual({
      state: "used",
      used_for_user_id: 100,
    });
  });

  it("keeps the initial text greeting without consuming a missing member image", async () => {
    const { db, env } = createEnv();
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES (100, 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO settings (key, value_json)
      VALUES ('groups.audit_chat_id', '-1002829359850');

      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (100, 5, 31, 0, '[]');

      INSERT INTO birthday_cards (
        id,
        scope_type,
        user_id,
        state,
        r2_key,
        file_name,
        mime_type,
        uploaded_by_user_id
      )
      VALUES (
        10,
        'member',
        100,
        'available',
        'birthday/cards/member/100/missing.png',
        'missing.png',
        'image/png',
        300
      );
    `);

    const result = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z"));
    const repeat = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:16:00.000Z"));

    expect(result).toEqual({ checked: 1, sent: 1, skipped: 0 });
    expect(repeat).toEqual({ checked: 0, sent: 0, skipped: 0 });
    expect(vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => String(input).includes("/sendPhoto"))).toHaveLength(0);
    expect(vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => String(input).includes("/sendMessage"))).toHaveLength(1);
    expect(db.sqlite.prepare("SELECT state, used_for_user_id FROM birthday_cards WHERE id = 10").get()).toEqual({
      state: "available",
      used_for_user_id: null,
    });
    expect(db.sqlite.prepare("SELECT status, birthday_card_id FROM birthday_send_log WHERE user_id = 100").get()).toEqual({
      status: "sent",
      birthday_card_id: null,
    });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM birthday_send_log WHERE user_id = 100").get()).toEqual({
      count: 1,
    });
  });

  it("does not send a card that is no longer available", async () => {
    const { db, bucket, env } = createEnv();
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES (100, 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO settings (key, value_json)
      VALUES ('groups.audit_chat_id', '-1002829359850');

      INSERT INTO birthday_cards (
        id, scope_type, user_id, state, r2_key, file_name, mime_type, uploaded_by_user_id
      )
      VALUES (
        10, 'member', 100, 'archived', 'birthday/cards/member/100/archived.png',
        'archived.png', 'image/png', 300
      );

      INSERT INTO birthday_send_log (
        user_id, celebration_date, is_initial, scheduled_at, status, birthday_card_id,
        birthday_card_author_user_id
      )
      VALUES (
        100, '2026-05-31', 1, '2026-05-31T07:15:00.000Z', 'pending', 10, 300
      );
    `);
    await bucket.put("birthday/cards/member/100/archived.png", "archived-image");

    const result = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z"));

    expect(result).toEqual({ checked: 1, sent: 0, skipped: 1 });
    expect(vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => (
      String(input).includes("/sendPhoto") || String(input).includes("/sendMessage")
    ))).toHaveLength(0);
    expect(db.sqlite.prepare("SELECT status FROM birthday_send_log WHERE birthday_card_id = 10").get()).toEqual({
      status: "skipped",
    });
  });

  it("retries transient member checks before marking a birthday skipped", async () => {
    const { db, env } = createEnv();
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES (100, 'ada', 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO settings (key, value_json)
      VALUES ('groups.audit_chat_id', '-1002829359850');

      INSERT INTO birthday_preferences (user_id, month, day, year, wants_ai_card, prompt_ideas_json)
      VALUES (100, 5, 31, NULL, 0, '[]');
    `);

    let memberChecks = 0;
    vi.stubGlobal("fetch", vi.fn(async (input) => {
      const url = new URL(String(input));

      if (url.pathname.endsWith("/getChatMember")) {
        memberChecks += 1;
        if (memberChecks === 1) {
          return new Response(JSON.stringify({ ok: false }), { status: 502 });
        }
        return new Response(JSON.stringify({ ok: true, result: { status: "member" } }), {
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname.endsWith("/sendMessage")) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 701 } }), {
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    }));

    const result = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z"));

    expect(result).toEqual({ checked: 1, sent: 1, skipped: 0 });
    expect(memberChecks).toBe(2);
    expect(db.sqlite.prepare("SELECT status, telegram_message_id FROM birthday_send_log").get()).toEqual({
      status: "sent",
      telegram_message_id: 701,
    });
  });

  it("keeps failed member checks recoverable for a later sender run", async () => {
    const { db, env } = createEnv();
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES (100, 'ada', 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO settings (key, value_json)
      VALUES ('groups.audit_chat_id', '-1002829359850');

      INSERT INTO birthday_preferences (user_id, month, day, year, wants_ai_card, prompt_ideas_json)
      VALUES (100, 5, 31, NULL, 0, '[]');
    `);

    let memberChecksRecover = false;
    vi.stubGlobal("fetch", vi.fn(async (input) => {
      const url = new URL(String(input));

      if (url.pathname.endsWith("/getChatMember")) {
        if (!memberChecksRecover) {
          return new Response(JSON.stringify({ ok: false }), { status: 502 });
        }
        return new Response(JSON.stringify({ ok: true, result: { status: "member" } }), {
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname.endsWith("/sendMessage")) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 704 } }), {
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    }));

    const failed = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z"));

    expect(failed).toEqual({ checked: 1, sent: 0, skipped: 1 });
    expect(db.sqlite.prepare("SELECT status FROM birthday_send_log WHERE user_id = 100").get()).toEqual({
      status: "failed",
    });

    memberChecksRecover = true;
    const recovered = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:30:00.000Z"));

    expect(recovered).toEqual({ checked: 1, sent: 1, skipped: 0 });
    expect(db.sqlite.prepare("SELECT status, telegram_message_id FROM birthday_send_log WHERE user_id = 100").get()).toEqual({
      status: "sent",
      telegram_message_id: 704,
    });
  });

  it("retries an explicit Telegram send error one minute later", async () => {
    const { db, bucket, env } = createEnv();
    seedFixture(db);
    await bucket.put("birthday/cards/global-one", "image-one", {
      httpMetadata: { contentType: "image/png" },
    });

    let photoAttempts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input) => {
      const url = new URL(String(input));

      if (url.pathname.endsWith("/getChatMember")) {
        return new Response(JSON.stringify({ ok: true, result: { status: "member" } }), {
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname.endsWith("/sendPhoto")) {
        photoAttempts += 1;
        if (photoAttempts === 1) {
          return new Response(JSON.stringify({ ok: false, description: "temporary" }), { status: 502 });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 702 } }), {
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname.endsWith("/sendMessage")) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 703 } }), {
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    }));

    const failed = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z"));
    const tooEarly = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:59.000Z"));
    const recovered = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:16:00.000Z"));

    expect(failed).toEqual({ checked: 2, sent: 1, skipped: 1 });
    expect(tooEarly).toEqual({ checked: 0, sent: 0, skipped: 0 });
    expect(recovered).toEqual({ checked: 1, sent: 1, skipped: 0 });
    expect(photoAttempts).toBe(2);
    expect(db.sqlite.prepare("SELECT status, birthday_card_id FROM birthday_send_log WHERE user_id = 100").get()).toEqual({
      status: "sent",
      birthday_card_id: 1,
    });
  });

  it("assumes an ambiguous Telegram send completed without sending it again", async () => {
    const { db, bucket, env } = createEnv();
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES (100, 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO settings (key, value_json)
      VALUES ('groups.audit_chat_id', '-1002829359850');

      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (100, 5, 31, 0, '[]');

      INSERT INTO birthday_cards (
        id, scope_type, user_id, state, r2_key, file_name, mime_type, uploaded_by_user_id
      )
      VALUES (
        10, 'member', 100, 'available', 'birthday/cards/member/100/ambiguous.png',
        'ambiguous.png', 'image/png', 300
      );
    `);
    await bucket.put("birthday/cards/member/100/ambiguous.png", "ambiguous-image");

    let photoAttempts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/getChatMember")) {
        return new Response(JSON.stringify({ ok: true, result: { status: "member" } }));
      }
      if (url.pathname.endsWith("/sendPhoto")) {
        photoAttempts += 1;
        throw new TypeError("connection closed before a response arrived");
      }
      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    }));

    const result = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z"));

    expect(result).toEqual({ checked: 1, sent: 1, skipped: 0 });
    expect(photoAttempts).toBe(1);
    expect(db.sqlite.prepare(`
      SELECT status, telegram_message_id
      FROM birthday_send_log
      WHERE birthday_card_id = 10
    `).get()).toEqual({ status: "sent", telegram_message_id: null });
    expect(db.sqlite.prepare("SELECT state FROM birthday_cards WHERE id = 10").get()).toEqual({ state: "used" });
  });

  it("does not retry after Telegram accepts a message but delivery finalization fails", async () => {
    const { db, env } = createEnv();
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES (100, 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO settings (key, value_json)
      VALUES ('groups.audit_chat_id', '-1002829359850');

      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (100, 5, 31, 0, '[]');
    `);

    const realDb = env.DB;
    env.DB = {
      prepare(query: string) {
        const statement = realDb.prepare(query);
        if (!query.includes("telegram_message_id = ?")) {
          return statement;
        }

        return {
          bind(...values: unknown[]) {
            statement.bind(...values);
            return this;
          },
          async run() {
            throw new Error("simulated delivery finalization failure");
          },
        };
      },
    } as unknown as D1Database;

    await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z")).catch(() => undefined);
    const nextMinute = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:16:00.000Z"));

    expect(nextMinute).toEqual({ checked: 0, sent: 0, skipped: 0 });
    expect(vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => String(input).includes("/sendMessage"))).toHaveLength(1);
    expect(db.sqlite.prepare(`
      SELECT status, attempt_count, next_attempt_at
      FROM birthday_send_log
      WHERE user_id = 100
    `).get()).toEqual({
      status: "sending",
      attempt_count: 1,
      next_attempt_at: null,
    });
  });

  it("stops after one explicit Telegram retry and keeps the card available", async () => {
    const { db, bucket, env } = createEnv();
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES (100, 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO settings (key, value_json)
      VALUES ('groups.audit_chat_id', '-1002829359850');

      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (100, 5, 31, 0, '[]');

      INSERT INTO birthday_cards (
        id,
        scope_type,
        user_id,
        state,
        r2_key,
        file_name,
        mime_type,
        uploaded_by_user_id
      )
      VALUES (
        10,
        'member',
        100,
        'available',
        'birthday/cards/member/100/original.png',
        'original.png',
        'image/png',
        300
      );
    `);
    await bucket.put("birthday/cards/member/100/original.png", "original-image", {
      httpMetadata: { contentType: "image/png" },
    });

    let photoAttempts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/getChatMember")) {
        return new Response(JSON.stringify({ ok: true, result: { status: "member" } }));
      }
      if (url.pathname.endsWith("/sendPhoto")) {
        photoAttempts += 1;
        return new Response(JSON.stringify({ ok: false, description: "temporary" }), { status: 502 });
      }
      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    }));

    const failed = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z"));

    expect(failed).toEqual({ checked: 1, sent: 0, skipped: 1 });
    expect(photoAttempts).toBe(1);
    expect(db.sqlite.prepare("SELECT state, used_for_user_id FROM birthday_cards WHERE id = 10").get()).toEqual({
      state: "available",
      used_for_user_id: null,
    });
    expect(db.sqlite.prepare(`
      SELECT status, attempt_count, next_attempt_at
      FROM birthday_send_log
      WHERE user_id = 100
    `).get()).toEqual({
      status: "failed",
      attempt_count: 1,
      next_attempt_at: "2026-05-31T07:16:00.000Z",
    });

    const retry = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:16:00.000Z"));
    const later = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:17:00.000Z"));

    expect(retry).toEqual({ checked: 1, sent: 0, skipped: 1 });
    expect(later).toEqual({ checked: 0, sent: 0, skipped: 0 });
    expect(photoAttempts).toBe(2);
    expect(db.sqlite.prepare("SELECT state, used_for_user_id FROM birthday_cards WHERE id = 10").get()).toEqual({
      state: "available",
      used_for_user_id: null,
    });
    expect(db.sqlite.prepare(`
      SELECT status, attempt_count, telegram_message_id, next_attempt_at
      FROM birthday_send_log
      WHERE user_id = 100
    `).get()).toEqual({
      status: "skipped",
      attempt_count: 2,
      telegram_message_id: null,
      next_attempt_at: null,
    });
  });

  it("keeps later deliveries fifteen minutes after a successful one-minute retry", async () => {
    const { db, bucket, env } = createEnv();
    vi.spyOn(Math, "random").mockReturnValue(0);
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES (100, 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO settings (key, value_json)
      VALUES ('groups.audit_chat_id', '-1002829359850');

      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (100, 5, 31, 0, '[]');

      INSERT INTO birthday_cards (
        id, scope_type, user_id, state, r2_key, file_name, mime_type, uploaded_by_user_id
      )
      VALUES
        (10, 'member', 100, 'available', 'birthday/cards/member/100/first.png', 'first.png', 'image/png', 300),
        (11, 'member', 100, 'available', 'birthday/cards/member/100/second.png', 'second.png', 'image/png', 400);
    `);
    await bucket.put("birthday/cards/member/100/first.png", "first-image");
    await bucket.put("birthday/cards/member/100/second.png", "second-image");

    let photoAttempts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/getChatMember")) {
        return new Response(JSON.stringify({ ok: true, result: { status: "member" } }));
      }
      if (url.pathname.endsWith("/sendPhoto")) {
        photoAttempts += 1;
        if (photoAttempts === 1) {
          return new Response(JSON.stringify({ ok: false, description: "temporary" }), { status: 502 });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 705 + photoAttempts } }));
      }
      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    }));

    await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z"));
    await runBirthdayGreetingSender(env, new Date("2026-05-31T07:16:00.000Z"));
    const tooClose = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:30:00.000Z"));
    const separated = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:31:00.000Z"));

    expect(tooClose).toEqual({ checked: 0, sent: 0, skipped: 0 });
    expect(separated).toEqual({ checked: 1, sent: 1, skipped: 0 });
    expect(photoAttempts).toBe(3);
  });

  it("finalizes an interrupted delivery when the card was already confirmed as used", async () => {
    const { db, env } = createEnv();
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES (100, 'ada', 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (100, 5, 31, 0, '[]');

      INSERT INTO birthday_cards (
        id,
        scope_type,
        user_id,
        state,
        r2_key,
        uploaded_by_user_id,
        used_at,
        used_for_user_id
      )
      VALUES (
        10,
        'member',
        100,
        'used',
        'birthday/cards/member/100/confirmed.png',
        300,
        '2026-05-31T07:15:01.000Z',
        100
      );

      INSERT INTO birthday_send_log (
        user_id,
        celebration_date,
        is_initial,
        scheduled_at,
        status,
        birthday_card_id,
        attempt_count,
        claimed_at
      )
      VALUES (
        100,
        '2026-05-31',
        1,
        '2026-05-31T07:15:00.000Z',
        'sending',
        10,
        1,
        '2026-05-31T07:15:00.000Z'
      );
    `);

    const result = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:30:00.000Z"));

    expect(result).toEqual({ checked: 0, sent: 0, skipped: 0 });
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    expect(db.sqlite.prepare(`
      SELECT status, sent_at, claimed_at
      FROM birthday_send_log
      WHERE birthday_card_id = 10
    `).get()).toEqual({
      status: "sent",
      sent_at: "2026-05-31T07:15:01.000Z",
      claimed_at: null,
    });
  });

  it("does not send an expired delivery and reuses its card on the current birthday", async () => {
    const { db, bucket, env } = createEnv();
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES (100, 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO settings (key, value_json)
      VALUES ('groups.audit_chat_id', '-1002829359850');

      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (100, 5, 31, 0, '[]');

      INSERT INTO birthday_cards (
        id, scope_type, user_id, state, r2_key, file_name, mime_type, uploaded_by_user_id
      )
      VALUES (
        10, 'member', 100, 'available', 'birthday/cards/member/100/last-year.png',
        'last-year.png', 'image/png', 300
      );

      INSERT INTO birthday_send_log (
        user_id,
        celebration_date,
        is_initial,
        scheduled_at,
        status,
        birthday_card_id,
        birthday_card_author_user_id,
        attempt_count,
        next_attempt_at
      )
      VALUES (
        100,
        '2025-05-31',
        1,
        '2025-05-31T07:15:00.000Z',
        'failed',
        10,
        300,
        1,
        '2025-05-31T07:16:00.000Z'
      );
    `);
    await bucket.put("birthday/cards/member/100/last-year.png", "last-year-image");

    const result = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z"));

    expect(result).toEqual({ checked: 1, sent: 1, skipped: 0 });
    expect(vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => String(input).includes("/sendPhoto"))).toHaveLength(1);
    expect(db.sqlite.prepare(`
      SELECT celebration_date, status
      FROM birthday_send_log
      WHERE birthday_card_id = 10
      ORDER BY celebration_date
    `).all()).toEqual([
      { celebration_date: "2025-05-31", status: "expired" },
      { celebration_date: "2026-05-31", status: "sent" },
    ]);
  });

  it("does not retry a stale interrupted delivery whose card is still available", async () => {
    const { db, bucket, env } = createEnv();
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES (100, 'ada', 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO settings (key, value_json)
      VALUES ('groups.audit_chat_id', '-1002829359850');

      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (100, 5, 31, 0, '[]');

      INSERT INTO birthday_cards (
        id,
        scope_type,
        user_id,
        state,
        r2_key,
        file_name,
        mime_type,
        uploaded_by_user_id
      )
      VALUES (
        10,
        'member',
        100,
        'available',
        'birthday/cards/member/100/stale.png',
        'stale.png',
        'image/png',
        300
      );

      INSERT INTO birthday_send_log (
        user_id,
        celebration_date,
        is_initial,
        scheduled_at,
        status,
        birthday_card_id,
        attempt_count,
        claimed_at
      )
      VALUES (
        100,
        '2026-05-31',
        1,
        '2026-05-31T07:15:00.000Z',
        'sending',
        10,
        1,
        '2026-05-31T07:15:00.000Z'
      );
    `);
    await bucket.put("birthday/cards/member/100/stale.png", "stale-image");

    const result = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:45:00.000Z"));

    expect(result).toEqual({ checked: 0, sent: 0, skipped: 0 });
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    expect(db.sqlite.prepare(`
      SELECT status, attempt_count
      FROM birthday_send_log
      WHERE birthday_card_id = 10
    `).get()).toEqual({
      status: "sending",
      attempt_count: 1,
    });
  });

  it("does not queue a card when birthday deletion wins after card selection", async () => {
    const { db, env } = createEnv();
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES (100, 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO settings (key, value_json)
      VALUES ('groups.audit_chat_id', '-1002829359850');

      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (100, 5, 31, 0, '[]');

      INSERT INTO birthday_cards (
        id, scope_type, user_id, state, r2_key, uploaded_by_user_id
      )
      VALUES (10, 'member', 100, 'available', 'birthday/cards/member/100/race.png', 300);
    `);

    const realDb = env.DB;
    env.DB = {
      prepare(query: string) {
        const statement = realDb.prepare(query);
        if (!query.includes("FROM birthday_cards") || !query.includes("scope_type = 'member'")) {
          return statement;
        }

        return {
          bind(...values: unknown[]) {
            statement.bind(...values);
            return this;
          },
          async all<T>() {
            const rows = await statement.all<T>();
            await deleteBirthdayPreference(realDb, 100);
            return rows;
          },
        };
      },
    } as unknown as D1Database;

    const result = await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z"));

    expect(result).toEqual({ checked: 0, sent: 0, skipped: 0 });
    expect(db.sqlite.prepare("SELECT state FROM birthday_cards WHERE id = 10").get()).toEqual({ state: "disabled" });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM birthday_send_log").get()).toEqual({ count: 0 });
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("accepts a new same-day author but defers a duplicate author's card until next year", async () => {
    const { db, bucket, env } = createEnv();
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES (100, 'ada', 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO settings (key, value_json)
      VALUES ('groups.audit_chat_id', '-1002829359850');

      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (100, 5, 31, 0, '[]');

      INSERT INTO birthday_cards (
        id,
        scope_type,
        user_id,
        state,
        r2_key,
        file_name,
        mime_type,
        uploaded_by_user_id
      )
      VALUES (
        10,
        'member',
        100,
        'available',
        'birthday/cards/member/100/first.png',
        'first.png',
        'image/png',
        300
      );
    `);
    await bucket.put("birthday/cards/member/100/first.png", "first-image");

    await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z"));

    db.sqlite.exec(`
      INSERT INTO birthday_cards (
        id,
        scope_type,
        user_id,
        state,
        r2_key,
        file_name,
        mime_type,
        uploaded_by_user_id
      )
      VALUES
        (
          11,
          'member',
          100,
          'available',
          'birthday/cards/member/100/same-author.png',
          'same-author.png',
          'image/png',
          300
        ),
        (
          12,
          'member',
          100,
          'available',
          'birthday/cards/member/100/new-author.png',
          'new-author.png',
          'image/png',
          400
        );
    `);
    await bucket.put("birthday/cards/member/100/same-author.png", "same-author-image");
    await bucket.put("birthday/cards/member/100/new-author.png", "new-author-image");

    await runBirthdayGreetingSender(env, new Date("2026-05-31T07:30:00.000Z"));

    const sameDayDeliveries = db.sqlite.prepare(`
      SELECT
        birthday_card_id,
        birthday_card_author_user_id,
        scheduled_at,
        status
      FROM birthday_send_log
      WHERE celebration_date = '2026-05-31'
      ORDER BY scheduled_at, id
    `).all() as Array<{
      birthday_card_id: number;
      birthday_card_author_user_id: number;
      scheduled_at: string;
      status: string;
    }>;
    expect(sameDayDeliveries).toHaveLength(2);
    expect(sameDayDeliveries.map((delivery) => delivery.birthday_card_author_user_id)).toEqual([300, 400]);
    expect(sameDayDeliveries[1]!.scheduled_at >= "2026-05-31T07:45:00.000Z").toBe(true);

    await runBirthdayGreetingSender(env, new Date(sameDayDeliveries[1]!.scheduled_at));

    expect(db.sqlite.prepare("SELECT id, state FROM birthday_cards ORDER BY id").all()).toEqual([
      { id: 10, state: "used" },
      { id: 11, state: "available" },
      { id: 12, state: "used" },
    ]);

    await runBirthdayGreetingSender(env, new Date("2027-05-31T07:15:00.000Z"));

    expect(db.sqlite.prepare(`
      SELECT celebration_date, birthday_card_id, birthday_card_author_user_id, status
      FROM birthday_send_log
      WHERE birthday_card_id = 11
    `).get()).toEqual({
      celebration_date: "2027-05-31",
      birthday_card_id: 11,
      birthday_card_author_user_id: 300,
      status: "sent",
    });
  });

  it("continues overflow deliveries every quarter hour after 20:00", async () => {
    const { db, env } = createEnv();
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES (100, 'ada', 'Ada', 'member', '2026-05-01T00:00:00.000Z');

      INSERT INTO settings (key, value_json)
      VALUES ('groups.audit_chat_id', '-1002829359850');

      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (100, 5, 31, 0, '[]');
    `);
    const cardValues = Array.from({ length: 45 }, (_, index) => {
      const cardId = index + 1;
      const authorId = index + 300;
      return `(${cardId}, 'member', 100, 'available', 'birthday/cards/member/100/${cardId}.png', ${authorId})`;
    }).join(",\n");
    db.sqlite.exec(`
      INSERT INTO birthday_cards (
        id,
        scope_type,
        user_id,
        state,
        r2_key,
        uploaded_by_user_id
      )
      VALUES ${cardValues};
    `);

    await runBirthdayGreetingSender(env, new Date("2026-05-31T07:15:00.000Z"));

    const deliveries = db.sqlite.prepare(`
      SELECT scheduled_at
      FROM birthday_send_log
      ORDER BY scheduled_at, id
    `).all() as Array<{ scheduled_at: string }>;
    const scheduledTimes = deliveries.map((delivery) => new Date(delivery.scheduled_at).getTime());

    expect(deliveries).toHaveLength(45);
    expect(deliveries.at(-1)?.scheduled_at).toBe("2026-05-31T18:15:00.000Z");
    expect(scheduledTimes.every((time, index) => (
      index === 0 || time - scheduledTimes[index - 1]! >= 15 * 60 * 1000
    ))).toBe(true);
  });
});
