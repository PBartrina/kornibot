import type { Env } from "../../../shared/env";

type TelegramApiResponse<T> = {
  ok?: boolean;
  result?: T;
  description?: string;
};

export type TelegramAdministrator = {
  status?: string;
  user?: {
    id?: number;
    is_bot?: boolean;
    first_name?: string;
    username?: string;
  };
};

export type TelegramSentMessage = {
  message_id: number;
};

export type TelegramSentStickerMessage = TelegramSentMessage & {
  sticker: {
    file_id: string;
  };
};

export type TelegramSentPhotoMessage = TelegramSentMessage & {
  photo: Array<{
    file_id: string;
  }>;
};

export type TelegramPhotoAlbumItem =
  | {
      fileId: string;
    }
  | {
      photo: Blob;
      fileName: string;
    };

export type TelegramMessageEntity = {
  type: "blockquote" | "bold";
  offset: number;
  length: number;
};

export type TelegramBotCommand = {
  command: string;
  description: string;
};

export type TelegramBotCommandScope =
  | { type: "all_private_chats" }
  | { type: "chat"; chat_id: number | string }
  | { type: "chat_member"; chat_id: number | string; user_id: number };

export class TelegramApiError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "TelegramApiError";
  }
}

async function callTelegramMethod<T>(
  env: Env,
  method: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  const parsed = await response.json<TelegramApiResponse<T>>()
    .catch((): TelegramApiResponse<T> => ({}));

  if (!response.ok || parsed.ok === false || parsed.result === undefined) {
    throw new TelegramApiError(parsed.description ?? `Telegram ${method} failed with HTTP ${response.status}`);
  }

  return parsed.result;
}

export async function fetchTelegramChatAdministrators(
  env: Env,
  chatId: number,
): Promise<TelegramAdministrator[]> {
  return callTelegramMethod<TelegramAdministrator[]>(env, "getChatAdministrators", {
    chat_id: chatId,
  });
}

export async function sendTelegramMessage(
  env: Env,
  chatId: number,
  text: string,
  options: {
    messageThreadId?: number;
    replyMarkup?: unknown;
    entities?: TelegramMessageEntity[];
  } = {},
): Promise<TelegramSentMessage> {
  return callTelegramMethod<TelegramSentMessage>(env, "sendMessage", {
    chat_id: chatId,
    ...(options.messageThreadId ? { message_thread_id: options.messageThreadId } : {}),
    text,
    disable_web_page_preview: true,
    ...(options.entities ? { entities: options.entities } : {}),
    ...(options.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
  });
}

export async function answerTelegramCallbackQuery(
  env: Env,
  callbackQueryId: string,
  text?: string,
): Promise<void> {
  await callTelegramMethod(env, "answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text } : {}),
  });
}

export function deleteTelegramMessage(
  env: Env,
  chatId: number,
  messageId: number,
): Promise<boolean> {
  return callTelegramMethod<boolean>(env, "deleteMessage", {
    chat_id: chatId,
    message_id: messageId,
  });
}

export function sendTelegramChatAction(
  env: Env,
  chatId: number,
  action: "typing",
): Promise<boolean> {
  return callTelegramMethod<boolean>(env, "sendChatAction", {
    chat_id: chatId,
    action,
  });
}

export function setTelegramMessageReaction(
  env: Env,
  chatId: number,
  messageId: number,
  emoji: "👌" | "🤔" | "😍" | "🤩" | "🥳",
): Promise<boolean> {
  return callTelegramMethod<boolean>(env, "setMessageReaction", {
    chat_id: chatId,
    message_id: messageId,
    reaction: [{ type: "emoji", emoji }],
  });
}

export async function setTelegramBotCommands(
  env: Env,
  commands: TelegramBotCommand[],
  scope: TelegramBotCommandScope,
): Promise<boolean> {
  return callTelegramMethod<boolean>(env, "setMyCommands", {
    scope,
    commands,
  });
}

export async function sendTelegramPhoto(
  env: Env,
  chatId: number,
  photo: Blob,
  fileName: string,
  caption?: string,
): Promise<TelegramSentMessage> {
  const form = new FormData();
  form.set("chat_id", String(chatId));
  if (caption) {
    form.set("caption", caption);
  }
  form.set("photo", photo, fileName);

  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, {
    method: "POST",
    body: form,
  });
  const parsed = await response.json<TelegramApiResponse<TelegramSentMessage>>()
    .catch((): TelegramApiResponse<TelegramSentMessage> => ({}));

  if (!response.ok || parsed.ok === false || parsed.result === undefined) {
    throw new TelegramApiError(parsed.description ?? `Telegram sendPhoto failed with HTTP ${response.status}`);
  }

  return parsed.result;
}

export async function sendTelegramPhotoAlbum(
  env: Env,
  chatId: number,
  photos: TelegramPhotoAlbumItem[],
  caption?: string,
): Promise<TelegramSentPhotoMessage[]> {
  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set("media", JSON.stringify(photos.map((item, index) => ({
    type: "photo",
    media: "fileId" in item ? item.fileId : `attach://photo_${index}`,
    ...(index === 0 && caption ? { caption } : {}),
  }))));
  photos.forEach((item, index) => {
    if ("photo" in item) {
      form.set(`photo_${index}`, item.photo, item.fileName);
    }
  });

  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMediaGroup`, {
    method: "POST",
    body: form,
  });
  const parsed = await response.json<TelegramApiResponse<TelegramSentPhotoMessage[]>>()
    .catch((): TelegramApiResponse<TelegramSentPhotoMessage[]> => ({}));

  if (!response.ok || parsed.ok === false || parsed.result === undefined) {
    throw new TelegramApiError(parsed.description ?? `Telegram sendMediaGroup failed with HTTP ${response.status}`);
  }

  return parsed.result;
}

export function sendTelegramStickerByFileId(
  env: Env,
  chatId: number,
  fileId: string,
): Promise<TelegramSentStickerMessage> {
  return callTelegramMethod<TelegramSentStickerMessage>(env, "sendSticker", {
    chat_id: chatId,
    sticker: fileId,
  });
}

export async function uploadTelegramSticker(
  env: Env,
  chatId: number,
  sticker: Blob,
  fileName: string,
): Promise<TelegramSentStickerMessage> {
  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set("sticker", sticker, fileName);

  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendSticker`, {
    method: "POST",
    body: form,
  });
  const parsed = await response.json<TelegramApiResponse<TelegramSentStickerMessage>>()
    .catch((): TelegramApiResponse<TelegramSentStickerMessage> => ({}));

  if (!response.ok || parsed.ok === false || parsed.result === undefined) {
    throw new TelegramApiError(parsed.description ?? `Telegram sendSticker failed with HTTP ${response.status}`);
  }

  return parsed.result;
}
