import type { Env } from "../../../shared/env";
import { resolveRole } from "../auth/resolve-role";
import { readGroupSettings } from "../settings/group-settings";
import { answerTelegramCallbackQuery, sendTelegramMessage, TelegramApiError } from "../telegram/api";
import type { NormalizedCallbackQueryUpdate, NormalizedMessageUpdate, NormalizedTelegramUpdate } from "../telegram/normalize-update";
import { getActiveForumTopic, hideForumTopic, listActiveForumTopics, type ForumTopicRow } from "../topics/forum-topics";

type TopicBroadcastDisposition = "handled" | "continue";

type TopicBroadcastFlowRow = {
  flow: "topic_broadcast";
  step: string;
  state_json: string;
};

type TopicBroadcastFlowState = {
  messageThreadId?: number;
  topicName?: string;
};

const TOPIC_BROADCAST_FLOW = "topic_broadcast";
const MAX_TELEGRAM_MESSAGE_LENGTH = 4096;

export async function handleTopicBroadcastBotUpdate(
  env: Env,
  update: NormalizedTelegramUpdate,
): Promise<TopicBroadcastDisposition> {
  if (update.eventKind === "callback_query") {
    return handleTopicBroadcastCallback(env, update);
  }

  if (update.eventKind !== "message") {
    return "continue";
  }

  const text = update.text?.trim() ?? "";
  if (isTopicBroadcastCommand(text)) {
    if (update.chatType === "private") {
      await handleTopicBroadcastCommand(env, update);
      return "handled";
    }

    await sendTelegramMessage(env, update.chatId, "Obre DM amb Kornibot per enviar un missatge a un topic.", {
      replyMarkup: {
        inline_keyboard: [[{
          text: "Obre DM",
          url: botDeepLink(env),
        }]],
      },
    }).catch(() => undefined);
    return "continue";
  }

  if (update.chatType !== "private" || !update.fromUser) {
    return "continue";
  }

  const flow = await readTopicBroadcastFlow(env, update.fromUser.userId);
  if (!flow) {
    return "continue";
  }

  await handleTopicBroadcastText(env, update, flow);
  return "handled";
}

async function handleTopicBroadcastCommand(env: Env, update: NormalizedMessageUpdate): Promise<void> {
  if (!update.fromUser) {
    return;
  }

  if (!await canBroadcastAsKornibot(env, update.fromUser.userId)) {
    await sendTelegramMessage(env, update.chatId, "Nomes CAA pot enviar missatges com Kornibot.");
    return;
  }

  const groups = await readGroupSettings(env);
  const topics = await listActiveForumTopics(env.DB, groups.auditChatId);
  if (topics.length === 0) {
    await sendTelegramMessage(env, update.chatId, "Cap topic actiu conegut.");
    return;
  }

  await sendTelegramMessage(env, update.chatId, "Tria topic.", {
    replyMarkup: {
      inline_keyboard: topics.map((topic) => [{
        text: topic.name,
        callback_data: topicCallbackData(topic.messageThreadId),
      }]),
    },
  });
}

async function handleTopicBroadcastCallback(
  env: Env,
  update: NormalizedCallbackQueryUpdate,
): Promise<TopicBroadcastDisposition> {
  if (!update.data?.startsWith("kb:")) {
    return "continue";
  }

  await answerTelegramCallbackQuery(env, update.callbackQueryId);

  if (!await canBroadcastAsKornibot(env, update.actorUser.userId)) {
    await sendTelegramMessage(env, update.chatId, "Nomes CAA pot enviar missatges com Kornibot.");
    return "handled";
  }

  const messageThreadId = parseTopicCallbackData(update.data);
  if (messageThreadId === null) {
    return "handled";
  }

  const groups = await readGroupSettings(env);
  const topic = await getActiveForumTopic(env.DB, groups.auditChatId, messageThreadId);
  if (!topic) {
    await sendTelegramMessage(env, update.chatId, "Topic no disponible.");
    return "handled";
  }

  await persistTopicBroadcastFlow(env, update.actorUser.userId, {
    messageThreadId: topic.messageThreadId,
    topicName: topic.name,
  });
  await sendTelegramMessage(env, update.chatId, `Escriu el missatge per a ${topic.name}.`);
  return "handled";
}

async function handleTopicBroadcastText(
  env: Env,
  update: NormalizedMessageUpdate,
  flow: TopicBroadcastFlowRow,
): Promise<void> {
  if (!update.fromUser) {
    return;
  }

  if (!await canBroadcastAsKornibot(env, update.fromUser.userId)) {
    await deleteTopicBroadcastFlow(env, update.fromUser.userId);
    await sendTelegramMessage(env, update.chatId, "Nomes CAA pot enviar missatges com Kornibot.");
    return;
  }

  const state = parseState<TopicBroadcastFlowState>(flow.state_json);
  if (!state.messageThreadId) {
    await deleteTopicBroadcastFlow(env, update.fromUser.userId);
    await sendTelegramMessage(env, update.chatId, "Toca /kornibot per recomencar.");
    return;
  }

  const text = update.text?.trim() ?? "";
  if (!text) {
    await sendTelegramMessage(env, update.chatId, "Envia text.");
    return;
  }

  if (text.length > MAX_TELEGRAM_MESSAGE_LENGTH) {
    await sendTelegramMessage(env, update.chatId, "Massa llarg. Maxim 4096 caracters.");
    return;
  }

  const groups = await readGroupSettings(env);
  const topic = await getActiveForumTopic(env.DB, groups.auditChatId, state.messageThreadId);
  if (!topic) {
    await deleteTopicBroadcastFlow(env, update.fromUser.userId);
    await sendTelegramMessage(env, update.chatId, "Topic no disponible.");
    return;
  }

  try {
    await sendTelegramMessage(env, groups.auditChatId, text, {
      messageThreadId: topic.messageThreadId,
    });
  } catch (error) {
    if (isMissingTopicError(error)) {
      await hideForumTopic(env.DB, groups.auditChatId, topic.messageThreadId);
      await deleteTopicBroadcastFlow(env, update.fromUser.userId);
      await sendTelegramMessage(env, update.chatId, "Topic no disponible. L'he amagat de la llista.");
      return;
    }

    await sendTelegramMessage(env, update.chatId, "No s'ha pogut enviar. Torna-hi mes tard.");
    return;
  }

  await deleteTopicBroadcastFlow(env, update.fromUser.userId);
  await sendTelegramMessage(env, update.chatId, `Missatge enviat a ${formatTopicName(topic)}.`);
}

async function canBroadcastAsKornibot(env: Env, userId: number): Promise<boolean> {
  return await resolveRole(env, userId) !== null;
}

async function persistTopicBroadcastFlow(
  env: Env,
  userId: number,
  state: Required<Pick<TopicBroadcastFlowState, "messageThreadId" | "topicName">>,
): Promise<void> {
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  await env.DB.prepare(`
      INSERT INTO bot_flow_states (
        user_id,
        flow,
        step,
        state_json,
        updated_at,
        expires_at
      )
      VALUES (?, ?, 'message', ?, ?, ?)
      ON CONFLICT(user_id, flow) DO UPDATE SET
        step = excluded.step,
        state_json = excluded.state_json,
        updated_at = excluded.updated_at,
        expires_at = excluded.expires_at
    `)
    .bind(userId, TOPIC_BROADCAST_FLOW, JSON.stringify(state), now, expiresAt)
    .run();
}

async function readTopicBroadcastFlow(env: Env, userId: number): Promise<TopicBroadcastFlowRow | null> {
  return env.DB.prepare(`
      SELECT flow, step, state_json
      FROM bot_flow_states
      WHERE user_id = ?
        AND flow = ?
        AND expires_at > ?
      LIMIT 1
    `)
    .bind(userId, TOPIC_BROADCAST_FLOW, new Date().toISOString())
    .first<TopicBroadcastFlowRow>();
}

async function deleteTopicBroadcastFlow(env: Env, userId: number): Promise<void> {
  await env.DB.prepare("DELETE FROM bot_flow_states WHERE user_id = ? AND flow = ?")
    .bind(userId, TOPIC_BROADCAST_FLOW)
    .run();
}

function parseState<T>(value: string): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return {} as T;
  }
}

function isTopicBroadcastCommand(text: string): boolean {
  const match = /^\/([a-zA-Z_]+)(?:@\w+)?(?:\s+(.+))?$/u.exec(text.trim());
  if (!match) {
    return false;
  }

  const command = match[1]?.toLocaleLowerCase("ca-ES");
  const payload = match[2]?.trim().split(/\s+/)[0]?.toLocaleLowerCase("ca-ES") ?? "";
  return command === "kornibot" || (command === "start" && payload === "kornibot");
}

function topicCallbackData(messageThreadId: number): string {
  return `kb:t:${messageThreadId}`;
}

function parseTopicCallbackData(value: string): number | null {
  const match = /^kb:t:(\d+)$/u.exec(value);
  if (!match) {
    return null;
  }

  const messageThreadId = Number(match[1]);
  return Number.isSafeInteger(messageThreadId) && messageThreadId > 0 ? messageThreadId : null;
}

function botDeepLink(env: Env): string {
  const username = env.TELEGRAM_BOT_USERNAME?.replace(/^@/, "") || "kornibot_bot";
  return `https://t.me/${username}?start=kornibot`;
}

function formatTopicName(topic: ForumTopicRow): string {
  return topic.name.trim() || String(topic.messageThreadId);
}

function isMissingTopicError(error: unknown): boolean {
  return error instanceof TelegramApiError
    && /(?:message thread|topic).*(?:not found|invalid|closed|deleted)|not found.*(?:message thread|topic)/i.test(error.message);
}
