import { GrammyError, InlineKeyboard } from "grammy";
import type {
  ChatMemberAdministrator,
  ChatMemberOwner,
  InlineKeyboardButton,
  User,
} from "grammy/types";
import { IBotContext } from "../interfaces/i-bot.js";
import {
  isModeratedCategory,
  MODERATED_CATEGORIES,
  TModeratedCategory,
} from "../interfaces/i-content.js";
import { IWhitelistEntry } from "../interfaces/i-whitelist.js";
import {
  addWhitelistUsernames,
  listWhitelist,
  readGroupSettings,
  removeWhitelistEntry,
  setCategoryEnabled,
  updateGroupSettings,
} from "../services/database.js";
import {
  parseChatSettings,
  parseDisabledCategories,
  policyChanged,
} from "../services/chat-policy.js";
import { getChatAdmin, isAdminMessage } from "../helpers/chat-admin.js";
import parseUsernames from "../helpers/parse-usernames.js";
import escapeHtml from "../helpers/escape-html.js";
import { topicLabels } from "../config/messages.js";
import { logger } from "../utils/logger.js";

// Values offered in the menus; a callback with any other value is ignored
const MUTE_OPTIONS = [5, 15, 30, 60, 120, 360, 1440];
const REPORT_OPTIONS = [1, 3, 5, 8, 10, 15, 20, 30];

// Each entry is a button in the whitelist menu
const MAX_WHITELIST_ENTRIES = 50;

// An admin's answer is recognized by the first line of the bot's prompt
const WHITELIST_PROMPT_TITLE = "Добавление в белый список";
const WHITELIST_PROMPT_FIRST_LINE = `🛡 ${WHITELIST_PROMPT_TITLE}`;

// The prompt is removed when nobody answers it
const WHITELIST_PROMPT_TTL_MS = 5 * 60 * 1000;

// At most this many rejected words are echoed back to the admin
const MAX_ECHOED_TOKENS = 5;

type TChatAdmin = ChatMemberAdministrator | ChatMemberOwner;

/**
 * A menu message: HTML text and its inline keyboard
 */
interface IMenu {
  text: string;
  keyboard: InlineKeyboard;
}

/**
 * Builds a keyboard from rows, leaving out empty ones
 * @example
 * const keyboard = buildKeyboard([[InlineKeyboard.text("Ок", "ok")]]);
 */
const buildKeyboard = (rows: InlineKeyboardButton[][]): InlineKeyboard =>
  new InlineKeyboard(rows.filter((row) => row.length > 0));

/**
 * Splits buttons into rows of two
 * @example
 * inPairs([a, b, c]); // [[a, b], [c]]
 */
const inPairs = <T>(items: T[]): T[][] =>
  items.reduce<T[][]>((rows, item, index) => {
    if (index % 2 === 0) {
      rows.push([item]);
    } else {
      rows[rows.length - 1].push(item);
    }

    return rows;
  }, []);

/**
 * Russian noun form for a count
 * @example
 * plural(3, ["жалоба", "жалобы", "жалоб"]); // "жалобы"
 */
const plural = (count: number, forms: [string, string, string]): string => {
  const tens = count % 100;
  const units = count % 10;

  if (units === 1 && tens !== 11) {
    return forms[0];
  }

  if (units >= 2 && units <= 4 && (tens < 12 || tens > 14)) {
    return forms[1];
  }

  return forms[2];
};

/**
 * Link that mentions a user by id (works without a username)
 * @example
 * mentionHtml({ id: 1, first_name: "Анна" }); // '<a href="tg://user?id=1">Анна</a>'
 */
const mentionHtml = (user: Pick<User, "id" | "first_name">): string =>
  `<a href="tg://user?id=${user.id}">${escapeHtml(user.first_name)}</a>`;

/**
 * Shows a username without mentioning it: Telegram turns a plain @name in a
 * message into a mention, which notifies that user
 * @example
 * usernameHtml("hr_team"); // "<code>@hr_team</code>"
 */
const usernameHtml = (username: string): string =>
  `<code>@${escapeHtml(username)}</code>`;

/**
 * Replaces the menu message. Tapping a button whose state is already shown
 * leaves the message unchanged, which Telegram reports as an error
 * @example
 * await editMenu(ctx, buildTopicsMenu(disabled));
 */
const editMenu = async (ctx: IBotContext, menu: IMenu): Promise<void> => {
  try {
    await ctx.editMessageText(menu.text, {
      parse_mode: "HTML",
      reply_markup: menu.keyboard,
    });
  } catch (error) {
    if (
      error instanceof GrammyError &&
      error.description.includes("message is not modified")
    ) {
      return;
    }

    throw error;
  }
};

/**
 * Builds the main settings menu with the current values
 * @example
 * const menu = await buildMainMenu(chatId);
 */
const buildMainMenu = async (chatId: number): Promise<IMenu> => {
  const [stored, whitelist] = await Promise.all([
    readGroupSettings(chatId),
    listWhitelist(chatId),
  ]);
  // Unknown while the database is down: moderation keeps using the last
  // values it read, which may differ from the defaults
  const values = stored ? parseChatSettings(stored) : null;
  const muteDuration = values ? String(values.muteDurationMinutes) : "?";
  const maxReports = values ? String(values.maxReports) : "?";
  const deleteReportedMessages = values
    ? values.deleteReportedMessages
      ? "Да"
      : "Нет"
    : "?";
  const deleteIcon = values
    ? values.deleteReportedMessages
      ? "✅"
      : "❌"
    : "?";
  const totalTopics = MODERATED_CATEGORIES.length;
  // Unknown while the database is down: moderation keeps the last known topics
  const enabledTopics = stored
    ? String(totalTopics - parseDisabledCategories(stored).size)
    : "?";
  const whitelistSize = whitelist ? String(whitelist.length) : "?";

  const text = `⚙️ <b>Настройки группы</b>

<b>Текущие настройки:</b>
🔇 Длительность мута: <code>${muteDuration}</code> минут
📊 Максимум жалоб на сообщение: <code>${maxReports}</code>
🗑 Удалять сообщения при бане: <code>${deleteReportedMessages}</code>
🧩 Темы модерации: <code>${enabledTopics} из ${totalTopics}</code>
🛡 Белый список: <code>${whitelistSize}</code>

Выберите параметр для изменения:`;

  const keyboard = buildKeyboard([
    [
      InlineKeyboard.text(
        `🔇 Минуты мута (${muteDuration})`,
        "settings_mute_duration"
      ),
    ],
    [
      InlineKeyboard.text(
        `📊 Макс. жалоб для бана (${maxReports})`,
        "settings_max_reports"
      ),
    ],
    [
      InlineKeyboard.text(
        `🗑 Удалять сообщения (${deleteIcon})`,
        "settings_delete_messages"
      ),
    ],
    [
      InlineKeyboard.text(
        `🧩 Темы модерации (${enabledTopics}/${totalTopics})`,
        "settings_topics"
      ),
    ],
    [
      InlineKeyboard.text(
        `🛡 Белый список (${whitelistSize})`,
        "settings_whitelist"
      ),
    ],
    [InlineKeyboard.text("❌ Закрыть", "settings_close")],
  ]);

  return { text, keyboard };
};

/**
 * Builds the topics menu: one switch per moderation topic
 * @example
 * const menu = buildTopicsMenu(new Set(["tickets"]));
 */
const buildTopicsMenu = (disabled: ReadonlySet<TModeratedCategory>): IMenu => {
  const lines = MODERATED_CATEGORIES.map((category) => {
    const { title, description } = topicLabels[category];

    return `${disabled.has(category) ? "⬜" : "✅"} ${title} — ${description}`;
  });

  const text = `🧩 <b>Темы модерации</b>

Бот действует только по включённым темам. Сообщения на выключенную тему он пропускает (если в них нет отдельного предложения по включённой теме), на них можно пожаловаться через /report.

${lines.join("\n")}

Нажмите на тему, чтобы включить или выключить её.`;

  const keyboard = buildKeyboard([
    ...MODERATED_CATEGORIES.map((category) => {
      const enabled = !disabled.has(category);

      return [
        InlineKeyboard.text(
          `${enabled ? "✅" : "⬜"} ${topicLabels[category].title}`,
          `set_topic_${enabled ? "off" : "on"}_${category}`
        ),
      ];
    }),
    [InlineKeyboard.text("⬅️ Назад", "settings_back")],
  ]);

  return { text, keyboard };
};

/**
 * Builds the whitelist menu; null whitelist means the database failed
 * @example
 * const menu = buildWhitelistMenu(entries, "✅ Добавлены: <code>@name</code>");
 */
const buildWhitelistMenu = (
  whitelist: IWhitelistEntry[] | null,
  notice?: string
): IMenu => {
  let list: string;

  if (!whitelist) {
    list =
      "⚠️ Не удалось загрузить список: база данных недоступна. Попробуйте позже.";
  } else if (!whitelist.length) {
    list = "Список пуст.";
  } else {
    list =
      `В списке ${whitelist.length} ${plural(whitelist.length, [
        "пользователь",
        "пользователя",
        "пользователей",
      ])}:\n` +
      whitelist.map((entry) => `• ${usernameHtml(entry.username)}`).join("\n") +
      `\n\nЧтобы убрать пользователя из списка, нажмите на него.`;
  }

  const text =
    `🛡 <b>Белый список</b>\n\n` +
    (notice ? `${notice}\n\n` : "") +
    `Сообщения этих пользователей бот не проверяет, а жалобы на них не приводят к бану.\n\n` +
    list;

  const canAdd = whitelist !== null && whitelist.length < MAX_WHITELIST_ENTRIES;

  const keyboard = buildKeyboard([
    ...inPairs(
      (whitelist ?? []).map((entry) =>
        InlineKeyboard.text(`🗑 @${entry.username}`, `set_wl_del_${entry.id}`)
      )
    ),
    canAdd ? [InlineKeyboard.text("➕ Добавить", "set_wl_add")] : [],
    [InlineKeyboard.text("⬅️ Назад", "settings_back")],
  ]);

  return { text, keyboard };
};

/**
 * Shows the main settings menu with inline keyboard buttons
 * @example
 * await showSettingsMenu(ctx);
 */
export const showSettingsMenu = async (ctx: IBotContext): Promise<void> => {
  const { chat } = ctx;

  if (!chat) {
    return;
  }

  const menu = await buildMainMenu(chat.id);

  await ctx.reply(menu.text, {
    parse_mode: "HTML",
    reply_markup: menu.keyboard,
  });
};

/**
 * Shows the mute duration options
 * @example
 * await showMuteDurationOptions(ctx);
 */
const showMuteDurationOptions = async (ctx: IBotContext): Promise<void> => {
  await ctx.answerCallbackQuery();
  await editMenu(ctx, {
    text: "🔇 <b>Настройка длительности мута</b>\n\nВыберите количество минут:",
    keyboard: buildKeyboard([
      ...inPairs(
        MUTE_OPTIONS.filter((minutes) => minutes < 1440).map((minutes) =>
          InlineKeyboard.text(`${minutes} минут`, `set_mute_${minutes}`)
        )
      ),
      [InlineKeyboard.text("1440 минут (24ч)", "set_mute_1440")],
      [InlineKeyboard.text("⬅️ Назад", "settings_back")],
    ]),
  });
};

/**
 * Shows the report threshold options
 * @example
 * await showMaxReportsOptions(ctx);
 */
const showMaxReportsOptions = async (ctx: IBotContext): Promise<void> => {
  await ctx.answerCallbackQuery();
  await editMenu(ctx, {
    text: "📊 <b>Настройка максимального количества жалоб</b>\n\nВыберите количество жалоб на сообщение для бана:",
    keyboard: buildKeyboard([
      ...inPairs(
        REPORT_OPTIONS.map((reports) =>
          InlineKeyboard.text(
            `${reports} ${plural(reports, ["жалоба", "жалобы", "жалоб"])}`,
            `set_reports_${reports}`
          )
        )
      ),
      [InlineKeyboard.text("⬅️ Назад", "settings_back")],
    ]),
  });
};

/**
 * Shows the "delete reported messages" options
 * @example
 * await showDeleteMessagesOptions(ctx);
 */
const showDeleteMessagesOptions = async (ctx: IBotContext): Promise<void> => {
  await ctx.answerCallbackQuery();
  await editMenu(ctx, {
    text: "🗑 <b>Удаление сообщений при бане</b>\n\nВыберите поведение при блокировке пользователя по жалобам:",
    keyboard: buildKeyboard([
      [InlineKeyboard.text("✅ Удалять сообщения", "set_delete_true")],
      [InlineKeyboard.text("❌ Не удалять сообщения", "set_delete_false")],
      [InlineKeyboard.text("⬅️ Назад", "settings_back")],
    ]),
  });
};

/**
 * Saves one setting and shows the result
 * @example
 * await saveSetting(ctx, chatId, { maxReports: 8 }, "✅ Настройка обновлена!");
 */
const saveSetting = async (
  ctx: IBotContext,
  chatId: number,
  patch: Record<string, unknown>,
  successMessage: string
): Promise<void> => {
  const saved = await updateGroupSettings(chatId, patch);

  if (saved) {
    policyChanged(chatId, { settings: saved });
  }

  await ctx.answerCallbackQuery();

  await editMenu(
    ctx,
    saved
      ? {
          text: successMessage,
          keyboard: buildKeyboard([
            [
              InlineKeyboard.text("⚙️ Настройки", "settings_back"),
              InlineKeyboard.text("❌ Закрыть", "settings_close"),
            ],
          ]),
        }
      : {
          text: "❌ Ошибка при сохранении настроек",
          keyboard: buildKeyboard([
            [InlineKeyboard.text("⬅️ Назад", "settings_back")],
          ]),
        }
  );
};

/**
 * Shows the topics menu with the stored state
 * @example
 * await showTopics(ctx, chatId);
 */
const showTopics = async (ctx: IBotContext, chatId: number): Promise<void> => {
  const settings = await readGroupSettings(chatId);

  if (!settings) {
    await ctx.answerCallbackQuery({
      text: "❌ База данных недоступна, попробуйте позже",
      show_alert: true,
    });
    return;
  }

  await ctx.answerCallbackQuery();
  await editMenu(ctx, buildTopicsMenu(parseDisabledCategories(settings)));
};

/**
 * Switches a topic to the state the tapped button asked for (not a toggle:
 * a stale button tapped twice keeps the result the admin saw)
 * @example
 * await switchTopic(ctx, chatId, "crypto", false);
 */
const switchTopic = async (
  ctx: IBotContext,
  chatId: number,
  category: TModeratedCategory,
  enabled: boolean
): Promise<void> => {
  const settings = await setCategoryEnabled(chatId, category, enabled);

  if (!settings) {
    await ctx.answerCallbackQuery({
      text: "❌ Не удалось сохранить, попробуйте ещё раз",
      show_alert: true,
    });
    return;
  }

  policyChanged(chatId, { settings });

  await ctx.answerCallbackQuery({
    text: `${topicLabels[category].title}: ${
      enabled ? "включено" : "выключено"
    }`,
  });
  await editMenu(ctx, buildTopicsMenu(parseDisabledCategories(settings)));
};

/**
 * Shows the whitelist menu
 * @example
 * await showWhitelist(ctx, chatId);
 */
const showWhitelist = async (
  ctx: IBotContext,
  chatId: number
): Promise<void> => {
  await ctx.answerCallbackQuery();
  await editMenu(ctx, buildWhitelistMenu(await listWhitelist(chatId)));
};

/**
 * Asks the admin for usernames: the menu is replaced by a prompt that the
 * admin answers; the answer is handled by handleWhitelistReply
 * @example
 * await promptWhitelistAdd(ctx, chatId, admin);
 */
const promptWhitelistAdd = async (
  ctx: IBotContext,
  chatId: number,
  admin: TChatAdmin
): Promise<void> => {
  const whitelist = await listWhitelist(chatId);

  if (!whitelist) {
    await ctx.answerCallbackQuery({
      text: "❌ База данных недоступна, попробуйте позже",
      show_alert: true,
    });
    return;
  }

  if (whitelist.length >= MAX_WHITELIST_ENTRIES) {
    await ctx.answerCallbackQuery({
      text: `В белом списке уже ${MAX_WHITELIST_ENTRIES} пользователей, сначала уберите кого-нибудь`,
      show_alert: true,
    });
    return;
  }

  await ctx.answerCallbackQuery();

  // A mention would reveal an anonymous admin, and an unaddressed forced
  // reply would open the reply field for every member: such an admin
  // replies to the prompt by hand
  const anonymous = admin.is_anonymous;
  const addressee = anonymous
    ? "Ответьте"
    : `${mentionHtml(admin.user)}, ответьте`;

  const prompt = await ctx.reply(
    `🛡 <b>${WHITELIST_PROMPT_TITLE}</b>\n\n` +
      `${addressee} на это сообщение username пользователя с @ или ссылку t.me, например <code>@username</code>. Можно несколько через пробел.`,
    {
      parse_mode: "HTML",
      reply_markup: anonymous
        ? undefined
        : {
            force_reply: true,
            selective: true,
            input_field_placeholder: "@username",
          },
    }
  );

  // The answer brings a fresh menu, so the old one would only be stale
  await ctx.deleteMessage().catch(() => undefined);

  setTimeout(() => {
    ctx.api.deleteMessage(chatId, prompt.message_id).catch(() => undefined);
  }, WHITELIST_PROMPT_TTL_MS).unref();
};

/**
 * Removes a whitelist entry and refreshes the menu
 * @example
 * await removeFromWhitelist(ctx, chatId, 7);
 */
const removeFromWhitelist = async (
  ctx: IBotContext,
  chatId: number,
  entryId: number
): Promise<void> => {
  const result = await removeWhitelistEntry(chatId, entryId);

  if (!result) {
    await ctx.answerCallbackQuery({
      text: "❌ Не удалось сохранить, попробуйте ещё раз",
      show_alert: true,
    });
    return;
  }

  // Also when another admin removed it first: it is gone either way
  policyChanged(chatId, { removedEntryId: entryId });

  await ctx.answerCallbackQuery({
    text: result.removed
      ? `@${result.removed.username} убран из белого списка`
      : "Уже убран из белого списка",
  });
  await editMenu(ctx, buildWhitelistMenu(await listWhitelist(chatId)));
};

/**
 * Runs the action of a settings button pressed by an admin
 * @example
 * await routeSettingsCallback(ctx, chatId, "settings_topics", admin);
 */
const routeSettingsCallback = async (
  ctx: IBotContext,
  chatId: number,
  data: string,
  admin: TChatAdmin
): Promise<void> => {
  switch (data) {
    case "settings_back":
      await ctx.answerCallbackQuery();
      await editMenu(ctx, await buildMainMenu(chatId));
      return;

    case "settings_close":
      await ctx.answerCallbackQuery();
      await ctx.deleteMessage();
      return;

    case "settings_mute_duration":
      await showMuteDurationOptions(ctx);
      return;

    case "settings_max_reports":
      await showMaxReportsOptions(ctx);
      return;

    case "settings_delete_messages":
      await showDeleteMessagesOptions(ctx);
      return;

    case "settings_topics":
      await showTopics(ctx, chatId);
      return;

    case "settings_whitelist":
      await showWhitelist(ctx, chatId);
      return;

    case "set_delete_true":
    case "set_delete_false": {
      const value = data === "set_delete_true";

      await saveSetting(
        ctx,
        chatId,
        { deleteReportedMessages: value },
        `✅ Настройка обновлена!\n\nСообщения ${
          value ? "будут" : "не будут"
        } удаляться при блокировке пользователя по жалобам.`
      );
      return;
    }

    case "set_wl_add":
      await promptWhitelistAdd(ctx, chatId, admin);
      return;
  }

  const mute = data.match(/^set_mute_(\d+)$/);

  if (mute && MUTE_OPTIONS.includes(Number(mute[1]))) {
    await saveSetting(
      ctx,
      chatId,
      { muteDurationMinutes: Number(mute[1]) },
      `✅ Настройка обновлена!\n\nТеперь пользователи будут заблокированы на <b>${mute[1]}</b> минут.`
    );
    return;
  }

  const reports = data.match(/^set_reports_(\d+)$/);

  if (reports && REPORT_OPTIONS.includes(Number(reports[1]))) {
    await saveSetting(
      ctx,
      chatId,
      { maxReports: Number(reports[1]) },
      `✅ Настройка обновлена!\n\nТеперь пользователь будет заблокирован после <b>${reports[1]}</b> жалоб на сообщение.`
    );
    return;
  }

  const topic = data.match(/^set_topic_(on|off)_([a-z]+)$/);

  if (topic && isModeratedCategory(topic[2])) {
    await switchTopic(ctx, chatId, topic[2], topic[1] === "on");
    return;
  }

  const removal = data.match(/^set_wl_del_(\d{1,10})$/);

  if (removal) {
    await removeFromWhitelist(ctx, chatId, Number(removal[1]));
    return;
  }

  await ctx.answerCallbackQuery();
};

/**
 * Handles every settings button ("settings_*" and "set_*"). The menu is
 * visible to the whole group, so each press is checked for admin rights
 * @example
 * await handleSettingsCallback(ctx);
 */
export const handleSettingsCallback = async (
  ctx: IBotContext
): Promise<void> => {
  const data = ctx.callbackQuery?.data;
  const { from, chat } = ctx;

  if (!data || !from || !chat || chat.type === "private") {
    await ctx.answerCallbackQuery();
    return;
  }

  const admin = await getChatAdmin(ctx, from.id);

  if (!admin) {
    await ctx.answerCallbackQuery({
      text: "❌ Только администраторы могут изменять настройки",
      show_alert: true,
    });
    return;
  }

  try {
    await routeSettingsCallback(ctx, chat.id, data, admin);
  } catch (error) {
    logger.error("Settings callback error", { error, data });
    // Stops the button's loading state if the handler failed before answering
    await ctx.answerCallbackQuery().catch(() => undefined);
  }
};

/**
 * Describes what happened to the usernames an admin sent
 * @example
 * describeAddResult({ added: ["a"], existing: [], overLimit: [] }, []);
 */
const describeAddResult = (
  result: { added: string[]; existing: string[]; overLimit: string[] },
  invalid: string[]
): string => {
  const names = (list: string[]) => list.map(usernameHtml).join(", ");
  const lines: string[] = [];

  if (result.added.length) {
    lines.push(`✅ Добавлены: ${names(result.added)}`);
  }

  if (result.existing.length) {
    lines.push(`ℹ️ Уже в списке: ${names(result.existing)}`);
  }

  if (result.overLimit.length) {
    lines.push(
      `⚠️ Не добавлены, в списке не больше ${MAX_WHITELIST_ENTRIES}: ${names(
        result.overLimit
      )}`
    );
  }

  if (invalid.length) {
    lines.push(
      `⚠️ Не похоже на username (нужен @ или ссылка t.me): ${echoTokens(
        invalid
      )}`
    );
  }

  return lines.join("\n");
};

/**
 * Quotes the admin's rejected words safely and briefly; as code, so a near
 * miss such as "@name’s" does not become a mention
 * @example
 * echoTokens(["привет"]); // "«<code>привет</code>»"
 */
const echoTokens = (tokens: string[]): string =>
  tokens
    .slice(0, MAX_ECHOED_TOKENS)
    // Cut by code points: half of an emoji is not valid text for Telegram
    .map(
      (token) =>
        `«<code>${escapeHtml(Array.from(token).slice(0, 32).join(""))}</code>»`
    )
    .join(", ") + (tokens.length > MAX_ECHOED_TOKENS ? " …" : "");

/**
 * Adds the usernames an admin sent in reply to the whitelist prompt. Returns
 * false when the message is not such a reply, so it is moderated like any
 * other message
 * @example
 * if (await handleWhitelistReply(ctx)) return;
 */
export const handleWhitelistReply = async (
  ctx: IBotContext
): Promise<boolean> => {
  const { message, chat } = ctx;
  const prompt = message?.reply_to_message;

  // Only the bot can author a message from its own account, so the prompt
  // cannot be faked
  if (
    !message ||
    !chat ||
    !prompt ||
    prompt.from?.id !== ctx.me.id ||
    !prompt.text?.startsWith(WHITELIST_PROMPT_FIRST_LINE)
  ) {
    return false;
  }

  // Anyone can reply to the prompt; only an admin's reply changes the list
  if (!(await isAdminMessage(ctx, message))) {
    return false;
  }

  const { usernames, invalid } = parseUsernames(
    message.text ?? message.caption ?? ""
  );
  let notice: string;
  let saved = false;

  if (!usernames.length) {
    notice =
      `⚠️ Не нашёл username` +
      (invalid.length ? ` в ${echoTokens(invalid)}` : "") +
      `. Нажмите «➕ Добавить» и пришлите username с @ или ссылку t.me, например <code>@username</code>`;
  } else {
    const result = await addWhitelistUsernames(
      chat.id,
      usernames,
      message.from?.id ?? 0,
      MAX_WHITELIST_ENTRIES
    );

    if (result) {
      saved = true;
      policyChanged(chat.id);
      notice = describeAddResult(result, invalid);
    } else {
      notice =
        "❌ Не удалось сохранить: база данных недоступна. Попробуйте позже.";
    }
  }

  // The prompt is done; the menu below shows the result. An answer that was
  // not saved stays: without a username the forced reply may have caught an
  // ordinary message, and after a failed save the admin can copy the names
  const done = saved
    ? [prompt.message_id, message.message_id]
    : [prompt.message_id];

  await Promise.all(
    done.map((messageId) =>
      ctx.api.deleteMessage(chat.id, messageId).catch(() => undefined)
    )
  );

  const menu = buildWhitelistMenu(await listWhitelist(chat.id), notice);

  await ctx.reply(menu.text, {
    parse_mode: "HTML",
    reply_markup: menu.keyboard,
  });

  return true;
};
