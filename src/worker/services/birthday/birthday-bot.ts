import type { Env } from "../../../shared/env";
import { formatPrivateBotCommandMenu } from "../bot/command-registry";
import { emptyPrivateBotCommandAccess, resolveLivePrivateBotCommandAccess, syncPrivateBotCommandsForAccess } from "../bot/command-sync";
import { readGroupSettings } from "../settings/group-settings";
import {
  answerTelegramCallbackQuery,
  deleteTelegramMessage,
  sendTelegramChatAction,
  sendTelegramMessage,
  sendTelegramPhoto,
  setTelegramMessageReaction,
  type TelegramSentMessage,
} from "../telegram/api";
import { sendReusableTelegramPhotoAlbum, sendReusableTelegramSticker } from "../telegram/media-cache";
import { fetchTelegramChatMember, isActiveTelegramChatMember } from "../telegram/fetch-chat-member";
import { fetchTelegramFile } from "../telegram/fetch-file";
import type {
  NormalizedCallbackQueryUpdate,
  NormalizedMediaAttachment,
  NormalizedMessageUpdate,
  NormalizedReactionUpdate,
  NormalizedTelegramUpdate,
} from "../telegram/normalize-update";
import {
  createBirthdayCard,
  deleteOwnAvailableBirthdayCard,
  deleteBirthdayPreference,
  listBirthdayCardMemberTargets,
  normalizeBirthdayYear,
  queryBirthdayPreference,
  upsertBirthdayPreference,
  type BirthdayCardMemberTarget,
  type BirthdayPreference,
} from "./birthday-service";

type BirthdayBotDisposition = "handled" | "continue";

type BotFlowRow = {
  flow: "birthday" | "cards";
  step: string;
  state_json: string;
};

type BirthdayFlowState = {
  month?: number;
  day?: number;
  year?: number | null;
  allowsPortraitUse?: boolean | null;
  portraitOnly?: boolean;
  promptIdeas?: string[];
  promptMessageId?: number;
};

type CardFlowState = {
  userId?: number | null;
  cardId?: number;
  previewMessageId?: number;
};

type ParsedBirthdayYear =
  | { ok: true; year: number | null }
  | { ok: false; message: string };

type BirthdayPrivateCommandName = "aniversari" | "felicitacions";

const CARD_PICKER_PAGE_SIZE = 5;
const KORNIBOT_CHARACTER_SHEETS = [
  {
    r2Key: "deploy-assets/kornibot-character-sheet.png",
    fileName: "kornibot-character-sheet.png",
  },
  {
    r2Key: "deploy-assets/kornibot-character-sheet-photorealistic.png",
    fileName: "kornibot-character-sheet-photorealistic.png",
  },
] as const;
const KORNIBOT_CHARACTER_SHEETS_CAPTION = "Pots utilitzar aquestes imatges per incloure Kornibot a la IA";
const BIRTHDAY_COMPLETE_STICKER_KEY = "deploy-assets/stickers/kornibot-birthday-flow-complete.webp";
const BIRTHDAY_COMPLETE_STICKER_NAME = "kornibot-birthday-flow-complete.webp";
const CARD_FLOW_EXPIRES_AT = "9999-12-31T23:59:59.999Z";
const POSITIVE_CARD_REACTIONS = ["😍", "🤩", "🥳"] as const;
const NEGATIVE_CARD_REACTION_KEYS = new Set([
  "emoji:👎",
  "emoji:💩",
  "emoji:💔",
  "emoji:🤮",
  "emoji:😢",
  "emoji:😭",
]);

export async function cancelBirthdayCardFlowOnPrivateCommand(
  env: Env,
  update: NormalizedTelegramUpdate,
): Promise<void> {
  if (
    update.eventKind === "message"
    && update.chatType === "private"
    && update.fromUser
    && isAnyBotCommandText(update.text?.trim() ?? "")
  ) {
    await deleteBotFlow(env, update.fromUser.userId, "cards");
  }
}

export async function handleBirthdayBotUpdate(
  env: Env,
  update: NormalizedTelegramUpdate,
): Promise<BirthdayBotDisposition> {
  if (update.eventKind === "callback_query") {
    return handleBirthdayCallback(env, update);
  }

  if (update.eventKind === "message_reaction") {
    return handleCardReaction(env, update);
  }

  if (update.eventKind !== "message") {
    return "continue";
  }

  const text = update.text?.trim() ?? "";
  const command = botCommandFromText(text);
  if (command === "menu") {
    if (update.chatType === "private") {
      await handleMenuCommand(env, update);
      return "handled";
    }

    return "continue";
  }

  if (command) {
    if (update.chatType === "private") {
      await handlePrivateCommand(
        env,
        update,
        command === "felicitacions" ? "cards" : "birthday",
      );
      return "handled";
    }

    await sendTelegramMessage(env, update.chatId, deepLinkMessage(command), {
      replyMarkup: {
        inline_keyboard: [[{
          text: "Obre DM",
          url: botDeepLink(env, command),
        }]],
      },
    }).catch(() => undefined);
    return "continue";
  }

  if (update.chatType !== "private" || !update.fromUser) {
    return "continue";
  }

  const flow = await readBotFlow(env, update.fromUser.userId);
  if (!flow) {
    return "continue";
  }

  if (flow.flow === "birthday") {
    await handleBirthdayText(env, update, flow);
    return "handled";
  }

  await handleCardsTextOrUpload(env, update, flow);
  return "handled";
}

async function handleMenuCommand(env: Env, update: NormalizedMessageUpdate): Promise<void> {
  if (!update.fromUser) {
    await sendTelegramMessage(env, update.chatId, formatPrivateBotCommandMenu(emptyPrivateBotCommandAccess()));
    return;
  }

  const access = await resolveLivePrivateBotCommandAccess(env, update.fromUser.userId);
  await syncPrivateBotCommandsForAccess(env, update.fromUser.userId, access);
  await sendTelegramMessage(env, update.chatId, formatPrivateBotCommandMenu(access));
}

async function handlePrivateCommand(
  env: Env,
  update: NormalizedMessageUpdate,
  flow: "birthday" | "cards",
): Promise<void> {
  if (!update.fromUser) {
    return;
  }

  if (flow === "cards") {
    const access = await resolveBirthdayCardAccess(env, update.fromUser.userId);
    if (access === "unknown") {
      await sendTelegramMessage(env, update.chatId, "No he pogut verificar si encara ets membre. Torna-ho a provar més tard.");
      return;
    }
    if (access === "inactive") {
      await sendTelegramMessage(env, update.chatId, "Aquest flux es reserva a membres actius.");
      return;
    }

    await persistBotFlow(env, update.fromUser.userId, "cards", "member", {});
    await sendMemberPicker(env, update.chatId, update.fromUser.userId, 0);
    return;
  }

  const groups = await readGroupSettings(env);
  const member = await fetchTelegramChatMember(env, groups.auditChatId, update.fromUser.userId);
  if (!isActiveTelegramChatMember(member)) {
    await sendTelegramMessage(env, update.chatId, "Aquest flux es reserva a membres actius.");
    return;
  }

  const existing = await queryBirthdayPreference(env.DB, update.fromUser.userId);
  if (existing) {
    const summary = `Guardat: ${formatPreference(existing)}.`;
    const portraitUse = existing.wantsAiCard
      ? `\n\nÚs de la imatge pròpia: ${formatPortraitUse(existing.allowsPortraitUse)}`
      : "";
    const interests = existing.promptIdeas.join(", ");
    const text = interests
      ? `${summary}${portraitUse}\n\nAficions:\n${interests}`
      : `${summary}${portraitUse}`;
    const keyboard = existing.wantsAiCard && existing.allowsPortraitUse === null
      ? [
          [{ text: "Configura la imatge pròpia", callback_data: "bday:portrait:setup" }],
          [{ text: "Canvia", callback_data: "bday:restart" }, { text: "Esborra", callback_data: "bday:delete" }],
        ]
      : [
          [{ text: "Canvia", callback_data: "bday:restart" }, { text: "Esborra", callback_data: "bday:delete" }],
        ];
    await sendTelegramMessage(env, update.chatId, text, {
      ...(interests ? {
        entities: [{
          type: "blockquote",
          offset: text.length - interests.length,
          length: interests.length,
        }],
      } : {}),
      replyMarkup: {
        inline_keyboard: keyboard,
      },
    });
    return;
  }

  await startBirthdayCollection(env, update.chatId, update.fromUser.userId);
}

async function startBirthdayCollection(env: Env, chatId: number, userId: number): Promise<void> {
  await sendBirthdayPrompt(env, userId, "month", {}, () =>
    sendTelegramMessage(env, chatId, "Aniversari: mes.", {
      replyMarkup: {
        inline_keyboard: monthKeyboard(),
      },
    }));
}

async function handleBirthdayCallback(env: Env, update: NormalizedCallbackQueryUpdate): Promise<BirthdayBotDisposition> {
  if (!update.data?.startsWith("bday:") && !update.data?.startsWith("card:")) {
    return "continue";
  }

  await answerTelegramCallbackQuery(env, update.callbackQueryId);

  if (update.data.startsWith("card:")) {
    await handleCardCallback(env, update);
    return "handled";
  }

  const [, action, rawValue] = update.data.split(":");
  const flow = await readBotFlow(env, update.actorUser.userId, "birthday");
  const state = parseState<BirthdayFlowState>(flow?.state_json ?? "{}");

  if (action === "restart") {
    await deleteBirthdayPreference(env.DB, update.actorUser.userId);
    await deleteBirthdayCallbackMessage(env, update.chatId, update.messageId);
    await startBirthdayCollection(env, update.chatId, update.actorUser.userId);
    return "handled";
  }

  if (action === "delete") {
    await deleteBirthdayPreference(env.DB, update.actorUser.userId);
    await deleteBotFlow(env, update.actorUser.userId, "birthday");
    await deleteBirthdayCallbackMessage(env, update.chatId, update.messageId);
    await sendTelegramMessage(env, update.chatId, "Aniversari esborrat.");
    return "handled";
  }

  if (action === "month") {
    const month = Number(rawValue);
    if (!Number.isSafeInteger(month) || month < 1 || month > 12) {
      return "handled";
    }
    await deleteBirthdayCallbackMessage(env, update.chatId, update.messageId);
    await sendBirthdayPrompt(env, update.actorUser.userId, "day", { month }, () =>
      sendTelegramMessage(env, update.chatId, "Dia.", {
        replyMarkup: {
          inline_keyboard: dayKeyboard(month),
        },
      }));
    return "handled";
  }

  if (action === "day" && state.month) {
    const day = Number(rawValue);
    if (!Number.isSafeInteger(day) || day < 1 || day > maxDayForMonth(state.month)) {
      return "handled";
    }
    await deleteBirthdayCallbackMessage(env, update.chatId, update.messageId);
    await sendBirthdayPrompt(env, update.actorUser.userId, "year", {
      month: state.month,
      day,
    }, () =>
      sendTelegramMessage(env, update.chatId, "Any de naixement? Escriu-me'l amb el teclat o bé prem Omet si no el vols dir", {
        replyMarkup: {
          inline_keyboard: [[{ text: "Omet", callback_data: "bday:year:none" }]],
        },
      }));
    return "handled";
  }

  if (action === "year" && rawValue === "none" && state.month && state.day) {
    await deleteBirthdayCallbackMessage(env, update.chatId, update.messageId);
    await sendBirthdayPrompt(env, update.actorUser.userId, "ai", {
      month: state.month,
      day: state.day,
      year: null,
    }, () => sendAiQuestion(env, update.chatId));
    return "handled";
  }

  if (action === "ai" && state.month && state.day) {
    const wantsAiCard = rawValue === "1";
    if (!wantsAiCard) {
      if (await persistBirthdayFromFlow(env, update.chatId, update.actorUser.userId, state, false, null, [])) {
        await deleteBirthdayCallbackMessage(env, update.chatId, update.messageId);
        await sendBirthdaySaved(env, update.chatId);
      }
      return "handled";
    }

    await deleteBirthdayCallbackMessage(env, update.chatId, update.messageId);
    await sendBirthdayPrompt(env, update.actorUser.userId, "portrait", state, () =>
      sendPortraitQuestion(env, update.chatId));
    return "handled";
  }

  if (action === "portrait" && rawValue === "setup") {
    const existing = await queryBirthdayPreference(env.DB, update.actorUser.userId);
    if (!existing?.wantsAiCard || existing.allowsPortraitUse !== null) {
      return "handled";
    }

    await deleteBirthdayCallbackMessage(env, update.chatId, update.messageId);
    await sendBirthdayPrompt(env, update.actorUser.userId, "portrait", {
      month: existing.month,
      day: existing.day,
      year: existing.year,
      portraitOnly: true,
      promptIdeas: existing.promptIdeas,
    }, () => sendPortraitQuestion(env, update.chatId));
    return "handled";
  }

  if (action === "portrait" && state.month && state.day && (rawValue === "0" || rawValue === "1")) {
    const allowsPortraitUse = rawValue === "1";
    if (state.portraitOnly) {
      if (await persistBirthdayFromFlow(
        env,
        update.chatId,
        update.actorUser.userId,
        state,
        true,
        allowsPortraitUse,
        state.promptIdeas ?? [],
      )) {
        await deleteBirthdayCallbackMessage(env, update.chatId, update.messageId);
        await sendBirthdaySaved(env, update.chatId);
      }
      return "handled";
    }

    await deleteBirthdayCallbackMessage(env, update.chatId, update.messageId);
    await sendBirthdayPrompt(env, update.actorUser.userId, "ideas", {
      ...state,
      allowsPortraitUse,
    }, () =>
      sendTelegramMessage(
        env,
        update.chatId,
        "Escriu-me les teves aficions perquè pugui fer-te una felicitació personalitzada!\n\nSeries, llibres, pel·lis, hobbies, records d'infància... Posa-me'ls separats per comes.",
      ));
    return "handled";
  }

  return "handled";
}

async function handleBirthdayText(
  env: Env,
  update: NormalizedMessageUpdate,
  flow: BotFlowRow,
): Promise<void> {
  if (!update.fromUser) {
    return;
  }

  const state = parseState<BirthdayFlowState>(flow.state_json);
  const text = update.text?.trim() ?? update.caption?.trim() ?? "";

  if (flow.step === "year" && state.month && state.day) {
    const year = parseYear(text);
    if (!year.ok) {
      await bestEffort(() => setTelegramMessageReaction(env, update.chatId, update.messageId, "🤔"));
      await sendTelegramMessage(env, update.chatId, year.message);
      return;
    }

    await persistBotFlow(env, update.fromUser.userId, "birthday", "ai", {
      month: state.month,
      day: state.day,
      year: year.year,
    });
    await acknowledgeBirthdayText(env, update.chatId, update.messageId, state.promptMessageId);
    await sendBirthdayPrompt(env, update.fromUser.userId, "ai", {
      month: state.month,
      day: state.day,
      year: year.year,
    }, () => sendAiQuestion(env, update.chatId));
    return;
  }

  if (flow.step === "ideas" && state.month && state.day) {
    const saved = await persistBirthdayFromFlow(
      env,
      update.chatId,
      update.fromUser.userId,
      state,
      true,
      state.allowsPortraitUse ?? null,
      splitIdeas(text),
    );
    if (!saved) {
      return;
    }
    await acknowledgeBirthdayText(env, update.chatId, update.messageId, state.promptMessageId);
    await sendBirthdaySaved(env, update.chatId);
    return;
  }

  await sendTelegramMessage(env, update.chatId, "Toca /aniversari per recomencar.");
}

async function persistBirthdayFromFlow(
  env: Env,
  chatId: number,
  userId: number,
  state: BirthdayFlowState,
  wantsAiCard: boolean,
  allowsPortraitUse: boolean | null,
  promptIdeas: string[],
): Promise<boolean> {
  if (!state.month || !state.day) {
    await sendTelegramMessage(env, chatId, "Falten dades. Toca /aniversari.");
    return false;
  }

  await upsertBirthdayPreference(env.DB, userId, {
    month: state.month,
    day: state.day,
    year: state.year ?? null,
    wantsAiCard,
    allowsPortraitUse,
    promptIdeas,
  });
  await deleteBotFlow(env, userId, "birthday");
  return true;
}

async function handleCardCallback(env: Env, update: NormalizedCallbackQueryUpdate): Promise<void> {
  const access = await resolveBirthdayCardAccess(env, update.actorUser.userId);
  if (access === "unknown") {
    await sendTelegramMessage(env, update.chatId, "No he pogut verificar si encara ets membre. Torna-ho a provar més tard.");
    return;
  }
  if (access === "inactive") {
    await deleteBotFlow(env, update.actorUser.userId, "cards");
    await sendTelegramMessage(env, update.chatId, "Aquest flux es reserva a membres actius.");
    return;
  }

  const [, action, rawValue] = update.data?.split(":") ?? [];
  if (action === "member") {
    await deleteBirthdayCallbackMessage(env, update.chatId, update.messageId);
    await persistBotFlow(env, update.actorUser.userId, "cards", "member", {});
    await sendMemberPicker(env, update.chatId, update.actorUser.userId, 0);
    return;
  }

  if (action === "m") {
    await deleteBirthdayCallbackMessage(env, update.chatId, update.messageId);
    await persistBotFlow(env, update.actorUser.userId, "cards", "member", {});
    await sendMemberPicker(env, update.chatId, update.actorUser.userId, parsePickerCursor(rawValue));
    return;
  }

  if (action === "mp") {
    const userId = parsePickerId(rawValue);
    if (userId) {
      await deleteBirthdayCallbackMessage(env, update.chatId, update.messageId);
      await startMemberCardUpload(env, update.chatId, update.actorUser.userId, userId);
    }
  }
}

async function sendMemberPicker(env: Env, chatId: number, uploaderUserId: number, cursor: number): Promise<void> {
  const targets = await listBirthdayCardMemberTargets(env.DB, uploaderUserId);
  const page = pagedItems(targets, cursor);
  if (page.items.length === 0) {
    await sendTelegramMessage(env, chatId, "Cap membre actiu amb aniversari configurat.");
    return;
  }

  await sendTelegramMessage(env, chatId, "Tria membre.", {
    replyMarkup: {
      inline_keyboard: [
        ...page.items.map((target) => [{
          text: formatMemberPickerLabel(target),
          callback_data: `card:mp:${target.userId}`,
        }]),
        ...pickerNavigationRows(page),
      ],
    },
  });
}

async function handleCardsTextOrUpload(
  env: Env,
  update: NormalizedMessageUpdate,
  flow: BotFlowRow,
): Promise<void> {
  if (!update.fromUser) {
    return;
  }

  if (
    !update.media
    || (update.media.kind !== "photo" && update.media.kind !== "document")
  ) {
    await deleteBotFlow(env, update.fromUser.userId, "cards");
    await sendTelegramMessage(env, update.chatId, "Càrrega de felicitació cancel·lada.");
    return;
  }

  const access = await resolveBirthdayCardAccess(env, update.fromUser.userId);
  if (access === "unknown") {
    await sendTelegramMessage(env, update.chatId, "No he pogut verificar si encara ets membre. Torna-ho a provar més tard.");
    return;
  }
  if (access === "inactive") {
    await deleteBotFlow(env, update.fromUser.userId, "cards");
    await sendTelegramMessage(env, update.chatId, "Aquest flux es reserva a membres actius.");
    return;
  }

  const state = parseState<CardFlowState>(flow.state_json);
  if (update.media) {
    if (flow.step === "review") {
      await sendTelegramMessage(env, update.chatId, "Reacciona negativament a la imatge actual abans de substituir-la.");
      return;
    }
    if (flow.step !== "upload") {
      await sendTelegramMessage(env, update.chatId, "Primer tria un membre.");
      return;
    }
    await handleCardUploadMedia(env, update, state);
    return;
  }
}

async function handleCardUploadMedia(
  env: Env,
  update: NormalizedMessageUpdate,
  state: CardFlowState,
): Promise<void> {
  if (!update.fromUser || !update.media) {
    return;
  }

  const recipientUserId = state.userId ?? null;
  if (!recipientUserId) {
    await deleteBotFlow(env, update.fromUser.userId, "cards");
    await sendTelegramMessage(env, update.chatId, "Toca /felicitacions per recomençar.");
    return;
  }

  if (update.media.mimeType && !isImageContentType(update.media.mimeType) && !isGenericBinaryContentType(update.media.mimeType)) {
    await sendTelegramMessage(env, update.chatId, "El format no és una imatge vàlida. Torna-ho a provar.");
    return;
  }

  const resolved = await fetchTelegramFile(env, update.media);
  if (resolved.status === "skip") {
    await sendTelegramMessage(env, update.chatId, "Imatge massa gran o no descarregable.");
    return;
  }

  const response = await fetch(resolved.file.downloadUrl);
  if (!response.ok) {
    await sendTelegramMessage(env, update.chatId, "No s'ha pogut baixar la imatge.");
    return;
  }

  const contentType = inferImageContentType(update.media, response.headers.get("content-type"));
  if (!contentType) {
    await sendTelegramMessage(env, update.chatId, "El format no és una imatge vàlida. Torna-ho a provar.");
    return;
  }

  const target = await findMemberTarget(env, update.fromUser.userId, recipientUserId);
  if (!target) {
    await deleteBotFlow(env, update.fromUser.userId, "cards");
    await sendTelegramMessage(env, update.chatId, "Aquest membre ja no està disponible.");
    return;
  }
  if (target.ownAvailableCard) {
    await showOwnMemberCard(env, update.chatId, update.fromUser.userId, target);
    return;
  }

  const fileName = update.media.fileName ?? `${update.media.kind}-${update.media.fileUniqueId}.${imageExtension(contentType)}`;
  const file = new File([await response.arrayBuffer()], fileName, { type: contentType });
  try {
    await createBirthdayCard(env, {
      scopeType: "member",
      windowId: null,
      userId: recipientUserId,
      uploadedByUserId: update.fromUser.userId,
      file,
    });
  } catch {
    const refreshedTarget = await findMemberTarget(env, update.fromUser.userId, recipientUserId);
    if (refreshedTarget?.ownAvailableCard) {
      await showOwnMemberCard(env, update.chatId, update.fromUser.userId, refreshedTarget);
      return;
    }
    await sendTelegramMessage(
      env,
      update.chatId,
      "No s'ha pogut acceptar la imatge. Comprova que sigui una imatge de 10 MB o menys i torna-ho a provar.",
    );
    return;
  }

  await deleteBotFlow(env, update.fromUser.userId, "cards");
  await bestEffort(() => setTelegramMessageReaction(
    env,
    update.chatId,
    update.messageId,
    randomCardReaction(),
  ));
  await wait(2_000);
  await sendTelegramMessage(env, update.chatId, `Imatge assignada a la felicitació de ${memberTargetName(target)}.`);
}

async function startMemberCardUpload(
  env: Env,
  chatId: number,
  uploaderUserId: number,
  recipientUserId: number,
): Promise<void> {
  const target = await findMemberTarget(env, uploaderUserId, recipientUserId);
  if (!target) {
    await persistBotFlow(env, uploaderUserId, "cards", "member", {});
    await sendTelegramMessage(env, chatId, "Aquest membre ja no està disponible.");
    await sendMemberPicker(env, chatId, uploaderUserId, 0);
    return;
  }
  if (target.ownAvailableCard) {
    await sendMemberPreferences(env, chatId, target);
    await showOwnMemberCard(env, chatId, uploaderUserId, target);
    return;
  }

  await persistBotFlow(env, uploaderUserId, "cards", "upload", { userId: recipientUserId });
  if (target.wantsAiCard) {
    await sendReusableTelegramPhotoAlbum(
      env,
      chatId,
      KORNIBOT_CHARACTER_SHEETS,
      KORNIBOT_CHARACTER_SHEETS_CAPTION,
    );
  }
  await sendMemberPreferences(env, chatId, target);
  await sendTelegramMessage(env, chatId, "Envia la imatge. Cal que sigui creada manualment.", {
    entities: [{
      type: "bold",
      offset: 38,
      length: 10,
    }],
  });
}

async function sendMemberPreferences(
  env: Env,
  chatId: number,
  target: BirthdayCardMemberTarget,
): Promise<void> {
  const preferences = [
    `Nom: ${memberTargetName(target)}`,
    `Aficions: ${target.promptIdeas.length ? target.promptIdeas.join(", ") : "Cap afició indicada"}`,
    `Accepta felicitacions fetes amb IA: ${target.wantsAiCard ? "Sí" : "No"}`,
    `Ús de fotos de la persona: ${target.allowsPortraitUse ? "Sí" : "No"}`,
  ].join("\n");
  await sendTelegramMessage(env, chatId, preferences, {
    entities: [{
      type: "blockquote",
      offset: 0,
      length: preferences.length,
    }],
  });
}

async function showOwnMemberCard(
  env: Env,
  chatId: number,
  uploaderUserId: number,
  target: BirthdayCardMemberTarget,
): Promise<void> {
  const card = target.ownAvailableCard;
  if (!card) {
    return;
  }

  const stored = await env.MEDIA_BUCKET.get(card.r2Key);
  if (!stored) {
    await deleteBotFlow(env, uploaderUserId, "cards");
    await sendTelegramMessage(env, chatId, "No s'ha pogut carregar la teva imatge actual.");
    return;
  }

  const bytes = await new Response(stored.body).arrayBuffer();
  const photo = new Blob([bytes], {
    type: card.mimeType ?? stored.httpMetadata?.contentType ?? "image/png",
  });
  const preview = await sendTelegramPhoto(
    env,
    chatId,
    photo,
    card.fileName ?? "felicitacio.png",
    "Aquesta és la teva imatge actual. Reacciona negativament si la vols eliminar.",
  );
  await persistBotFlow(env, uploaderUserId, "cards", "review", {
    userId: target.userId,
    cardId: card.id,
    previewMessageId: preview.message_id,
  });
}

async function handleCardReaction(
  env: Env,
  update: NormalizedReactionUpdate,
): Promise<BirthdayBotDisposition> {
  if (update.chatType !== "private" || !update.reactorUser) {
    return "continue";
  }

  const flow = await readBotFlow(env, update.reactorUser.userId, "cards");
  if (!flow || flow.step !== "review") {
    return "continue";
  }

  const state = parseState<CardFlowState>(flow.state_json);
  if (
    !state.userId
    || !state.cardId
    || state.previewMessageId !== update.messageId
    || !update.currentReactionKeys.some((key) => NEGATIVE_CARD_REACTION_KEYS.has(key))
  ) {
    return "continue";
  }

  const access = await resolveBirthdayCardAccess(env, update.reactorUser.userId);
  if (access === "unknown") {
    await sendTelegramMessage(env, update.chatId, "No he pogut verificar si encara ets membre. Torna-ho a provar més tard.");
    return "handled";
  }
  if (access === "inactive") {
    await deleteBotFlow(env, update.reactorUser.userId, "cards");
    await sendTelegramMessage(env, update.chatId, "Aquest flux es reserva a membres actius.");
    return "handled";
  }

  let deletion: Awaited<ReturnType<typeof deleteOwnAvailableBirthdayCard>>;
  try {
    deletion = await deleteOwnAvailableBirthdayCard(env, {
      cardId: state.cardId,
      recipientUserId: state.userId,
      uploaderUserId: update.reactorUser.userId,
    });
  } catch {
    await sendTelegramMessage(env, update.chatId, "No s'ha pogut eliminar la imatge. Torna-ho a provar més tard.");
    return "handled";
  }
  if (deletion === "busy") {
    await sendTelegramMessage(env, update.chatId, "La imatge ja s'està eliminant.");
    return "handled";
  }
  await deleteBotFlow(env, update.reactorUser.userId, "cards");
  if (deletion === "not_found") {
    await sendTelegramMessage(env, update.chatId, "La imatge ja no estava disponible.");
    return "handled";
  }

  await bestEffort(() => deleteTelegramMessage(env, update.chatId, update.messageId));
  await sendTelegramMessage(env, update.chatId, "La teva imatge s'ha eliminat.");
  await wait(2_000);
  await startMemberCardUpload(env, update.chatId, update.reactorUser.userId, state.userId);
  return "handled";
}

type BirthdayCardAccess = "active" | "inactive" | "unknown";

async function resolveBirthdayCardAccess(env: Env, userId: number): Promise<BirthdayCardAccess> {
  const groups = await readGroupSettings(env);
  const member = await fetchTelegramChatMember(env, groups.auditChatId, userId);
  if (!member) {
    return "unknown";
  }
  return isActiveTelegramChatMember(member) ? "active" : "inactive";
}

async function findMemberTarget(
  env: Env,
  uploaderUserId: number,
  recipientUserId: number,
): Promise<BirthdayCardMemberTarget | null> {
  const targets = await listBirthdayCardMemberTargets(env.DB, uploaderUserId);
  return targets.find((target) => target.userId === recipientUserId) ?? null;
}

async function persistBotFlow(
  env: Env,
  userId: number,
  flow: "birthday" | "cards",
  step: string,
  state: Record<string, unknown>,
): Promise<void> {
  const expiresAt = flow === "cards"
    ? CARD_FLOW_EXPIRES_AT
    : new Date(Date.now() + 30 * 60 * 1000).toISOString();
  await env.DB.prepare(`
      INSERT INTO bot_flow_states (
        user_id,
        flow,
        step,
        state_json,
        updated_at,
        expires_at
      )
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, flow) DO UPDATE SET
        step = excluded.step,
        state_json = excluded.state_json,
        updated_at = excluded.updated_at,
        expires_at = excluded.expires_at
    `)
    .bind(userId, flow, step, JSON.stringify(state), new Date().toISOString(), expiresAt)
    .run();
}

async function sendBirthdayPrompt(
  env: Env,
  userId: number,
  step: string,
  state: BirthdayFlowState,
  send: () => Promise<TelegramSentMessage>,
): Promise<void> {
  const { promptMessageId: _previousPromptMessageId, ...nextState } = state;
  await persistBotFlow(env, userId, "birthday", step, nextState);
  const message = await send();
  await persistBotFlow(env, userId, "birthday", step, {
    ...nextState,
    promptMessageId: message.message_id,
  });
}

async function bestEffort(operation: () => Promise<unknown>): Promise<void> {
  await operation().catch(() => undefined);
}

async function sendBirthdaySaved(env: Env, chatId: number): Promise<void> {
  await bestEffort(() => sendReusableTelegramSticker(env, chatId, {
    r2Key: BIRTHDAY_COMPLETE_STICKER_KEY,
    fileName: BIRTHDAY_COMPLETE_STICKER_NAME,
  }));
  await sendTelegramMessage(env, chatId, "Aniversari guardat.");
}

async function deleteBirthdayCallbackMessage(
  env: Env,
  chatId: number,
  messageId: number | null,
): Promise<void> {
  if (messageId !== null) {
    await bestEffort(() => deleteTelegramMessage(env, chatId, messageId));
  }
}

async function acknowledgeBirthdayText(
  env: Env,
  chatId: number,
  messageId: number,
  promptMessageId: number | undefined,
): Promise<void> {
  await bestEffort(() => setTelegramMessageReaction(env, chatId, messageId, "👌"));
  await bestEffort(() => sendTelegramChatAction(env, chatId, "typing"));
  await wait(2_000);
  if (promptMessageId) {
    await bestEffort(() => deleteTelegramMessage(env, chatId, promptMessageId));
  }
  await bestEffort(() => deleteTelegramMessage(env, chatId, messageId));
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function readBotFlow(
  env: Env,
  userId: number,
  flow?: "birthday" | "cards",
): Promise<BotFlowRow | null> {
  return env.DB.prepare(`
      SELECT flow, step, state_json
      FROM bot_flow_states
      WHERE user_id = ?
        AND flow IN ('birthday', 'cards')
        AND (? IS NULL OR flow = ?)
        AND expires_at > ?
      ORDER BY updated_at DESC
      LIMIT 1
    `)
    .bind(userId, flow ?? null, flow ?? null, new Date().toISOString())
    .first<BotFlowRow>();
}

async function deleteBotFlow(env: Env, userId: number, flow: "birthday" | "cards"): Promise<void> {
  await env.DB.prepare("DELETE FROM bot_flow_states WHERE user_id = ? AND flow = ?")
    .bind(userId, flow)
    .run();
}

function parseState<T>(value: string): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return {} as T;
  }
}

function monthKeyboard(): Array<Array<{ text: string; callback_data: string }>> {
  const labels = ["gen", "feb", "mar", "abr", "mai", "jun", "jul", "ago", "set", "oct", "nov", "des"];
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let index = 0; index < labels.length; index += 3) {
    rows.push(labels.slice(index, index + 3).map((label, offset) => ({
      text: label,
      callback_data: `bday:month:${index + offset + 1}`,
    })));
  }

  return rows;
}

function dayKeyboard(month: number): Array<Array<{ text: string; callback_data: string }>> {
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  const maxDay = maxDayForMonth(month);
  for (let day = 1; day <= maxDay; day += 7) {
    rows.push(Array.from({ length: Math.min(7, maxDay - day + 1) }, (_, index) => {
      const value = day + index;
      return {
        text: String(value),
        callback_data: `bday:day:${value}`,
      };
    }));
  }

  return rows;
}

function maxDayForMonth(month: number): number {
  if (month === 2) {
    return 29;
  }

  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function sendAiQuestion(env: Env, chatId: number): Promise<TelegramSentMessage> {
  return sendTelegramMessage(env, chatId, "Vols rebre una felicitació personalitzada de Kornibot utilitzant una imatge feta per IA?", {
    replyMarkup: {
      inline_keyboard: [[
        { text: "Si", callback_data: "bday:ai:1" },
        { text: "No", callback_data: "bday:ai:0" },
      ]],
    },
  });
}

function sendPortraitQuestion(env: Env, chatId: number): Promise<TelegramSentMessage> {
  return sendTelegramMessage(env, chatId, "Autoritzes que s'utilitzi la teva imatge per crear la felicitació personalitzada?", {
    replyMarkup: {
      inline_keyboard: [[
        { text: "Sí", callback_data: "bday:portrait:1" },
        { text: "No", callback_data: "bday:portrait:0" },
      ]],
    },
  });
}

function parseYear(value: string): ParsedBirthdayYear {
  if (!value || /^omet|sense$/i.test(value)) {
    return { ok: true, year: null };
  }

  const year = Number(value);
  try {
    return { ok: true, year: normalizeBirthdayYear(year) };
  } catch {
    return {
      ok: false,
      message: "No cola. Kornibot no compra viatges temporals: has de tenir entre 16 i 80 anys. Torna-hi amb un any real (90 val) o escriu omet.",
    };
  }
}

function splitIdeas(value: string): string[] {
  return value
    .split(/[\n,;]+/g)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 12);
}

function inferImageContentType(media: NormalizedMediaAttachment, responseContentType: string | null): string | null {
  return normalizeImageContentType(media.mimeType)
    ?? normalizeImageContentType(responseContentType)
    ?? imageContentTypeFromFileName(media.fileName)
    ?? (media.kind === "photo" ? "image/jpeg" : null);
}

function isImageContentType(value: string): boolean {
  return normalizeImageContentType(value) !== null;
}

function normalizeImageContentType(value: string | null): string | null {
  const contentType = normalizeContentType(value);
  return contentType?.startsWith("image/") ? contentType : null;
}

function isGenericBinaryContentType(value: string): boolean {
  const contentType = normalizeContentType(value);
  return contentType === "application/octet-stream" || contentType === "binary/octet-stream";
}

function normalizeContentType(value: string | null): string | null {
  return value?.split(";")[0]?.trim().toLowerCase() || null;
}

function imageContentTypeFromFileName(fileName: string | null): string | null {
  const extension = fileName?.split(".").pop()?.toLowerCase();
  switch (extension) {
    case "avif":
      return "image/avif";
    case "gif":
      return "image/gif";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    default:
      return null;
  }
}

function imageExtension(contentType: string): string {
  switch (normalizeImageContentType(contentType)) {
    case "image/avif":
      return "avif";
    case "image/gif":
      return "gif";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    default:
      return "jpg";
  }
}

function parsePickerId(value: string | undefined): number | null {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function parsePickerCursor(value: string | undefined): number {
  if (!value) {
    return 0;
  }

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function pagedItems<T>(items: T[], cursor: number): { items: T[]; previousCursor: number | null; nextCursor: number | null } {
  const safeCursor = Math.max(0, cursor);
  const pageItems = items.slice(safeCursor, safeCursor + CARD_PICKER_PAGE_SIZE);
  return {
    items: pageItems,
    previousCursor: safeCursor > 0 ? Math.max(0, safeCursor - CARD_PICKER_PAGE_SIZE) : null,
    nextCursor: safeCursor + CARD_PICKER_PAGE_SIZE < items.length ? safeCursor + CARD_PICKER_PAGE_SIZE : null,
  };
}

function pickerNavigationRows(
  page: { previousCursor: number | null; nextCursor: number | null },
): Array<Array<{ text: string; callback_data: string }>> {
  const row: Array<{ text: string; callback_data: string }> = [];
  if (page.previousCursor !== null) {
    row.push({ text: "Anterior", callback_data: `card:m:${page.previousCursor}` });
  }
  if (page.nextCursor !== null) {
    row.push({ text: "Seguent", callback_data: `card:m:${page.nextCursor}` });
  }

  return row.length ? [row] : [];
}

function formatMemberPickerLabel(target: BirthdayCardMemberTarget): string {
  const labels = [
    memberTargetName(target),
    target.availableCardCount === 0 ? "🆕" : emojiNumber(target.availableCardCount),
    ...(target.wantsAiCard ? ["🤖"] : []),
    ...(target.allowsPortraitUse ? ["📸"] : []),
  ];
  return labels.join(" ");
}

function formatPreference(preference: BirthdayPreference): string {
  const date = `${preference.day}/${preference.month}${preference.year ? `/${preference.year}` : ""}`;
  return `${date} · AI ${preference.wantsAiCard ? "si" : "no"}`;
}

function formatPortraitUse(allowsPortraitUse: boolean | null): string {
  if (allowsPortraitUse === null) {
    return "No configurat — no autoritzat";
  }

  return allowsPortraitUse ? "Autoritzat" : "No autoritzat";
}

function memberTargetName(target: BirthdayCardMemberTarget): string {
  return target.nickname ?? target.firstName ?? target.username ?? String(target.userId);
}

function emojiNumber(value: number): string {
  return String(value)
    .split("")
    .map((digit) => `${digit}\uFE0F\u20E3`)
    .join("");
}

function randomCardReaction(): typeof POSITIVE_CARD_REACTIONS[number] {
  return POSITIVE_CARD_REACTIONS[Math.floor(Math.random() * POSITIVE_CARD_REACTIONS.length)] ?? "😍";
}

function deepLinkMessage(command: "aniversari" | "felicitacions"): string {
  return command === "felicitacions"
    ? "Obre DM amb Kornibot per pujar imatges de felicitacio."
    : "Obre DM amb Kornibot per guardar el teu aniversari.";
}

function botCommandFromText(text: string): BirthdayPrivateCommandName | "menu" | null {
  const match = /^\/([a-zA-Z_]+)(?:@\w+)?(?:\s+(.+))?$/u.exec(text.trim());
  if (!match) {
    return null;
  }

  const command = match[1]?.toLocaleLowerCase("ca-ES");
  const payload = match[2]?.trim().split(/\s+/)[0]?.toLocaleLowerCase("ca-ES") ?? "";
  if (command === "aniversari" || command === "felicitacions") {
    return command;
  }

  if (command === "menu") {
    return "menu";
  }

  if (command === "start" && (payload === "aniversari" || payload === "felicitacions")) {
    return payload;
  }

  return null;
}

function isAnyBotCommandText(text: string): boolean {
  return /^\/[a-zA-Z_]+(?:@\w+)?(?:\s|$)/u.test(text.trim());
}

function botDeepLink(env: Env, command: "aniversari" | "felicitacions"): string {
  const username = env.TELEGRAM_BOT_USERNAME?.replace(/^@/, "") || "kornibot_bot";
  return `https://t.me/${username}?start=${command}`;
}
