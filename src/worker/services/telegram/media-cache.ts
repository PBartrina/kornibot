import type { Env } from "../../../shared/env";
import {
  sendTelegramPhotoAlbum,
  sendTelegramStickerByFileId,
  TelegramApiError,
  type TelegramSentPhotoMessage,
  type TelegramSentStickerMessage,
  uploadTelegramSticker,
} from "./api";

type TelegramMediaCacheRow = {
  file_id: string;
};

type ReusableTelegramAsset = {
  r2Key: string;
  fileName: string;
};

type ResolvedReusableTelegramAsset = {
  bytes: ArrayBuffer;
  contentSha256: string;
  contentType: string;
  fileName: string;
  cachedFileId: string | null;
};

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sendReusableTelegramSticker(
  env: Env,
  chatId: number,
  asset: ReusableTelegramAsset,
): Promise<TelegramSentStickerMessage> {
  const resolved = await resolveReusableTelegramAsset(env, "sticker", asset, "image/webp");

  if (resolved.cachedFileId) {
    try {
      return await sendTelegramStickerByFileId(env, chatId, resolved.cachedFileId);
    } catch (error) {
      if (!(error instanceof TelegramApiError)) {
        throw error;
      }
    }
  }

  const sticker = new Blob([resolved.bytes], {
    type: resolved.contentType,
  });
  const message = await uploadTelegramSticker(env, chatId, sticker, asset.fileName);
  await upsertTelegramMediaCache(env, "sticker", resolved, message.sticker.file_id);

  return message;
}

export async function sendReusableTelegramPhotoAlbum(
  env: Env,
  chatId: number,
  assets: readonly ReusableTelegramAsset[],
  caption?: string,
): Promise<TelegramSentPhotoMessage[]> {
  const resolved = await Promise.all(assets.map((asset) => (
    resolveReusableTelegramAsset(env, "photo", asset, "image/png")
  )));
  const hasCachedFileIds = resolved.some((asset) => asset.cachedFileId !== null);
  const send = (uploadAll: boolean) => sendTelegramPhotoAlbum(
    env,
    chatId,
    resolved.map((asset) => (
      !uploadAll && asset.cachedFileId
        ? { fileId: asset.cachedFileId }
        : {
            photo: new Blob([asset.bytes], { type: asset.contentType }),
            fileName: asset.fileName,
          }
    )),
    caption,
  );

  let messages: TelegramSentPhotoMessage[];
  try {
    messages = await send(false);
  } catch (error) {
    if (!(error instanceof TelegramApiError) || !hasCachedFileIds) {
      throw error;
    }
    messages = await send(true);
  }

  for (const [index, asset] of resolved.entries()) {
    const photo = messages[index]?.photo.at(-1);
    if (!photo) {
      throw new Error(`Telegram photo album response missing item ${index}`);
    }
    await upsertTelegramMediaCache(env, "photo", asset, photo.file_id);
  }

  return messages;
}

async function resolveReusableTelegramAsset(
  env: Env,
  mediaKind: "photo" | "sticker",
  asset: ReusableTelegramAsset,
  defaultContentType: string,
): Promise<ResolvedReusableTelegramAsset> {
  const object = await env.MEDIA_BUCKET.get(asset.r2Key);
  if (!object) {
    throw new Error(`Missing reusable Telegram ${mediaKind}: ${asset.r2Key}`);
  }
  const bytes = await new Response(object.body).arrayBuffer();
  const contentSha256 = await sha256Hex(bytes);
  const cached = await env.DB.prepare(`
      SELECT file_id
      FROM telegram_media_cache
      WHERE media_kind = ?
        AND content_sha256 = ?
    `)
    .bind(mediaKind, contentSha256)
    .first<TelegramMediaCacheRow>();

  return {
    bytes,
    contentSha256,
    contentType: object.httpMetadata?.contentType ?? defaultContentType,
    fileName: asset.fileName,
    cachedFileId: cached?.file_id ?? null,
  };
}

async function upsertTelegramMediaCache(
  env: Env,
  mediaKind: "photo" | "sticker",
  asset: ResolvedReusableTelegramAsset,
  fileId: string,
): Promise<void> {
  await env.DB.prepare(`
      INSERT INTO telegram_media_cache (
        media_kind,
        content_sha256,
        file_name,
        file_id,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(media_kind, content_sha256) DO UPDATE SET
        file_name = excluded.file_name,
        file_id = excluded.file_id,
        updated_at = excluded.updated_at
    `)
    .bind(
      mediaKind,
      asset.contentSha256,
      asset.fileName,
      fileId,
      new Date().toISOString(),
    )
    .run();
}
