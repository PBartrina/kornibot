import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Env } from "../../src/shared/env";
import {
  sendReusableTelegramPhotoAlbum,
  sendReusableTelegramSticker,
} from "../../src/worker/services/telegram/media-cache";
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
      SELECT media_kind, content_sha256, file_name, file_id
      FROM telegram_media_cache
    `).all()).toEqual([{
      media_kind: "sticker",
      content_sha256: "16024c487831746ea46c7de0f426fcef5ef6951206cf586e7e8982aecda9c63e",
      file_name: "birthday.webp",
      file_id: "telegram-file-1",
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
        file_id
      )
      VALUES (
        'sticker',
        '16024c487831746ea46c7de0f426fcef5ef6951206cf586e7e8982aecda9c63e',
        'birthday.webp',
        'expired-file-id'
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

  it("reuploads a photo album when Telegram rejects cached file_ids", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (_input, init) => {
      const form = init?.body as FormData;
      if (!form.has("photo_0")) {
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
        result: [
          {
            message_id: 901,
            photo: [{ file_id: "fresh-photo-0", file_unique_id: "fresh-unique-0" }],
          },
          {
            message_id: 902,
            photo: [{ file_id: "fresh-photo-1", file_unique_id: "fresh-unique-1" }],
          },
        ],
      }), {
        headers: { "content-type": "application/json" },
      });
    });
    const { db, bucket, env } = createEnv();
    await bucket.put("deploy-assets/sheet-a.png", "sheet-a", {
      httpMetadata: { contentType: "image/png" },
    });
    await bucket.put("deploy-assets/sheet-b.png", "sheet-b", {
      httpMetadata: { contentType: "image/png" },
    });
    db.sqlite.exec(`
      INSERT INTO telegram_media_cache (
        media_kind,
        content_sha256,
        file_name,
        file_id
      )
      VALUES
        (
          'photo',
          '215c98254fba8a4084f0333258391374835643295ffe1df382b26bf3a999600e',
          'sheet-a.png',
          'expired-photo-0'
        ),
        (
          'photo',
          '55ab4af45111bd4e1a6dfd1915bf368c42390b691466a50b2ac9469c8f2ef002',
          'sheet-b.png',
          'expired-photo-1'
        );
    `);

    await sendReusableTelegramPhotoAlbum(env, 100, [
      { r2Key: "deploy-assets/sheet-a.png", fileName: "sheet-a.png" },
      { r2Key: "deploy-assets/sheet-b.png", fileName: "sheet-b.png" },
    ], "Character sheets");

    const calls = vi.mocked(globalThis.fetch).mock.calls;
    const cachedForm = calls[0]?.[1]?.body as FormData;
    const uploadForm = calls[1]?.[1]?.body as FormData;
    expect(JSON.parse(String(cachedForm.get("media")))).toEqual([
      { type: "photo", media: "expired-photo-0", caption: "Character sheets" },
      { type: "photo", media: "expired-photo-1" },
    ]);
    expect((uploadForm.get("photo_0") as File).name).toBe("sheet-a.png");
    expect((uploadForm.get("photo_1") as File).name).toBe("sheet-b.png");
    expect(db.sqlite.prepare(`
      SELECT file_id
      FROM telegram_media_cache
      WHERE media_kind = 'photo'
      ORDER BY file_name
    `).all()).toEqual([
      { file_id: "fresh-photo-0" },
      { file_id: "fresh-photo-1" },
    ]);
  });

  it("uploads changed photo bytes instead of reusing the old hash", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (_input, init) => {
      const form = init?.body as FormData;
      const media = JSON.parse(String(form.get("media"))) as unknown[];
      return new Response(JSON.stringify({
        ok: true,
        result: media.map((_, index) => ({
          message_id: 910 + index,
          photo: [{
            file_id: `result-photo-${index}`,
            file_unique_id: `result-unique-${index}`,
          }],
        })),
      }), {
        headers: { "content-type": "application/json" },
      });
    });
    const { db, bucket, env } = createEnv();
    await bucket.put("deploy-assets/sheet-a.png", "sheet-a-v2", {
      httpMetadata: { contentType: "image/png" },
    });
    await bucket.put("deploy-assets/sheet-b.png", "sheet-b", {
      httpMetadata: { contentType: "image/png" },
    });
    db.sqlite.exec(`
      INSERT INTO telegram_media_cache (
        media_kind,
        content_sha256,
        file_name,
        file_id
      )
      VALUES
        (
          'photo',
          '215c98254fba8a4084f0333258391374835643295ffe1df382b26bf3a999600e',
          'sheet-a.png',
          'old-photo-a'
        ),
        (
          'photo',
          '55ab4af45111bd4e1a6dfd1915bf368c42390b691466a50b2ac9469c8f2ef002',
          'sheet-b.png',
          'cached-photo-b'
        );
    `);

    await sendReusableTelegramPhotoAlbum(env, 100, [
      { r2Key: "deploy-assets/sheet-a.png", fileName: "sheet-a.png" },
      { r2Key: "deploy-assets/sheet-b.png", fileName: "sheet-b.png" },
    ]);

    const form = vi.mocked(globalThis.fetch).mock.calls[0]?.[1]?.body as FormData;
    expect(JSON.parse(String(form.get("media")))).toEqual([
      { type: "photo", media: "attach://photo_0" },
      { type: "photo", media: "cached-photo-b" },
    ]);
    expect((form.get("photo_0") as File).name).toBe("sheet-a.png");
    expect(form.has("photo_1")).toBe(false);
    expect(db.sqlite.prepare(`
      SELECT content_sha256, file_id
      FROM telegram_media_cache
      WHERE media_kind = 'photo'
        AND file_name = 'sheet-a.png'
      ORDER BY content_sha256
    `).all()).toEqual([
      {
        content_sha256: "215c98254fba8a4084f0333258391374835643295ffe1df382b26bf3a999600e",
        file_id: "old-photo-a",
      },
      {
        content_sha256: "b2c09fb0c31b431e7779cba46c010ace9dd601a47fedac872e4aecd1048e90bb",
        file_id: "result-photo-0",
      },
    ]);
  });
});
