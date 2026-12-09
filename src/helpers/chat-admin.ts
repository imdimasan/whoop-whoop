import type {
  ChatMemberAdministrator,
  ChatMemberOwner,
  Message,
} from "grammy/types";
import { IBotContext } from "../interfaces/i-bot.js";
import logger from "../utils/logger";

/**
 * Returns the member record when the user is an admin or the owner of the
 * current chat, otherwise null (also when Telegram could not be asked)
 * @example
 * const admin = await getChatAdmin(ctx, ctx.from.id);
 */
export const getChatAdmin = async (
  ctx: IBotContext,
  userId: number
): Promise<ChatMemberAdministrator | ChatMemberOwner | null> => {
  try {
    const member = await ctx.getChatMember(userId);

    return member.status === "administrator" || member.status === "creator"
      ? member
      : null;
  } catch (error) {
    logger.warn("Could not check admin rights", {
      error: error instanceof Error ? error.message : String(error),
      chatId: ctx.chat?.id,
      userId,
    });
    return null;
  }
};

/**
 * Whether a message was sent by an admin of its chat, including anonymous
 * admins, whose messages come from the group itself
 * @example
 * if (!(await isAdminMessage(ctx, message))) return;
 */
export const isAdminMessage = async (
  ctx: IBotContext,
  message: Message
): Promise<boolean> => {
  // Only admins can post on behalf of the group
  if (message.sender_chat?.id === message.chat.id) {
    return true;
  }

  return message.from
    ? (await getChatAdmin(ctx, message.from.id)) !== null
    : false;
};
