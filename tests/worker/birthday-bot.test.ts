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

  return { db, bucket, env };
}

function seedSettings(db: SqliteD1Database): void {
  db.sqlite.exec(`
    INSERT INTO settings (key, value_json)
    VALUES
      ('groups.audit_chat_id', '-1002829359850'),
      ('groups.caa_chat_id', '-5555');
    INSERT INTO auth_roles (user_id, role, granted_via, is_active)
    VALUES (100, 'caa_member', 'telegram_caa', 1);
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

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (input) => {
    const url = new URL(String(input));

    if (url.pathname.endsWith("/getChatMember")) {
      return new Response(JSON.stringify({ ok: true, result: { status: "member" } }), {
        headers: { "content-type": "application/json" },
      });
    }

    if (url.pathname.endsWith("/sendMessage")) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }), {
        headers: { "content-type": "application/json" },
      });
    }

    if (url.pathname.endsWith("/sendSticker")) {
      return new Response(JSON.stringify({
        ok: true,
        result: {
          message_id: 901,
          date: 1_778_000_000,
          chat: { id: 100, type: "private" },
          sticker: {
            width: 512,
            height: 512,
            emoji: "🎂",
            is_animated: false,
            is_video: false,
            type: "regular",
            file_id: "birthday-sticker-file-id",
            file_unique_id: "birthday-sticker-unique-id",
            file_size: 56_662,
          },
        },
      }), {
        headers: { "content-type": "application/json" },
      });
    }

    if (url.pathname.endsWith("/sendMediaGroup")) {
      const form = vi.mocked(globalThis.fetch).mock.calls.at(-1)?.[1]?.body as FormData;
      const media = JSON.parse(String(form.get("media"))) as unknown[];
      return new Response(JSON.stringify({
        ok: true,
        result: media.map((_, index) => ({
          message_id: 910 + index,
          photo: [{
            file_id: `character-sheet-file-${index}`,
            file_unique_id: `character-sheet-unique-${index}`,
          }],
        })),
      }), {
        headers: { "content-type": "application/json" },
      });
    }

    if (
      url.pathname.endsWith("/sendPhoto")
      || url.pathname.endsWith("/answerCallbackQuery")
      || url.pathname.endsWith("/setMyCommands")
      || url.pathname.endsWith("/deleteMessage")
      || url.pathname.endsWith("/sendChatAction")
      || url.pathname.endsWith("/setMessageReaction")
    ) {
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

describe("birthday bot flows", () => {
  it("starts /aniversari in private chat without writing private messages to raw_events", async () => {
    const { db, env } = createEnv();
    seedSettings(db);

    const response = await sendWebhookUpdate(env, {
      update_id: 501,
      message: {
        message_id: 10,
        date: 1_778_000_000,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "/aniversari",
      },
    });

    expect(response.status).toBe(200);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM raw_events").get()).toEqual({ count: 0 });
    expect(db.sqlite.prepare("SELECT user_id, flow, step FROM bot_flow_states").all()).toEqual([
      { user_id: 100, flow: "birthday", step: "month" },
    ]);
  });

  it("replaces a birthday button prompt immediately", async () => {
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (100, 'birthday', 'month', '{"promptMessageId":30}', '2099-01-01T00:00:00.000Z');
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 519,
      callback_query: {
        id: "cb-birthday-month",
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        message: {
          message_id: 30,
          date: 1_778_000_019,
          chat: { id: 100, type: "private" },
        },
        data: "bday:month:4",
      },
    });
    const telegramCalls = vi.mocked(globalThis.fetch).mock.calls
      .map(([input, init]) => ({
        method: new URL(String(input)).pathname.split("/").at(-1),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      }))
      .filter(({ method }) => method !== "getChatMember");
    const flow = db.sqlite.prepare(`
      SELECT step, state_json
      FROM bot_flow_states
      WHERE user_id = 100 AND flow = 'birthday'
    `).get() as { step: string; state_json: string };

    expect(response.status).toBe(200);
    expect(telegramCalls.map(({ method }) => method)).toEqual([
      "answerCallbackQuery",
      "deleteMessage",
      "sendMessage",
    ]);
    expect(telegramCalls[1]?.body).toEqual({
      chat_id: 100,
      message_id: 30,
    });
    expect(flow).toEqual({
      step: "day",
      state_json: JSON.stringify({ month: 4, promptMessageId: 900 }),
    });
  });

  it("guides birthday collection with the complete member prompts", async () => {
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (100, 'birthday', 'day', '{"month":4}', '2099-01-01T00:00:00.000Z');
    `);

    const callbackData = ["bday:day:23", "bday:year:none", "bday:ai:1", "bday:portrait:1"];
    for (const [index, data] of callbackData.entries()) {
      expect((await sendWebhookUpdate(env, {
        update_id: 520 + index,
        callback_query: {
          id: `cb-birthday-${index}`,
          from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
          message: {
            message_id: 30 + index,
            date: 1_778_000_020 + index,
            chat: { id: 100, type: "private" },
          },
          data,
        },
      })).status).toBe(200);
    }

    const sentTexts = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .map((body) => body.text);
    const deletedMessageIds = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/deleteMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { message_id?: number })
      .map((body) => body.message_id);
    const flow = db.sqlite.prepare(`
      SELECT step, state_json
      FROM bot_flow_states
      WHERE user_id = 100 AND flow = 'birthday'
    `).get() as { step: string; state_json: string };

    expect(sentTexts).toEqual([
      "Any de naixement? Escriu-me'l amb el teclat o bé prem Omet si no el vols dir",
      "Vols rebre una felicitació personalitzada de Kornibot utilitzant una imatge feta per IA?",
      "Autoritzes que s'utilitzi la teva imatge per crear la felicitació personalitzada?",
      "Escriu-me les teves aficions perquè pugui fer-te una felicitació personalitzada!\n\nSeries, llibres, pel·lis, hobbies, records d'infància... Posa-me'ls separats per comes.",
    ]);
    expect(deletedMessageIds).toEqual([30, 31, 32, 33]);
    expect(flow).toEqual({
      step: "ideas",
      state_json: JSON.stringify({
        month: 4,
        day: 23,
        year: null,
        allowsPortraitUse: true,
        promptMessageId: 900,
      }),
    });
  });

  it.each([
    { action: "bday:restart", flowState: null },
    { action: "bday:delete", flowState: null },
  ])("removes the prior prompt for $action immediately", async ({ action, flowState }) => {
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES (100, 'ada', 'Ada', 'member', '2026-05-06T12:00:00.000Z');
    `);
    if (flowState) {
      db.sqlite.prepare(`
        INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
        VALUES (100, 'birthday', ?, ?, '2099-01-01T00:00:00.000Z')
      `).run(flowState.step, flowState.stateJson);
    } else {
      db.sqlite.exec(`
        INSERT INTO birthday_preferences (user_id, month, day, year, wants_ai_card, prompt_ideas_json)
        VALUES (100, 4, 23, 1990, 1, '[]');
      `);
    }

    const response = await sendWebhookUpdate(env, {
      update_id: 524,
      callback_query: {
        id: `cb-${action}`,
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        message: {
          message_id: 40,
          date: 1_778_000_024,
          chat: { id: 100, type: "private" },
        },
        data: action,
      },
    });
    const methods = vi.mocked(globalThis.fetch).mock.calls
      .map(([input]) => new URL(String(input)).pathname.split("/").at(-1));

    expect(response.status).toBe(200);
    expect(methods).toEqual([
      "answerCallbackQuery",
      "deleteMessage",
      "sendMessage",
    ]);
  });

  it("removes the AI choice immediately and sends the sticker before confirming", async () => {
    const { db, bucket, env } = createEnv();
    seedSettings(db);
    await bucket.put(
      "deploy-assets/stickers/kornibot-birthday-flow-complete.webp",
      "birthday-sticker",
      { httpMetadata: { contentType: "image/webp" } },
    );
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES (100, 'ada', 'Ada', 'member', '2026-05-06T12:00:00.000Z');
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (
        100,
        'birthday',
        'ai',
        '{"month":4,"day":23,"year":1990,"promptMessageId":40}',
        '2099-01-01T00:00:00.000Z'
      );
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 525,
      callback_query: {
        id: "cb-bday-ai-no",
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        message: {
          message_id: 40,
          date: 1_778_000_025,
          chat: { id: 100, type: "private" },
        },
        data: "bday:ai:0",
      },
    });
    const methods = vi.mocked(globalThis.fetch).mock.calls
      .map(([input]) => new URL(String(input)).pathname.split("/").at(-1));

    expect(response.status).toBe(200);
    expect(methods).toEqual([
      "answerCallbackQuery",
      "deleteMessage",
      "sendSticker",
      "sendMessage",
    ]);
    expect(db.sqlite.prepare(`
      SELECT allows_portrait_use
      FROM birthday_preferences
      WHERE user_id = 100
    `).get()).toEqual({ allows_portrait_use: null });
    expect(db.sqlite.prepare(`
      SELECT file_id
      FROM telegram_media_cache
      WHERE media_kind = 'sticker'
    `).get()).toEqual({ file_id: "birthday-sticker-file-id" });
  });

  it("continues with hobbies after portrait use is denied", async () => {
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (
        100,
        'birthday',
        'portrait',
        '{"month":4,"day":23,"year":1990,"promptMessageId":40}',
        '2099-01-01T00:00:00.000Z'
      );
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 529,
      callback_query: {
        id: "cb-bday-portrait-no-new-flow",
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        message: {
          message_id: 40,
          date: 1_778_000_029,
          chat: { id: 100, type: "private" },
        },
        data: "bday:portrait:0",
      },
    });

    expect(response.status).toBe(200);
    expect(vi.mocked(globalThis.fetch).mock.calls
      .map(([input]) => new URL(String(input)).pathname.split("/").at(-1))).toEqual([
      "answerCallbackQuery",
      "deleteMessage",
      "sendMessage",
    ]);
    expect(db.sqlite.prepare(`
      SELECT step, state_json
      FROM bot_flow_states
      WHERE user_id = 100 AND flow = 'birthday'
    `).get()).toEqual({
      step: "ideas",
      state_json: JSON.stringify({
        month: 4,
        day: 23,
        year: 1990,
        allowsPortraitUse: false,
        promptMessageId: 900,
      }),
    });
  });

  it("shows saved birthday interests as a Telegram blockquote", async () => {
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES (100, 'ada', 'Ada', 'member', '2026-05-06T12:00:00.000Z');
      INSERT INTO birthday_preferences (user_id, month, day, year, wants_ai_card, prompt_ideas_json)
      VALUES (100, 4, 23, 1990, 1, '["castells","llibres 📚"]');
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 523,
      message: {
        message_id: 33,
        date: 1_778_000_023,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "/aniversari",
      },
    });
    const sendBody = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as {
        text?: string;
        entities?: Array<{ type?: string; offset?: number; length?: number }>;
        reply_markup?: { inline_keyboard?: Array<Array<{ text?: string; callback_data?: string }>> };
      })
      .at(-1);
    const quotedText = "castells, llibres 📚";

    expect(response.status).toBe(200);
    expect(sendBody?.text).toBe(
      `Guardat: 23/4/1990 · AI si.\n\nÚs de la imatge pròpia: No configurat — no autoritzat\n\nAficions:\n${quotedText}`,
    );
    expect(sendBody?.entities).toEqual([{
      type: "blockquote",
      offset: sendBody?.text?.indexOf(quotedText),
      length: quotedText.length,
    }]);
    expect(sendBody?.reply_markup?.inline_keyboard).toContainEqual([{
      text: "Configura la imatge pròpia",
      callback_data: "bday:portrait:setup",
    }]);
  });

  it("lets a legacy member answer only portrait consent without replacing birthday details", async () => {
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES (100, 'ada', 'Ada', 'member', '2026-05-06T12:00:00.000Z');
      INSERT INTO birthday_preferences (user_id, month, day, year, wants_ai_card, prompt_ideas_json)
      VALUES (100, 4, 23, 1990, 1, '["castells","llibres"]');
    `);

    const setupResponse = await sendWebhookUpdate(env, {
      update_id: 526,
      callback_query: {
        id: "cb-bday-portrait-setup",
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        message: {
          message_id: 41,
          date: 1_778_000_026,
          chat: { id: 100, type: "private" },
        },
        data: "bday:portrait:setup",
      },
    });
    const answerResponse = await sendWebhookUpdate(env, {
      update_id: 527,
      callback_query: {
        id: "cb-bday-portrait-no",
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        message: {
          message_id: 42,
          date: 1_778_000_027,
          chat: { id: 100, type: "private" },
        },
        data: "bday:portrait:0",
      },
    });

    expect(setupResponse.status).toBe(200);
    expect(answerResponse.status).toBe(200);
    expect(db.sqlite.prepare(`
      SELECT month, day, year, wants_ai_card, prompt_ideas_json, allows_portrait_use
      FROM birthday_preferences
      WHERE user_id = 100
    `).get()).toEqual({
      month: 4,
      day: 23,
      year: 1990,
      wants_ai_card: 1,
      prompt_ideas_json: JSON.stringify(["castells", "llibres"]),
      allows_portrait_use: 0,
    });
    expect(db.sqlite.prepare(`
      SELECT COUNT(*) AS count
      FROM bot_flow_states
      WHERE user_id = 100 AND flow = 'birthday'
    `).get()).toEqual({ count: 0 });
  });

  it("replies to group /aniversari with a deep link and still audits the command message", async () => {
    const { db, env } = createEnv();
    seedSettings(db);

    const response = await sendWebhookUpdate(env, {
      update_id: 502,
      message: {
        message_id: 11,
        date: 1_778_000_001,
        chat: { id: -1002829359850, type: "supergroup", title: "Policornis" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "/aniversari",
      },
    });

    expect(response.status).toBe(200);
    expect(db.sqlite.prepare("SELECT update_id, event_kind FROM raw_events").all()).toEqual([
      { update_id: 502, event_kind: "message" },
    ]);
    expect(vi.mocked(globalThis.fetch).mock.calls.some(([input]) => String(input).includes("/sendMessage"))).toBe(true);
    const sendMessageCall = vi.mocked(globalThis.fetch).mock.calls.find(([input]) => String(input).includes("/sendMessage"));
    const body = JSON.parse(String(sendMessageCall?.[1]?.body ?? "{}")) as { reply_markup?: { inline_keyboard?: Array<Array<{ url?: string }>> } };
    expect(body.reply_markup?.inline_keyboard?.[0]?.[0]?.url).toBe("https://t.me/kornibot_bot?start=aniversari");
  });

  it("audits group birthday commands when the deep-link reply fails", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));

      if (url.pathname.endsWith("/sendMessage")) {
        return new Response(JSON.stringify({ ok: false, description: "Forbidden" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname.endsWith("/getChatMember")) {
        return new Response(JSON.stringify({ ok: true, result: { status: "member" } }), {
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname.endsWith("/sendPhoto") || url.pathname.endsWith("/answerCallbackQuery") || url.pathname.endsWith("/setMyCommands")) {
        return new Response(JSON.stringify({ ok: true, result: true }), {
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    });
    const { db, env } = createEnv();
    seedSettings(db);

    const response = await sendWebhookUpdate(env, {
      update_id: 514,
      message: {
        message_id: 23,
        date: 1_778_000_013,
        chat: { id: -1002829359850, type: "supergroup", title: "Policornis" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "/felicitacions",
      },
    });

    expect(response.status).toBe(200);
    expect(db.sqlite.prepare("SELECT update_id, event_kind FROM raw_events").all()).toEqual([
      { update_id: 514, event_kind: "message" },
    ]);
  });

  it("starts /start aniversari deep links in private chat", async () => {
    const { db, env } = createEnv();
    seedSettings(db);

    const response = await sendWebhookUpdate(env, {
      update_id: 503,
      message: {
        message_id: 12,
        date: 1_778_000_002,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "/start aniversari",
      },
    });

    expect(response.status).toBe(200);
    expect(db.sqlite.prepare("SELECT user_id, flow, step FROM bot_flow_states").all()).toEqual([
      { user_id: 100, flow: "birthday", step: "month" },
    ]);
  });

  it("shows an empty menu to private users without command access", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));

      if (url.pathname.endsWith("/getChatMember")) {
        return new Response(JSON.stringify({ ok: true, result: { status: "left" } }), {
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname.endsWith("/sendMessage") || url.pathname.endsWith("/answerCallbackQuery") || url.pathname.endsWith("/setMyCommands")) {
        return new Response(JSON.stringify({ ok: true, result: true }), {
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    });
    const { db, env } = createEnv();
    seedSettings(db);

    const response = await sendWebhookUpdate(env, {
      update_id: 508,
      message: {
        message_id: 17,
        date: 1_778_000_007,
        chat: { id: 900, type: "private" },
        from: { id: 900, is_bot: false, first_name: "Noa", username: "noa" },
        text: "/menu",
      },
    });
    const sendBody = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .at(-1);

    expect(response.status).toBe(200);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM raw_events").get()).toEqual({ count: 0 });
    expect(sendBody?.text).toBe("Comandes disponibles:");
  });

  it("shows birthday and card commands to active audit members", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));

      if (url.pathname.endsWith("/getChatMember")) {
        const chatId = url.searchParams.get("chat_id");
        return new Response(JSON.stringify({
          ok: true,
          result: { status: chatId === "-1002829359850" ? "member" : "left" },
        }), {
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname.endsWith("/sendMessage") || url.pathname.endsWith("/answerCallbackQuery") || url.pathname.endsWith("/setMyCommands")) {
        return new Response(JSON.stringify({ ok: true, result: true }), {
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    });
    const { db, env } = createEnv();
    seedSettings(db);

    const response = await sendWebhookUpdate(env, {
      update_id: 509,
      message: {
        message_id: 18,
        date: 1_778_000_008,
        chat: { id: 200, type: "private" },
        from: { id: 200, is_bot: false, first_name: "Pau", username: "pau" },
        text: "/menu",
      },
    });
    const sendBody = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .at(-1);

    expect(response.status).toBe(200);
    expect(sendBody?.text).toContain("/aniversari");
    expect(sendBody?.text).toContain("/felicitacions");
  });

  it("does not show member card commands to CAA users outside the audit group", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));

      if (url.pathname.endsWith("/getChatMember")) {
        const chatId = url.searchParams.get("chat_id");
        return new Response(JSON.stringify({
          ok: true,
          result: { status: chatId === "-5555" ? "member" : "left" },
        }), {
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname.endsWith("/sendMessage") || url.pathname.endsWith("/answerCallbackQuery") || url.pathname.endsWith("/setMyCommands")) {
        return new Response(JSON.stringify({ ok: true, result: true }), {
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    });
    const { db, env } = createEnv();
    seedSettings(db);

    const response = await sendWebhookUpdate(env, {
      update_id: 510,
      message: {
        message_id: 19,
        date: 1_778_000_009,
        chat: { id: 300, type: "private" },
        from: { id: 300, is_bot: false, first_name: "Riu", username: "riu" },
        text: "/menu",
      },
    });
    const sendBody = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .at(-1);

    expect(response.status).toBe(200);
    expect(sendBody?.text).not.toContain("/aniversari");
    expect(sendBody?.text).not.toContain("/felicitacions");
    expect(sendBody?.text).toContain("/kornibot");
  });

  it("pages active members when staff choose a member card target", async () => {
    const { db, env } = createEnv();
    seedSettings(db);
    const memberRows = Array.from({ length: 7 }, (_, index) => {
      const userId = 200 + index;
      return `(${userId}, 'user${index}', 'User ${index}', 'member', '2026-05-06T12:00:00.000Z')`;
    }).join(",");
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES ${memberRows};
      INSERT INTO birthday_preferences (user_id, month, day, year, wants_ai_card, prompt_ideas_json)
      VALUES
        (200, 4, 23, NULL, 0, '[]'),
        (201, 5, 1, NULL, 0, '[]'),
        (202, 5, 2, NULL, 0, '[]'),
        (203, 5, 3, NULL, 0, '[]'),
        (204, 5, 4, NULL, 0, '[]'),
        (205, 5, 5, NULL, 0, '[]'),
        (206, 5, 6, NULL, 0, '[]');
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 512,
      callback_query: {
        id: "cb-member",
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        message: {
          message_id: 21,
          date: 1_778_000_011,
          chat: { id: 100, type: "private" },
        },
        data: "card:member",
      },
    });
    const sendBody = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as {
        text?: string;
        reply_markup?: { inline_keyboard?: Array<Array<{ text?: string; callback_data?: string }>> };
      })
      .at(-1);

    expect(response.status).toBe(200);
    expect(sendBody?.text).toBe("Tria membre.");
    expect(sendBody?.reply_markup?.inline_keyboard?.slice(0, 5)).toEqual([
      [{ text: "User 0 🆕", callback_data: "card:mp:200" }],
      [{ text: "User 1 🆕", callback_data: "card:mp:201" }],
      [{ text: "User 2 🆕", callback_data: "card:mp:202" }],
      [{ text: "User 3 🆕", callback_data: "card:mp:203" }],
      [{ text: "User 4 🆕", callback_data: "card:mp:204" }],
    ]);
    expect(sendBody?.reply_markup?.inline_keyboard?.at(-1)).toEqual([
      { text: "Seguent", callback_data: "card:m:5" },
    ]);
  });

  it("sends both Kornibot character sheets before the member preferences", async () => {
    const { db, bucket, env } = createEnv();
    seedSettings(db);
    await bucket.put("deploy-assets/kornibot-character-sheet.png", "character-sheet", {
      httpMetadata: { contentType: "image/png" },
    });
    await bucket.put("deploy-assets/kornibot-character-sheet-photorealistic.png", "photorealistic-sheet", {
      httpMetadata: { contentType: "image/png" },
    });
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES (200, 'lin', 'Lin', 'member', '2026-05-06T12:00:00.000Z');
      INSERT INTO birthday_preferences (
        user_id,
        month,
        day,
        year,
        wants_ai_card,
        prompt_ideas_json,
        allows_portrait_use
      )
      VALUES (200, 5, 1, NULL, 1, '["castells","llibres"]', 1);
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 513,
      callback_query: {
        id: "cb-member-pick",
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        message: {
          message_id: 22,
          date: 1_778_000_012,
          chat: { id: 100, type: "private" },
        },
        data: "card:mp:200",
      },
    });
    const cachedResponse = await sendWebhookUpdate(env, {
      update_id: 514,
      callback_query: {
        id: "cb-member-pick-cached",
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        message: {
          message_id: 23,
          date: 1_778_000_013,
          chat: { id: 100, type: "private" },
        },
        data: "card:mp:200",
      },
    });
    const calls = vi.mocked(globalThis.fetch).mock.calls;
    const albumCalls = calls.filter(([input]) => String(input).includes("/sendMediaGroup"));
    const firstAlbumCallIndex = calls.indexOf(albumCalls[0]);
    const firstForm = albumCalls[0]?.[1]?.body as FormData | undefined;
    const secondForm = albumCalls[1]?.[1]?.body as FormData | undefined;
    const firstMedia = JSON.parse(String(firstForm?.get("media") ?? "[]")) as Array<{
      type?: string;
      media?: string;
      caption?: string;
    }>;
    const secondMedia = JSON.parse(String(secondForm?.get("media") ?? "[]")) as Array<{
      type?: string;
      media?: string;
      caption?: string;
    }>;
    const photos = [
      firstForm?.get("photo_0") as File,
      firstForm?.get("photo_1") as File,
    ];
    const messages = calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as {
        text?: string;
        entities?: Array<{ type?: string }>;
      });
    const preferences = messages.find((body) => body.text?.startsWith("Nom: Lin"));
    const preferencesCallIndex = calls.findIndex(([, init]) => (
      String(init?.body ?? "").includes('"text":"Nom: Lin')
    ));

    expect(response.status).toBe(200);
    expect(cachedResponse.status).toBe(200);
    expect(albumCalls).toHaveLength(2);
    expect(firstMedia).toEqual([
      {
        type: "photo",
        media: "attach://photo_0",
        caption: "Pots utilitzar aquestes imatges per incloure Kornibot a la IA",
      },
      {
        type: "photo",
        media: "attach://photo_1",
      },
    ]);
    expect(secondMedia).toEqual([
      {
        type: "photo",
        media: "character-sheet-file-0",
        caption: "Pots utilitzar aquestes imatges per incloure Kornibot a la IA",
      },
      {
        type: "photo",
        media: "character-sheet-file-1",
      },
    ]);
    expect(secondForm?.has("photo_0")).toBe(false);
    expect(secondForm?.has("photo_1")).toBe(false);
    expect(photos.map((photo) => photo.name)).toEqual([
      "kornibot-character-sheet.png",
      "kornibot-character-sheet-photorealistic.png",
    ]);
    expect(await Promise.all(photos.map((photo) => photo.text()))).toEqual([
      "character-sheet",
      "photorealistic-sheet",
    ]);
    expect(preferences).toMatchObject({
      text: [
        "Nom: Lin",
        "Aficions: castells, llibres",
        "Accepta felicitacions fetes amb IA: Sí",
        "Ús de fotos de la persona: Sí",
      ].join("\n"),
      entities: [{ type: "blockquote" }],
    });
    expect(messages.some((body) => body.text?.includes("Prompt per copiar:"))).toBe(false);
    expect(firstAlbumCallIndex).toBeLessThan(preferencesCallIndex);
    expect(db.sqlite.prepare(`
      SELECT media_kind, file_name, file_id
      FROM telegram_media_cache
      ORDER BY file_name
    `).all()).toEqual([
      {
        media_kind: "photo",
        file_name: "kornibot-character-sheet-photorealistic.png",
        file_id: "character-sheet-file-1",
      },
      {
        media_kind: "photo",
        file_name: "kornibot-character-sheet.png",
        file_id: "character-sheet-file-0",
      },
    ]);
    expect(db.sqlite.prepare("SELECT step, state_json FROM bot_flow_states WHERE user_id = 100 AND flow = 'cards'").get()).toEqual({
      step: "upload",
      state_json: JSON.stringify({ userId: 200 }),
    });
  });

  it("reports preferences without character sheets when the member rejects AI greetings", async () => {
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES (200, 'lin', 'Lin', 'member', '2026-05-06T12:00:00.000Z');
      INSERT INTO birthday_preferences (user_id, month, day, year, wants_ai_card, prompt_ideas_json)
      VALUES (200, 5, 1, NULL, 0, '["castells","llibres"]');
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 528,
      callback_query: {
        id: "cb-member-pick-no-portrait",
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        message: {
          message_id: 43,
          date: 1_778_000_028,
          chat: { id: 100, type: "private" },
        },
        data: "card:mp:200",
      },
    });
    const calls = vi.mocked(globalThis.fetch).mock.calls;
    const preferences = calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .find((body) => body.text?.startsWith("Nom: Lin"));

    expect(response.status).toBe(200);
    expect(calls.some(([input]) => (
      String(input).includes("/sendPhoto")
      || String(input).includes("/sendMediaGroup")
    ))).toBe(false);
    expect(preferences?.text).toBe([
      "Nom: Lin",
      "Aficions: castells, llibres",
      "Accepta felicitacions fetes amb IA: No",
      "Ús de fotos de la persona: No",
    ].join("\n"));
  });

  it("accepts Telegram photos downloaded with a generic content type", async () => {
    vi.useFakeTimers();
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));

      if (url.pathname.endsWith("/getChatMember")) {
        return new Response(JSON.stringify({ ok: true, result: { status: "member" } }), {
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname.endsWith("/getFile")) {
        return new Response(JSON.stringify({
          ok: true,
          result: { file_path: "photos/card.jpg", file_size: 10 },
        }), {
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname.endsWith("/photos/card.jpg")) {
        return new Response("image-data", {
          headers: { "content-type": "application/octet-stream" },
        });
      }

      if (
        url.pathname.endsWith("/sendMessage")
        || url.pathname.endsWith("/sendPhoto")
        || url.pathname.endsWith("/answerCallbackQuery")
        || url.pathname.endsWith("/setMyCommands")
        || url.pathname.endsWith("/setMessageReaction")
      ) {
        return new Response(JSON.stringify({ ok: true, result: true }), {
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    });
    const { db, bucket, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES (200, 'Lin', 'member', '2026-05-06T12:00:00.000Z');
      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (200, 5, 1, 0, '[]');
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (100, 'cards', 'upload', '{"userId":200}', '9999-12-31T23:59:59.999Z');
    `);

    const responsePromise = sendWebhookUpdate(env, {
      update_id: 516,
      message: {
        message_id: 25,
        date: 1_778_000_015,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        photo: [
          { file_id: "photo-small", file_unique_id: "small", width: 10, height: 10, file_size: 5 },
          { file_id: "photo-big", file_unique_id: "big", width: 100, height: 100, file_size: 10 },
        ],
      },
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const response = await responsePromise;
    const cardRow = db.sqlite.prepare("SELECT scope_type, mime_type FROM birthday_cards").get();
    const sendBody = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .at(-1);

    expect(response.status).toBe(200);
    expect(cardRow).toEqual({ scope_type: "member", mime_type: "image/jpeg" });
    expect(bucket.puts[0]?.body).toBe("image-data");
    expect(bucket.puts[0]?.httpMetadata?.contentType).toBe("image/jpeg");
    expect(sendBody?.text).toBe("Imatge assignada a la felicitació de Lin.");
  });

  it("reacts with thinking and keeps context for an unrealistic year", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (100, 'birthday', 'year', '{"month":4,"day":23,"promptMessageId":700}', '2099-01-01T00:00:00.000Z');
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 505,
      message: {
        message_id: 14,
        date: 1_778_000_004,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "15",
      },
    });
    const sentMessage = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .at(-1);
    const reaction = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/setMessageReaction"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>)
      .at(-1);
    const deletedMessageIds = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/deleteMessage"));

    expect(response.status).toBe(200);
    expect(sentMessage?.text).toContain("No cola");
    expect(reaction).toEqual({
      chat_id: 100,
      message_id: 14,
      reaction: [{ type: "emoji", emoji: "🤔" }],
    });
    expect(deletedMessageIds).toHaveLength(0);
    expect(db.sqlite.prepare("SELECT step, state_json FROM bot_flow_states WHERE user_id = 100 AND flow = 'birthday'").get()).toEqual({
      step: "year",
      state_json: JSON.stringify({ month: 4, day: 23, promptMessageId: 700 }),
    });
  });

  it("shows approval for two seconds before replacing a valid year", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (100, 'birthday', 'year', '{"month":4,"day":23,"promptMessageId":700}', '2099-01-01T00:00:00.000Z');
    `);

    const responsePromise = sendWebhookUpdate(env, {
      update_id: 506,
      message: {
        message_id: 15,
        date: 1_778_000_005,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "90",
      },
    });
    await vi.advanceTimersByTimeAsync(0);

    const methodsBeforeDelay = vi.mocked(globalThis.fetch).mock.calls
      .map(([input]) => new URL(String(input)).pathname.split("/").at(-1));
    expect(methodsBeforeDelay).toEqual([
      "setMessageReaction",
      "sendChatAction",
    ]);

    await vi.advanceTimersByTimeAsync(1_999);
    expect(vi.mocked(globalThis.fetch).mock.calls.some(([input]) => String(input).includes("/deleteMessage"))).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const response = await responsePromise;
    const telegramCalls = vi.mocked(globalThis.fetch).mock.calls.map(([input, init]) => ({
      method: new URL(String(input)).pathname.split("/").at(-1),
      body: typeof init?.body === "string"
        ? JSON.parse(init.body) as Record<string, unknown>
        : {},
    }));

    expect(response.status).toBe(200);
    expect(telegramCalls.map(({ method }) => method)).toEqual([
      "setMessageReaction",
      "sendChatAction",
      "deleteMessage",
      "deleteMessage",
      "sendMessage",
    ]);
    expect(telegramCalls[0]?.body).toEqual({
      chat_id: 100,
      message_id: 15,
      reaction: [{ type: "emoji", emoji: "👌" }],
    });
    expect(telegramCalls.filter(({ method }) => method === "deleteMessage").map(({ body }) => body.message_id)).toEqual([
      700,
      15,
    ]);
    expect(db.sqlite.prepare("SELECT step, state_json FROM bot_flow_states WHERE user_id = 100 AND flow = 'birthday'").get()).toEqual({
      step: "ai",
      state_json: JSON.stringify({ month: 4, day: 23, year: 1990, promptMessageId: 900 }),
    });
  });

  it("saves hobbies before showing approval and replacing their messages", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
    const { db, bucket, env } = createEnv();
    seedSettings(db);
    await bucket.put(
      "deploy-assets/stickers/kornibot-birthday-flow-complete.webp",
      "birthday-sticker",
      { httpMetadata: { contentType: "image/webp" } },
    );
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES (100, 'ada', 'Ada', 'member', '2026-05-06T12:00:00.000Z');
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (
        100,
        'birthday',
        'ideas',
        '{"month":4,"day":23,"year":1990,"allowsPortraitUse":false,"promptMessageId":710}',
        '2099-01-01T00:00:00.000Z'
      );
    `);

    const responsePromise = sendWebhookUpdate(env, {
      update_id: 515,
      message: {
        message_id: 24,
        date: 1_778_000_014,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "castells, llibres",
      },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(db.sqlite.prepare(`
      SELECT month, day, year, wants_ai_card, prompt_ideas_json, allows_portrait_use
      FROM birthday_preferences
      WHERE user_id = 100
    `).get()).toEqual({
      month: 4,
      day: 23,
      year: 1990,
      wants_ai_card: 1,
      prompt_ideas_json: JSON.stringify(["castells", "llibres"]),
      allows_portrait_use: 0,
    });
    expect(vi.mocked(globalThis.fetch).mock.calls
      .map(([input]) => new URL(String(input)).pathname.split("/").at(-1))).toEqual([
      "setMessageReaction",
      "sendChatAction",
    ]);

    await vi.advanceTimersByTimeAsync(2_000);
    const response = await responsePromise;
    const telegramCalls = vi.mocked(globalThis.fetch).mock.calls.map(([input, init]) => ({
      method: new URL(String(input)).pathname.split("/").at(-1),
      body: typeof init?.body === "string"
        ? JSON.parse(init.body) as Record<string, unknown>
        : {},
    }));

    expect(response.status).toBe(200);
    expect(telegramCalls.map(({ method }) => method)).toEqual([
      "setMessageReaction",
      "sendChatAction",
      "deleteMessage",
      "deleteMessage",
      "sendSticker",
      "sendMessage",
    ]);
    expect(telegramCalls[0]?.body).toEqual({
      chat_id: 100,
      message_id: 24,
      reaction: [{ type: "emoji", emoji: "👌" }],
    });
    expect(telegramCalls.filter(({ method }) => method === "deleteMessage").map(({ body }) => body.message_id)).toEqual([
      710,
      24,
    ]);
    expect(telegramCalls.at(-1)?.body.text).toBe("Aniversari guardat.");
  });

  it("keeps a saved birthday when cosmetic Telegram calls fail", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const method = new URL(String(input)).pathname.split("/").at(-1);
      if (method === "sendMessage") {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }), {
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "setMessageReaction" || method === "sendChatAction" || method === "deleteMessage") {
        return new Response(JSON.stringify({ ok: false, description: "cosmetic failure" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected Telegram call: ${method}`);
    });
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO users (user_id, username, first_name, last_membership_status, updated_at)
      VALUES (100, 'ada', 'Ada', 'member', '2026-05-06T12:00:00.000Z');
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (
        100,
        'birthday',
        'ideas',
        '{"month":4,"day":23,"year":1990,"promptMessageId":710}',
        '2099-01-01T00:00:00.000Z'
      );
    `);

    const responsePromise = sendWebhookUpdate(env, {
      update_id: 516,
      message: {
        message_id: 25,
        date: 1_778_000_015,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "castells",
      },
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const response = await responsePromise;
    const sentMessage = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .at(-1);

    expect(response.status).toBe(200);
    expect(db.sqlite.prepare(`
      SELECT month, day, year, wants_ai_card, prompt_ideas_json
      FROM birthday_preferences
      WHERE user_id = 100
    `).get()).toEqual({
      month: 4,
      day: 23,
      year: 1990,
      wants_ai_card: 1,
      prompt_ideas_json: JSON.stringify(["castells"]),
    });
    expect(sentMessage?.text).toBe("Aniversari guardat.");
  });

  it("cancels a stale window-selection flow after the member-only upgrade", async () => {
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (100, 'cards', 'scope', '{"awaiting":"window"}', '2099-01-01T00:00:00.000Z');
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 507,
      message: {
        message_id: 16,
        date: 1_778_000_006,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "999",
      },
    });
    const sendBody = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .at(-1);

    expect(response.status).toBe(200);
    expect(sendBody?.text).toBe("Càrrega de felicitació cancel·lada.");
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM bot_flow_states WHERE user_id = 100 AND flow = 'cards'").get()).toEqual({
      count: 0,
    });
  });

  it("falls back to the real Kornibot username when the Worker var is missing", async () => {
    const { db, env } = createEnv();
    seedSettings(db);
    delete env.TELEGRAM_BOT_USERNAME;

    const response = await sendWebhookUpdate(env, {
      update_id: 504,
      message: {
        message_id: 13,
        date: 1_778_000_003,
        chat: { id: -1002829359850, type: "supergroup", title: "Policornis" },
        from: { id: 100, is_bot: false, first_name: "Ada", username: "ada" },
        text: "/felicitacions",
      },
    });

    expect(response.status).toBe(200);
    const sendMessageCall = vi.mocked(globalThis.fetch).mock.calls.find(([input]) => String(input).includes("/sendMessage"));
    const body = JSON.parse(String(sendMessageCall?.[1]?.body ?? "{}")) as { reply_markup?: { inline_keyboard?: Array<Array<{ url?: string }>> } };
    expect(body.reply_markup?.inline_keyboard?.[0]?.[0]?.url).toBe("https://t.me/kornibot_bot?start=felicitacions");
  });

  it("opens the eligible member picker directly for any active audit member", async () => {
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO users (
        user_id,
        first_name,
        last_membership_status,
        updated_at
      )
      VALUES
        (200, 'Lin', 'member', '2026-07-30T10:00:00.000Z'),
        (201, 'Noa', 'administrator', '2026-07-30T10:00:00.000Z'),
        (202, 'Pau', 'left', '2026-07-30T10:00:00.000Z'),
        (203, 'Riu', 'member', '2026-07-30T10:00:00.000Z'),
        (300, 'Ona', 'member', '2026-07-30T10:00:00.000Z');

      INSERT INTO birthday_preferences (
        user_id,
        month,
        day,
        wants_ai_card,
        prompt_ideas_json,
        allows_portrait_use
      )
      VALUES
        (200, 5, 1, 1, '["castells"]', 1),
        (201, 6, 2, 0, '[]', 0),
        (202, 7, 3, 1, '[]', 1),
        (300, 8, 4, 1, '["robots"]', 1);

      INSERT INTO birthday_cards (
        scope_type,
        user_id,
        state,
        r2_key,
        uploaded_by_user_id
      )
      VALUES
        ('member', 200, 'available', 'birthday/cards/member/200/a.png', 100),
        ('member', 200, 'available', 'birthday/cards/member/200/b.png', 300);
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 530,
      message: {
        message_id: 50,
        date: 1_778_000_030,
        chat: { id: 300, type: "private" },
        from: { id: 300, is_bot: false, first_name: "Ona" },
        text: "/felicitacions",
      },
    });
    const sendBody = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as {
        text?: string;
        reply_markup?: { inline_keyboard?: Array<Array<{ text?: string; callback_data?: string }>> };
      })
      .at(-1);

    expect(response.status).toBe(200);
    expect(sendBody?.text).toBe("Tria membre.");
    expect(sendBody?.reply_markup?.inline_keyboard).toEqual([
      [{ text: "Noa 🆕", callback_data: "card:mp:201" }],
      [{ text: "Lin 2️⃣ 🤖 📸", callback_data: "card:mp:200" }],
    ]);
  });

  it("shows member preferences as a blockquote and keeps the upload flow open", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-30T10:00:00.000Z"));
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES (200, 'Lin', 'member', '2026-07-30T10:00:00.000Z');

      INSERT INTO birthday_preferences (
        user_id,
        month,
        day,
        wants_ai_card,
        prompt_ideas_json,
        allows_portrait_use
      )
      VALUES (200, 5, 1, 0, '["castells","llibres"]', NULL);
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 531,
      callback_query: {
        id: "cb-member-preferences",
        from: { id: 100, is_bot: false, first_name: "Ada" },
        message: {
          message_id: 51,
          date: 1_778_000_031,
          chat: { id: 100, type: "private" },
        },
        data: "card:mp:200",
      },
    });
    const sendBodies = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as {
        text?: string;
        entities?: Array<{ type?: string; offset?: number; length?: number }>;
      });
    const preferences = sendBodies.find((body) => body.text?.startsWith("Nom: Lin"));
    const deletedPicker = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/deleteMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { message_id?: number })
      .at(-1);
    const flow = db.sqlite.prepare(`
      SELECT step, state_json, expires_at
      FROM bot_flow_states
      WHERE user_id = 100 AND flow = 'cards'
    `).get() as { step: string; state_json: string; expires_at: string };
    const uploadPrompt = sendBodies.at(-1);

    expect(response.status).toBe(200);
    expect(preferences).toMatchObject({
      text: [
        "Nom: Lin",
        "Aficions: castells, llibres",
        "Accepta felicitacions fetes amb IA: No",
        "Ús de fotos de la persona: No",
      ].join("\n"),
      entities: [{
        type: "blockquote",
        offset: 0,
        length: 105,
      }],
    });
    expect(uploadPrompt).toEqual({
      chat_id: 100,
      text: "Envia la imatge. Cal que sigui creada manualment.",
      disable_web_page_preview: true,
      entities: [{
        type: "bold",
        offset: 38,
        length: 10,
      }],
    });
    expect(flow.step).toBe("upload");
    expect(flow.state_json).toBe(JSON.stringify({ userId: 200 }));
    expect(flow.expires_at).toBe("9999-12-31T23:59:59.999Z");
    expect(deletedPicker?.message_id).toBe(51);
  });

  it("reacts to an uploaded member image and confirms it after two seconds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-30T18:00:00.000Z"));
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/getChatMember")) {
        return new Response(JSON.stringify({ ok: true, result: { status: "member" } }));
      }
      if (url.pathname.endsWith("/getFile")) {
        return new Response(JSON.stringify({
          ok: true,
          result: { file_path: "photos/member-card.jpg", file_size: 10 },
        }));
      }
      if (url.pathname.endsWith("/photos/member-card.jpg")) {
        return new Response("image-data", {
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (url.pathname.endsWith("/sendMessage")) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }));
      }
      if (url.pathname.endsWith("/setMessageReaction")) {
        return new Response(JSON.stringify({ ok: true, result: true }));
      }
      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    });
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES
        (200, 'Lin', 'member', '2026-07-30T10:00:00.000Z'),
        (300, 'Ona', 'member', '2026-07-30T10:00:00.000Z');
      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (200, 5, 1, 0, '[]');
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (300, 'cards', 'upload', '{"userId":200}', '9999-12-31T23:59:59.999Z');
    `);

    const responsePromise = sendWebhookUpdate(env, {
      update_id: 532,
      message: {
        message_id: 52,
        date: 1_778_000_032,
        chat: { id: 300, type: "private" },
        from: { id: 300, is_bot: false, first_name: "Ona" },
        photo: [{
          file_id: "member-photo",
          file_unique_id: "member-photo-unique",
          width: 100,
          height: 100,
          file_size: 10,
        }],
      },
    });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(vi.mocked(globalThis.fetch).mock.calls.some(([input]) => String(input).includes("/sendMessage"))).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const response = await responsePromise;
    const reaction = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/setMessageReaction"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as {
        message_id?: number;
        reaction?: Array<{ emoji?: string }>;
      })
      .at(-1);
    const confirmation = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .at(-1);

    expect(response.status).toBe(200);
    expect(["😍", "🤩", "🥳"]).toContain(reaction?.reaction?.[0]?.emoji);
    expect(reaction?.message_id).toBe(52);
    expect(confirmation?.text).toBe("Imatge assignada a la felicitació de Lin.");
    expect(db.sqlite.prepare("SELECT user_id, uploaded_by_user_id FROM birthday_cards").get()).toEqual({
      user_id: 200,
      uploaded_by_user_id: 300,
    });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM bot_flow_states WHERE user_id = 300 AND flow = 'cards'").get()).toEqual({
      count: 0,
    });
  });

  it("cancels a pending card flow when the author sends a non-image", async () => {
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES (300, 'Ona', 'member', '2026-07-30T10:00:00.000Z');
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (300, 'cards', 'upload', '{"userId":200}', '9999-12-31T23:59:59.999Z');
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 533,
      message: {
        message_id: 53,
        date: 1_778_000_033,
        chat: { id: 300, type: "private" },
        from: { id: 300, is_bot: false, first_name: "Ona" },
        text: "Ho faré més tard",
      },
    });
    const message = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .at(-1);

    expect(response.status).toBe(200);
    expect(message?.text).toBe("Càrrega de felicitació cancel·lada.");
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM bot_flow_states WHERE user_id = 300 AND flow = 'cards'").get()).toEqual({
      count: 0,
    });
  });

  it("reports an invalid image format and keeps waiting for a retry", async () => {
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES (300, 'Ona', 'member', '2026-07-30T10:00:00.000Z');
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (300, 'cards', 'upload', '{"userId":200}', '9999-12-31T23:59:59.999Z');
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 538,
      message: {
        message_id: 58,
        date: 1_778_000_038,
        chat: { id: 300, type: "private" },
        from: { id: 300, is_bot: false, first_name: "Ona" },
        document: {
          file_id: "not-an-image",
          file_unique_id: "not-an-image-unique",
          file_name: "notes.pdf",
          mime_type: "application/pdf",
          file_size: 10,
        },
      },
    });
    const message = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .at(-1);

    expect(response.status).toBe(200);
    expect(message?.text).toBe("El format no és una imatge vàlida. Torna-ho a provar.");
    expect(db.sqlite.prepare("SELECT step, state_json FROM bot_flow_states WHERE user_id = 300 AND flow = 'cards'").get()).toEqual({
      step: "upload",
      state_json: JSON.stringify({ userId: 200 }),
    });
  });

  it("keeps a long-lived card flow when Telegram cannot verify membership", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/getChatMember")) {
        return new Response(JSON.stringify({ ok: false }), { status: 502 });
      }
      if (url.pathname.endsWith("/sendMessage")) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }));
      }
      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    });
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (300, 'cards', 'upload', '{"userId":200}', '9999-12-31T23:59:59.999Z');
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 540,
      message: {
        message_id: 60,
        date: 1_778_000_040,
        chat: { id: 300, type: "private" },
        from: { id: 300, is_bot: false, first_name: "Ona" },
        photo: [{
          file_id: "member-photo",
          file_unique_id: "member-photo-unique",
          width: 100,
          height: 100,
          file_size: 10,
        }],
      },
    });
    const message = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .at(-1);

    expect(response.status).toBe(200);
    expect(message?.text).toBe("No he pogut verificar si encara ets membre. Torna-ho a provar més tard.");
    expect(db.sqlite.prepare("SELECT step, state_json FROM bot_flow_states WHERE user_id = 300 AND flow = 'cards'").get()).toEqual({
      step: "upload",
      state_json: JSON.stringify({ userId: 200 }),
    });
  });

  it("cancels a card flow with text even when Telegram cannot verify membership", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/getChatMember")) {
        return new Response(JSON.stringify({ ok: false }), { status: 502 });
      }
      if (url.pathname.endsWith("/sendMessage")) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }));
      }
      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    });
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (300, 'cards', 'upload', '{"userId":200}', '9999-12-31T23:59:59.999Z');
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 541,
      message: {
        message_id: 61,
        date: 1_778_000_041,
        chat: { id: 300, type: "private" },
        from: { id: 300, is_bot: false, first_name: "Ona" },
        text: "ho faré més tard",
      },
    });
    const message = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .at(-1);

    expect(response.status).toBe(200);
    expect(message?.text).toBe("Càrrega de felicitació cancel·lada.");
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM bot_flow_states WHERE user_id = 300 AND flow = 'cards'").get()).toEqual({
      count: 0,
    });
    expect(vi.mocked(globalThis.fetch).mock.calls.some(([input]) => String(input).includes("/getChatMember"))).toBe(false);
  });

  it("does not expose storage errors when the downloaded image exceeds the size limit", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/getChatMember")) {
        return new Response(JSON.stringify({ ok: true, result: { status: "member" } }));
      }
      if (url.pathname.endsWith("/getFile")) {
        return new Response(JSON.stringify({
          ok: true,
          result: { file_path: "photos/oversized.jpg", file_size: 10 },
        }));
      }
      if (url.pathname.endsWith("/photos/oversized.jpg")) {
        return new Response(new Uint8Array(10 * 1024 * 1024 + 1), {
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (url.pathname.endsWith("/sendMessage")) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }));
      }
      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    });
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES
        (200, 'Lin', 'member', '2026-07-30T10:00:00.000Z'),
        (300, 'Ona', 'member', '2026-07-30T10:00:00.000Z');
      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (200, 5, 1, 0, '[]');
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (300, 'cards', 'upload', '{"userId":200}', '9999-12-31T23:59:59.999Z');
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 539,
      message: {
        message_id: 59,
        date: 1_778_000_039,
        chat: { id: 300, type: "private" },
        from: { id: 300, is_bot: false, first_name: "Ona" },
        photo: [{
          file_id: "oversized",
          file_unique_id: "oversized-unique",
          width: 100,
          height: 100,
          file_size: 10,
        }],
      },
    });
    const message = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .at(-1);

    expect(response.status).toBe(200);
    expect(message?.text).toBe(
      "No s'ha pogut acceptar la imatge. Comprova que sigui una imatge de 10 MB o menys i torna-ho a provar.",
    );
    expect(db.sqlite.prepare("SELECT step FROM bot_flow_states WHERE user_id = 300 AND flow = 'cards'").get()).toEqual({
      step: "upload",
    });
  });

  it("shows and deletes only the author's own active member image", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-30T10:00:00.000Z"));
    let nextPhotoMessageId = 777;
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/getChatMember")) {
        return new Response(JSON.stringify({ ok: true, result: { status: "member" } }));
      }
      if (url.pathname.endsWith("/sendPhoto")) {
        return new Response(JSON.stringify({
          ok: true,
          result: { message_id: nextPhotoMessageId++ },
        }));
      }
      if (
        url.pathname.endsWith("/answerCallbackQuery")
        || url.pathname.endsWith("/deleteMessage")
      ) {
        return new Response(JSON.stringify({ ok: true, result: true }));
      }
      if (url.pathname.endsWith("/sendMessage")) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }));
      }
      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    });
    const { db, bucket, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES
        (200, 'Lin', 'member', '2026-07-30T10:00:00.000Z'),
        (300, 'Ona', 'member', '2026-07-30T10:00:00.000Z');
      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (200, 5, 1, 0, '["castells"]');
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
        (10, 'member', 200, 'available', 'birthday/cards/member/200/ada.png', 'ada.png', 'image/png', 100),
        (11, 'member', 200, 'available', 'birthday/cards/member/200/ona.png', 'ona.png', 'image/png', 300);
    `);
    await bucket.put("birthday/cards/member/200/ada.png", "ada-image", {
      httpMetadata: { contentType: "image/png" },
    });
    await bucket.put("birthday/cards/member/200/ona.png", "ona-image", {
      httpMetadata: { contentType: "image/png" },
    });

    const previewResponse = await sendWebhookUpdate(env, {
      update_id: 534,
      callback_query: {
        id: "cb-own-card",
        from: { id: 100, is_bot: false, first_name: "Ada" },
        message: {
          message_id: 54,
          date: 1_778_000_034,
          chat: { id: 100, type: "private" },
        },
        data: "card:mp:200",
      },
    });
    const previewForm = vi.mocked(globalThis.fetch).mock.calls
      .find(([input]) => String(input).includes("/sendPhoto"))?.[1]?.body as FormData;
    const previewFile = previewForm.get("photo") as File;
    const preferences = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as {
        text?: string;
        entities?: Array<{ type?: string }>;
      })
      .find((body) => body.text?.startsWith("Nom: Lin"));

    expect(previewResponse.status).toBe(200);
    expect(await previewFile.text()).toBe("ada-image");
    expect(preferences).toMatchObject({
      text: [
        "Nom: Lin",
        "Aficions: castells",
        "Accepta felicitacions fetes amb IA: No",
        "Ús de fotos de la persona: No",
      ].join("\n"),
      entities: [{ type: "blockquote" }],
    });
    expect(db.sqlite.prepare("SELECT step, state_json FROM bot_flow_states WHERE user_id = 100 AND flow = 'cards'").get()).toEqual({
      step: "review",
      state_json: JSON.stringify({ userId: 200, cardId: 10, previewMessageId: 777 }),
    });

    const deletionPromise = sendWebhookUpdate(env, {
      update_id: 535,
      message_reaction: {
        chat: { id: 100, type: "private" },
        message_id: 777,
        date: 1_778_000_035,
        user: { id: 100, is_bot: false, first_name: "Ada" },
        old_reaction: [],
        new_reaction: [{ type: "emoji", emoji: "💩" }],
      },
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const deletionResponse = await deletionPromise;
    const remainingCards = db.sqlite.prepare("SELECT id, uploaded_by_user_id FROM birthday_cards ORDER BY id").all();
    const deletedMessages = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/deleteMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { message_id?: number });

    expect(deletionResponse.status).toBe(200);
    expect(remainingCards).toEqual([{ id: 11, uploaded_by_user_id: 300 }]);
    expect(bucket.deletedKeys).toContain("birthday/cards/member/200/ada.png");
    expect(bucket.deletedKeys).not.toContain("birthday/cards/member/200/ona.png");
    expect(deletedMessages).toContainEqual({ chat_id: 100, message_id: 777 });
    expect(db.sqlite.prepare("SELECT step, state_json FROM bot_flow_states WHERE user_id = 100 AND flow = 'cards'").get()).toEqual({
      step: "upload",
      state_json: JSON.stringify({ userId: 200 }),
    });
  });

  it("keeps the card and review flow when the stored image cannot be deleted", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/getChatMember")) {
        return new Response(JSON.stringify({ ok: true, result: { status: "member" } }));
      }
      if (url.pathname.endsWith("/sendMessage")) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }));
      }
      if (url.pathname.endsWith("/deleteMessage")) {
        return new Response(JSON.stringify({ ok: true, result: true }));
      }
      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    });
    const { db, bucket, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO users (user_id, first_name, last_membership_status, updated_at)
      VALUES
        (100, 'Ada', 'member', '2026-07-30T10:00:00.000Z'),
        (200, 'Lin', 'member', '2026-07-30T10:00:00.000Z');
      INSERT INTO birthday_preferences (user_id, month, day, wants_ai_card, prompt_ideas_json)
      VALUES (200, 5, 1, 0, '[]');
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
        200,
        'available',
        'birthday/cards/member/200/ada.png',
        'ada.png',
        'image/png',
        100
      );
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (
        100,
        'cards',
        'review',
        '{"userId":200,"cardId":10,"previewMessageId":777}',
        '9999-12-31T23:59:59.999Z'
      );
    `);
    vi.spyOn(bucket, "delete").mockRejectedValue(new Error("R2 unavailable"));

    const response = await sendWebhookUpdate(env, {
      update_id: 540,
      message_reaction: {
        chat: { id: 100, type: "private" },
        message_id: 777,
        date: 1_778_000_040,
        user: { id: 100, is_bot: false, first_name: "Ada" },
        old_reaction: [],
        new_reaction: [{ type: "emoji", emoji: "💔" }],
      },
    });
    const messages = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string });
    const deletedMessages = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/deleteMessage"));

    expect(response.status).toBe(200);
    expect(messages.at(-1)?.text).toBe("No s'ha pogut eliminar la imatge. Torna-ho a provar més tard.");
    expect(deletedMessages).toHaveLength(0);
    expect(db.sqlite.prepare("SELECT id, state, deleting_at, delete_token FROM birthday_cards WHERE id = 10").get()).toEqual({
      id: 10,
      state: "available",
      deleting_at: null,
      delete_token: null,
    });
    expect(db.sqlite.prepare("SELECT step, state_json FROM bot_flow_states WHERE user_id = 100 AND flow = 'cards'").get()).toEqual({
      step: "review",
      state_json: JSON.stringify({ userId: 200, cardId: 10, previewMessageId: 777 }),
    });
  });

  it("cancels the previous card flow before executing a different bot command", async () => {
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO bot_flow_states (user_id, flow, step, state_json, expires_at)
      VALUES (100, 'cards', 'upload', '{"userId":200}', '9999-12-31T23:59:59.999Z');
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 536,
      message: {
        message_id: 56,
        date: 1_778_000_036,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false, first_name: "Ada" },
        text: "/kornibot",
      },
    });
    const message = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .at(-1);

    expect(response.status).toBe(200);
    expect(message?.text).toBe("Cap topic actiu conegut.");
    expect(db.sqlite.prepare("SELECT flow, step FROM bot_flow_states WHERE user_id = 100 ORDER BY flow").all()).toEqual([]);
  });

  it("keeps birthday callbacks isolated from a newer long-lived card flow", async () => {
    const { db, env } = createEnv();
    seedSettings(db);
    db.sqlite.exec(`
      INSERT INTO bot_flow_states (
        user_id,
        flow,
        step,
        state_json,
        updated_at,
        expires_at
      )
      VALUES
        (
          100,
          'birthday',
          'day',
          '{"month":4,"promptMessageId":60}',
          '2026-07-30T10:00:00.000Z',
          '2099-01-01T00:00:00.000Z'
        ),
        (
          100,
          'cards',
          'upload',
          '{"userId":200}',
          '2026-07-30T11:00:00.000Z',
          '9999-12-31T23:59:59.999Z'
        );
    `);

    const response = await sendWebhookUpdate(env, {
      update_id: 537,
      callback_query: {
        id: "cb-birthday-with-card-flow",
        from: { id: 100, is_bot: false, first_name: "Ada" },
        message: {
          message_id: 60,
          date: 1_778_000_037,
          chat: { id: 100, type: "private" },
        },
        data: "bday:day:23",
      },
    });
    const prompt = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => String(input).includes("/sendMessage"))
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as { text?: string })
      .at(-1);

    expect(response.status).toBe(200);
    expect(prompt?.text).toBe("Any de naixement? Escriu-me'l amb el teclat o bé prem Omet si no el vols dir");
    expect(db.sqlite.prepare("SELECT step FROM bot_flow_states WHERE user_id = 100 AND flow = 'birthday'").get()).toEqual({
      step: "year",
    });
  });
});
