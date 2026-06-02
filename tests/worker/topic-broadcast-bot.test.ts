import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeD1Databases, createExecutionContext, FakeR2Bucket, SqliteD1Database } from "../helpers/worker-test-env";
import type { Env } from "../../src/shared/env";
import worker from "../../src/worker/index";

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
    TELEGRAM_BOT_USERNAME: "kornibot_bot",
  };

  return { db, env };
}

function seedSettings(db: SqliteD1Database): void {
  db.sqlite.exec(`
    INSERT INTO settings (key, value_json)
    VALUES
      ('groups.audit_chat_id', '-1002829359850'),
      ('groups.caa_chat_id', '-5555');
  `);
}

async function sendWebhookUpdate(env: Env, payload: unknown): Promise<Response> {
  return worker.fetch(new Request("https://example.com/telegram/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": "super-secret",
    },
    body: JSON.stringify(payload),
  }), env, createExecutionContext());
}

function sentMessageBodies(): Array<Record<string, unknown>> {
  return vi.mocked(globalThis.fetch).mock.calls
    .filter(([input]) => String(input).includes("/sendMessage"))
    .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
}

beforeEach(() => {
  vi.setSystemTime(new Date("2026-06-02T12:00:00.000Z"));
  vi.stubGlobal("fetch", vi.fn(async (input) => {
    const url = new URL(String(input));

    if (url.pathname.endsWith("/getChatMember")) {
      const userId = url.searchParams.get("user_id");
      return new Response(JSON.stringify({
        ok: true,
        result: { status: userId === "100" ? "member" : "left" },
      }), {
        headers: { "content-type": "application/json" },
      });
    }

    if (url.pathname.endsWith("/sendMessage")) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }), {
        headers: { "content-type": "application/json" },
      });
    }

    if (url.pathname.endsWith("/answerCallbackQuery") || url.pathname.endsWith("/setMyCommands")) {
      return new Response(JSON.stringify({ ok: true, result: true }), {
        headers: { "content-type": "application/json" },
      });
    }

    throw new Error(`unexpected Telegram call: ${url.pathname}`);
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
  closeD1Databases(contexts);
});

describe("topic broadcast bot flow", () => {
  it("tracks current active topic names and lists them as CAA buttons", async () => {
    const { db, env } = createEnv();
    seedSettings(db);

    await sendWebhookUpdate(env, {
      update_id: 701,
      message: {
        message_id: 77,
        message_thread_id: 77,
        date: 1_778_100_000,
        chat: { id: -1002829359850, type: "supergroup", title: "Policornis" },
        from: { id: 1, is_bot: false, first_name: "Admin" },
        forum_topic_created: { name: "Comunicats", icon_color: 7_325_095 },
      },
    });
    await sendWebhookUpdate(env, {
      update_id: 702,
      message: {
        message_id: 78,
        message_thread_id: 77,
        date: 1_778_100_010,
        chat: { id: -1002829359850, type: "supergroup", title: "Policornis" },
        from: { id: 1, is_bot: false, first_name: "Admin" },
        forum_topic_edited: { name: "Comunicats CAA" },
      },
    });
    await sendWebhookUpdate(env, {
      update_id: 703,
      message: {
        message_id: 88,
        message_thread_id: 88,
        date: 1_778_100_020,
        chat: { id: -1002829359850, type: "supergroup", title: "Policornis" },
        from: { id: 1, is_bot: false, first_name: "Admin" },
        forum_topic_created: { name: "Tancat", icon_color: 7_325_095 },
      },
    });
    await sendWebhookUpdate(env, {
      update_id: 704,
      message: {
        message_id: 89,
        message_thread_id: 88,
        date: 1_778_100_030,
        chat: { id: -1002829359850, type: "supergroup", title: "Policornis" },
        from: { id: 1, is_bot: false, first_name: "Admin" },
        forum_topic_closed: {},
      },
    });

    await sendWebhookUpdate(env, {
      update_id: 705,
      message: {
        message_id: 20,
        date: 1_778_100_040,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "/kornibot",
      },
    });

    expect(db.sqlite.prepare("SELECT message_thread_id, name, is_closed FROM forum_topics ORDER BY message_thread_id").all()).toEqual([
      { message_thread_id: 77, name: "Comunicats CAA", is_closed: 0 },
      { message_thread_id: 88, name: "Tancat", is_closed: 1 },
    ]);
    expect(sentMessageBodies().at(-1)).toMatchObject({
      chat_id: 100,
      text: "Tria topic.",
      reply_markup: {
        inline_keyboard: [[{ text: "Comunicats CAA", callback_data: "kb:t:77" }]],
      },
    });
  });

  it("learns topic names from reply metadata on regular topic messages", async () => {
    const { db, env } = createEnv();
    seedSettings(db);

    await sendWebhookUpdate(env, {
      update_id: 710,
      message: {
        message_id: 79016,
        message_thread_id: 11490,
        date: 1_780_395_712,
        chat: { id: -1002829359850, type: "supergroup", title: "Policornis", is_forum: true },
        from: { id: 349823845, is_bot: false, first_name: "Noemi", username: "PixelPineapple" },
        reply_to_message: {
          message_id: 11490,
          message_thread_id: 11490,
          date: 1_759_776_233,
          chat: { id: -1002829359850, type: "supergroup", title: "Policornis", is_forum: true },
          from: { id: 349823845, is_bot: false, first_name: "Noemi", username: "PixelPineapple" },
          forum_topic_created: { name: "PolidramON", icon_color: 13_338_331 },
          is_topic_message: true,
        },
        text: "regular topic message",
        is_topic_message: true,
      },
    });
    await sendWebhookUpdate(env, {
      update_id: 711,
      message: {
        message_id: 24,
        date: 1_780_395_713,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "/kornibot",
      },
    });

    expect(db.sqlite.prepare("SELECT message_thread_id, name, is_closed FROM forum_topics").all()).toEqual([
      { message_thread_id: 11490, name: "PolidramON", is_closed: 0 },
    ]);
    expect(sentMessageBodies().at(-1)).toMatchObject({
      chat_id: 100,
      text: "Tria topic.",
      reply_markup: {
        inline_keyboard: [[{ text: "PolidramON", callback_data: "kb:t:11490" }]],
      },
    });
  });

  it("does not replace a current edited topic name with old reply metadata", async () => {
    const { db, env } = createEnv();
    seedSettings(db);

    await sendWebhookUpdate(env, {
      update_id: 712,
      message: {
        message_id: 76102,
        message_thread_id: 803,
        date: 1_778_531_938,
        chat: { id: -1002829359850, type: "supergroup", title: "Policornis", is_forum: true },
        from: { id: 1508679899, is_bot: false, first_name: "Ester", username: "Ester_tmg" },
        reply_to_message: {
          message_id: 803,
          message_thread_id: 803,
          date: 1_756_156_488,
          chat: { id: -1002829359850, type: "supergroup", title: "Policornis", is_forum: true },
          from: { id: 7689220062, is_bot: false, first_name: "Pe", username: "pennyalgodon" },
          forum_topic_created: { name: "Recomendaciones", icon_color: 16_766_590 },
          is_topic_message: true,
        },
        forum_topic_edited: { name: "Recomanacions i Musica!" },
        is_topic_message: true,
      },
    });
    await sendWebhookUpdate(env, {
      update_id: 713,
      message: {
        message_id: 79000,
        message_thread_id: 803,
        date: 1_780_395_714,
        chat: { id: -1002829359850, type: "supergroup", title: "Policornis", is_forum: true },
        from: { id: 349823845, is_bot: false, first_name: "Noemi", username: "PixelPineapple" },
        reply_to_message: {
          message_id: 803,
          message_thread_id: 803,
          date: 1_756_156_488,
          chat: { id: -1002829359850, type: "supergroup", title: "Policornis", is_forum: true },
          from: { id: 7689220062, is_bot: false, first_name: "Pe", username: "pennyalgodon" },
          forum_topic_created: { name: "Recomendaciones", icon_color: 16_766_590 },
          is_topic_message: true,
        },
        text: "new regular message",
        is_topic_message: true,
      },
    });

    expect(db.sqlite.prepare("SELECT message_thread_id, name FROM forum_topics").all()).toEqual([
      { message_thread_id: 803, name: "Recomanacions i Musica!" },
    ]);
  });

  it("lists only topics with activity in the last month", async () => {
    const { db, env } = createEnv();
    seedSettings(db);

    await sendWebhookUpdate(env, {
      update_id: 714,
      message: {
        message_id: 300,
        message_thread_id: 300,
        date: 1_764_588_000,
        chat: { id: -1002829359850, type: "supergroup", title: "Policornis" },
        from: { id: 1, is_bot: false, first_name: "Admin" },
        forum_topic_created: { name: "Sense activitat", icon_color: 7_325_095 },
      },
    });
    await sendWebhookUpdate(env, {
      update_id: 715,
      message: {
        message_id: 400,
        message_thread_id: 400,
        date: 1_780_422_000,
        chat: { id: -1002829359850, type: "supergroup", title: "Policornis" },
        from: { id: 1, is_bot: false, first_name: "Admin" },
        forum_topic_created: { name: "Actiu", icon_color: 7_325_095 },
      },
    });
    await sendWebhookUpdate(env, {
      update_id: 716,
      message: {
        message_id: 25,
        date: 1_780_422_010,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "/kornibot",
      },
    });

    expect(db.sqlite.prepare("SELECT message_thread_id, name FROM forum_topics ORDER BY message_thread_id").all()).toEqual([
      { message_thread_id: 300, name: "Sense activitat" },
      { message_thread_id: 400, name: "Actiu" },
    ]);
    expect(sentMessageBodies().at(-1)).toMatchObject({
      chat_id: 100,
      text: "Tria topic.",
      reply_markup: {
        inline_keyboard: [[{ text: "Actiu", callback_data: "kb:t:400" }]],
      },
    });
  });

  it("rejects topic broadcast commands from non-CAA members", async () => {
    const { db, env } = createEnv();
    seedSettings(db);

    const response = await sendWebhookUpdate(env, {
      update_id: 706,
      message: {
        message_id: 21,
        date: 1_778_100_050,
        chat: { id: 200, type: "private" },
        from: { id: 200, is_bot: false, first_name: "Noa", username: "noa" },
        text: "/kornibot",
      },
    });

    expect(response.status).toBe(200);
    expect(sentMessageBodies().at(-1)).toMatchObject({
      chat_id: 200,
      text: "Nomes CAA pot enviar missatges com Kornibot.",
    });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM bot_flow_states").get()).toEqual({ count: 0 });
  });

  it("sends the private draft as Kornibot to the selected audit topic", async () => {
    const { db, env } = createEnv();
    seedSettings(db);

    await sendWebhookUpdate(env, {
      update_id: 707,
      message: {
        message_id: 77,
        message_thread_id: 77,
        date: 1_778_100_060,
        chat: { id: -1002829359850, type: "supergroup", title: "Policornis" },
        from: { id: 1, is_bot: false, first_name: "Admin" },
        forum_topic_created: { name: "Comunicats", icon_color: 7_325_095 },
      },
    });
    await sendWebhookUpdate(env, {
      update_id: 708,
      callback_query: {
        id: "cb-topic",
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        message: {
          message_id: 22,
          date: 1_778_100_070,
          chat: { id: 100, type: "private" },
        },
        data: "kb:t:77",
      },
    });
    await sendWebhookUpdate(env, {
      update_id: 709,
      message: {
        message_id: 23,
        date: 1_778_100_080,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "Bon dia CAA",
      },
    });

    expect(sentMessageBodies()).toContainEqual(expect.objectContaining({
      chat_id: -1002829359850,
      message_thread_id: 77,
      text: "Bon dia CAA",
    }));
    expect(sentMessageBodies().at(-1)).toMatchObject({
      chat_id: 100,
      text: "Missatge enviat a Comunicats.",
    });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM bot_flow_states").get()).toEqual({ count: 0 });
  });

  it("marks a selected topic inactive when Telegram rejects the topic send", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = new URL(String(input));

      if (url.pathname.endsWith("/getChatMember")) {
        const userId = url.searchParams.get("user_id");
        return new Response(JSON.stringify({
          ok: true,
          result: { status: userId === "100" ? "member" : "left" },
        }), {
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { chat_id?: number; message_thread_id?: number };
        if (body.chat_id === -1002829359850 && body.message_thread_id === 77) {
          return new Response(JSON.stringify({ ok: false, description: "Bad Request: message thread not found" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }

        return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }), {
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname.endsWith("/answerCallbackQuery") || url.pathname.endsWith("/setMyCommands")) {
        return new Response(JSON.stringify({ ok: true, result: true }), {
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    });
    const { db, env } = createEnv();
    seedSettings(db);

    await sendWebhookUpdate(env, {
      update_id: 717,
      message: {
        message_id: 77,
        message_thread_id: 77,
        date: 1_778_100_060,
        chat: { id: -1002829359850, type: "supergroup", title: "Policornis" },
        from: { id: 1, is_bot: false, first_name: "Admin" },
        forum_topic_created: { name: "Esborrat", icon_color: 7_325_095 },
      },
    });
    await sendWebhookUpdate(env, {
      update_id: 718,
      callback_query: {
        id: "cb-topic-deleted",
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        message: {
          message_id: 26,
          date: 1_778_100_070,
          chat: { id: 100, type: "private" },
        },
        data: "kb:t:77",
      },
    });
    await sendWebhookUpdate(env, {
      update_id: 719,
      message: {
        message_id: 27,
        date: 1_778_100_080,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "Bon dia CAA",
      },
    });

    expect(db.sqlite.prepare("SELECT is_hidden FROM forum_topics WHERE message_thread_id = 77").get()).toEqual({
      is_hidden: 1,
    });
    expect(sentMessageBodies().at(-1)).toMatchObject({
      chat_id: 100,
      text: "Topic no disponible. L'he amagat de la llista.",
    });
  });
});
