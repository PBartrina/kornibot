import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Env } from "../../src/shared/env";
import { sendReusableTelegramSticker } from "../../src/worker/services/telegram/media-cache";
import { closeD1Databases, FakeR2Bucket, SqliteD1Database } from "../helpers/worker-test-env";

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
  };

  return { db, bucket, env };
}

beforeEach(() => {
  let uploadCount = 0;
  vi.stubGlobal("fetch", vi.fn(async (input, init) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/sendSticker")) {
      throw new Error(`unexpected Telegram call: ${url.pathname}`);
    }

    const body = init?.body;
    if (body instanceof FormData) {
      uploadCount += 1;
      return new Response(JSON.stringify({
        ok: true,
        result: {
          message_id: 900 + uploadCount,
          date: 1_778_000_000,
          chat: { id: 100, type: "private" },
          sticker: {
            width: 512,
            height: 512,
            emoji: "🎂",
            is_animated: false,
            is_video: false,
            type: "regular",
            file_id: `telegram-file-${uploadCount}`,
            file_unique_id: "telegram-unique",
            file_size: 56_662,
          },
        },
      }), {
        headers: { "content-type": "application/json" },
      });
    }

    return new Response(JSON.stringify({
      ok: true,
      result: {
        message_id: 950,
        date: 1_778_000_001,
        chat: { id: 100, type: "private" },
        sticker: {
          width: 512,
          height: 512,
          emoji: "🎂",
          is_animated: false,
          is_video: false,
          type: "regular",
          file_id: "telegram-file-1",
          file_unique_id: "telegram-unique",
          file_size: 56_662,
        },
      },
    }), {
      headers: { "content-type": "application/json" },
    });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
  closeD1Databases(contexts);
});

describe("Telegram media cache", () => {
  it("uploads a new sticker once and reuses its file_id for the same content", async () => {
    const { db, bucket, env } = createEnv();
    await bucket.put("deploy-assets/stickers/birthday.webp", "sticker-v1", {
      httpMetadata: { contentType: "image/webp" },
    });

    await sendReusableTelegramSticker(env, 100, {
      r2Key: "deploy-assets/stickers/birthday.webp",
      fileName: "birthday.webp",
    });
    await sendReusableTelegramSticker(env, 100, {
      r2Key: "deploy-assets/stickers/birthday.webp",
      fileName: "birthday.webp",
    });

    const calls = vi.mocked(globalThis.fetch).mock.calls;
    const uploadForm = calls[0]?.[1]?.body as FormData;
    const cachedBody = JSON.parse(String(calls[1]?.[1]?.body)) as Record<string, unknown>;

    expect(calls).toHaveLength(2);
    expect(uploadForm.get("chat_id")).toBe("100");
    expect((uploadForm.get("sticker") as File).name).toBe("birthday.webp");
    expect(cachedBody).toEqual({
      chat_id: 100,
      sticker: "telegram-file-1",
    });
    expect(db.sqlite.prepare(`
      SELECT media_kind, content_sha256, file_name, file_id, file_unique_id
      FROM telegram_media_cache
    `).all()).toEqual([{
      media_kind: "sticker",
      content_sha256: "16024c487831746ea46c7de0f426fcef5ef6951206cf586e7e8982aecda9c63e",
      file_name: "birthday.webp",
      file_id: "telegram-file-1",
      file_unique_id: "telegram-unique",
    }]);
  });

  it("replaces a cached file_id that Telegram rejects", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (_input, init) => {
      if (!(init?.body instanceof FormData)) {
        return new Response(JSON.stringify({
          ok: false,
          error_code: 400,
          description: "Bad Request: wrong file identifier/HTTP URL specified",
        }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }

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
            file_id: "refreshed-file-id",
            file_unique_id: "telegram-unique",
            file_size: 56_662,
          },
        },
      }), {
        headers: { "content-type": "application/json" },
      });
    });
    const { db, bucket, env } = createEnv();
    await bucket.put("deploy-assets/stickers/birthday.webp", "sticker-v1", {
      httpMetadata: { contentType: "image/webp" },
    });
    db.sqlite.exec(`
      INSERT INTO telegram_media_cache (
        media_kind,
        content_sha256,
        file_name,
        file_id,
        file_unique_id
      )
      VALUES (
        'sticker',
        '16024c487831746ea46c7de0f426fcef5ef6951206cf586e7e8982aecda9c63e',
        'birthday.webp',
        'expired-file-id',
        'telegram-unique'
      );
    `);

    await sendReusableTelegramSticker(env, 100, {
      r2Key: "deploy-assets/stickers/birthday.webp",
      fileName: "birthday.webp",
    });

    expect(vi.mocked(globalThis.fetch).mock.calls).toHaveLength(2);
    expect(db.sqlite.prepare(`
      SELECT file_id
      FROM telegram_media_cache
      WHERE media_kind = 'sticker'
    `).get()).toEqual({ file_id: "refreshed-file-id" });
  });
});
