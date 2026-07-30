import type { Env } from "../../../shared/env";
import {
  sendTelegramStickerByFileId,
  TelegramApiError,
  type TelegramSentStickerMessage,
  uploadTelegramSticker,
} from "./api";

type TelegramMediaCacheRow = {
  file_id: string;
};

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sendReusableTelegramSticker(
  env: Env,
  chatId: number,
  asset: {
    r2Key: string;
    fileName: string;
  },
): Promise<TelegramSentStickerMessage> {
  const object = await env.MEDIA_BUCKET.get(asset.r2Key);
  if (!object) {
    throw new Error(`Missing reusable Telegram sticker: ${asset.r2Key}`);
  }

  const bytes = await new Response(object.body).arrayBuffer();
  const contentSha256 = await sha256Hex(bytes);
  const cached = await env.DB.prepare(`
      SELECT file_id
      FROM telegram_media_cache
      WHERE media_kind = 'sticker'
        AND content_sha256 = ?
    `)
    .bind(contentSha256)
    .first<TelegramMediaCacheRow>();

  if (cached) {
    try {
      return await sendTelegramStickerByFileId(env, chatId, cached.file_id);
    } catch (error) {
      if (!(error instanceof TelegramApiError)) {
        throw error;
      }
    }
  }

  const sticker = new Blob([bytes], {
    type: object.httpMetadata?.contentType ?? "image/webp",
  });
  const message = await uploadTelegramSticker(env, chatId, sticker, asset.fileName);

  await env.DB.prepare(`
      INSERT INTO telegram_media_cache (
        media_kind,
        content_sha256,
        file_name,
        file_id,
        file_unique_id,
        updated_at
      )
      VALUES ('sticker', ?, ?, ?, ?, ?)
      ON CONFLICT(media_kind, content_sha256) DO UPDATE SET
        file_name = excluded.file_name,
        file_id = excluded.file_id,
        file_unique_id = excluded.file_unique_id,
        updated_at = excluded.updated_at
    `)
    .bind(
      contentSha256,
      asset.fileName,
      message.sticker.file_id,
      message.sticker.file_unique_id,
      new Date().toISOString(),
    )
    .run();

  return message;
}
