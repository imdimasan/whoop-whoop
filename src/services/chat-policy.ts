import { User } from "grammy/types";
import { logger } from "../utils/logger.js";
import {
  bindWhitelistUser,
  listWhitelist,
  readGroupSettings,
} from "./database.js";
import {
  announcePolicyChange,
  startPolicyEvents,
  stopPolicyEvents,
} from "./policy-events.js";
import { runInBackground } from "../helpers/background-tasks.js";
import {
  isModeratedCategory,
  MODERATED_CATEGORIES,
  TModeratedCategory,
} from "../interfaces/i-content.js";
import { IWhitelistEntry } from "../interfaces/i-whitelist.js";

// Every message is checked against its chat's policy, so the policy is cached.
// After this long it is re-read in the background while the cached copy keeps
// being used: updates are handled one at a time, and a slow or hung database
// must not stall every message (a query may wait up to 10 s)
const POLICY_TTL_MS = 60000;

// After a failed read the next background attempt waits this long
const FAILED_READ_RETRY_MS = 15000;

/**
 * Values the group's admins set in /settings, used when acting on a post
 */
export interface IChatSettings {
  muteDurationMinutes: number;
  /** Reports on one message that ban its author */
  maxReports: number;
  /** Whether a ban by reports also deletes the reported message */
  deleteReportedMessages: boolean;
}

/**
 * What a group's admins changed about moderation
 */
export interface IChatPolicy {
  /** Topics whose verdicts are not acted on */
  disabledCategories: ReadonlySet<TModeratedCategory>;
  /** Users whose messages are not moderated at all */
  whitelist: IWhitelistEntry[];
  settings: IChatSettings;
}

const DEFAULT_SETTINGS: IChatSettings = {
  muteDurationMinutes: 60,
  maxReports: 10,
  deleteReportedMessages: true,
};

// Used when a chat's policy could not be read even once: nothing is skipped
// or switched off, so a database outage never weakens moderation
const DEFAULT_POLICY: IChatPolicy = {
  disabledCategories: new Set(),
  whitelist: [],
  settings: DEFAULT_SETTINGS,
};

interface ICachedPolicy {
  policy: IChatPolicy;
  /** After this, the cached copy is still used but refreshed in the background */
  freshUntil: number;
  /** An admin changed the policy: the next lookup waits for a fresh read */
  invalidated: boolean;
}

const cache = new Map<number, ICachedPolicy>();
const pending = new Map<number, Promise<IChatPolicy>>();

// Bumped on every change: a read that started before the change must not put
// the old state back into the cache
const generations = new Map<number, number>();

/**
 * Reads the switched-off topics from stored settings, ignoring unknown values
 * @example
 * parseDisabledCategories({ disabledCategories: ["crypto", "old"] }); // Set {"crypto"}
 */
export const parseDisabledCategories = (
  settings: Record<string, unknown>
): Set<TModeratedCategory> => {
  const stored = settings.disabledCategories;

  return new Set(
    Array.isArray(stored) ? stored.filter(isModeratedCategory) : []
  );
};

/**
 * Reads the /settings values from stored settings, with the defaults for
 * missing or invalid ones
 * @example
 * parseChatSettings({ maxReports: 3 }); // { muteDurationMinutes: 60, maxReports: 3, deleteReportedMessages: true }
 */
export const parseChatSettings = (
  settings: Record<string, unknown>
): IChatSettings => {
  const positive = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isInteger(value) && value > 0
      ? value
      : fallback;

  return {
    muteDurationMinutes: positive(
      settings.muteDurationMinutes,
      DEFAULT_SETTINGS.muteDurationMinutes
    ),
    maxReports: positive(settings.maxReports, DEFAULT_SETTINGS.maxReports),
    deleteReportedMessages: settings.deleteReportedMessages !== false,
  };
};

/**
 * A saved change in the form it is applied to cached policies, here and (sent
 * along with the announcement) in other processes
 */
export interface IPolicyChange {
  /** All saved settings after the change: topics and /settings values */
  settings?: Record<string, unknown>;
  /** Id of a whitelist entry that was removed */
  removedEntryId?: number;
}

/**
 * The policy with the topics and values of a saved settings row (all keys,
 * as a write returns them)
 * @example
 * const next = withSavedSettings(policy, saved);
 */
const withSavedSettings = (
  policy: IChatPolicy,
  saved: Record<string, unknown>
): IChatPolicy => ({
  ...policy,
  disabledCategories: parseDisabledCategories(saved),
  settings: parseChatSettings(saved),
});

/**
 * The policy with a saved change applied. Input from another process is
 * checked like stored settings
 * @example
 * const next = applyPolicyChange(policy, { removedEntryId: 7 });
 */
const applyPolicyChange = (
  policy: IChatPolicy,
  change: IPolicyChange
): IChatPolicy => {
  let next = policy;

  if (change.settings && typeof change.settings === "object") {
    next = withSavedSettings(next, change.settings);
  }

  const { removedEntryId } = change;

  if (Number.isSafeInteger(removedEntryId)) {
    next = {
      ...next,
      whitelist: next.whitelist.filter((item) => item.id !== removedEntryId),
    };
  }

  return next;
};

/**
 * Reads a chat's policy. When the database fails, the last known policy is
 * kept (DEFAULT_POLICY without one)
 * @example
 * const policy = await loadPolicy(chatId);
 */
const loadPolicy = async (chatId: number): Promise<IChatPolicy> => {
  const generation = generations.get(chatId) ?? 0;
  const [settings, whitelist] = await Promise.all([
    readGroupSettings(chatId),
    listWhitelist(chatId),
  ]);
  const known = cache.get(chatId)?.policy ?? DEFAULT_POLICY;
  const failed = settings === null || whitelist === null;

  const policy: IChatPolicy = {
    ...(settings ? withSavedSettings(known, settings) : known),
    whitelist: whitelist ?? known.whitelist,
  };

  if ((generations.get(chatId) ?? 0) === generation) {
    cache.set(chatId, {
      policy,
      freshUntil: Date.now() + (failed ? FAILED_READ_RETRY_MS : POLICY_TTL_MS),
      invalidated: false,
    });
  }

  return policy;
};

/**
 * Starts (or joins) a read of the chat's policy; never rejects
 * @example
 * const policy = await refreshPolicy(chatId);
 */
const refreshPolicy = (chatId: number): Promise<IChatPolicy> => {
  // Album timers run outside the one-update-at-a-time loop: share one read
  const inFlight = pending.get(chatId);

  if (inFlight) {
    return inFlight;
  }

  const load: Promise<IChatPolicy> = loadPolicy(chatId)
    .catch((error) => {
      logger.error("Failed to load chat policy", { error, chatId });
      return cache.get(chatId)?.policy ?? DEFAULT_POLICY;
    })
    .finally(() => {
      if (pending.get(chatId) === load) {
        pending.delete(chatId);
      }
    });

  pending.set(chatId, load);

  return load;
};

/**
 * Returns a chat's moderation policy. Waits for the database only for a chat
 * seen for the first time and right after a change; otherwise the cached copy
 * is returned at once and refreshed in the background when old
 * @example
 * const { disabledCategories } = await getChatPolicy(chatId);
 */
export const getChatPolicy = async (chatId: number): Promise<IChatPolicy> => {
  const cached = cache.get(chatId);

  if (!cached || cached.invalidated) {
    return refreshPolicy(chatId);
  }

  if (cached.freshUntil <= Date.now()) {
    void refreshPolicy(chatId);
  }

  return cached.policy;
};

/**
 * Makes the next lookup wait for a fresh read of the chat's policy. The saved
 * change goes into the cached copy, the fallback for a failed read
 * @example
 * invalidateChatPolicy(chatId, { removedEntryId: 7 });
 */
const invalidateChatPolicy = (
  chatId: number,
  change: IPolicyChange = {}
): void => {
  generations.set(chatId, (generations.get(chatId) ?? 0) + 1);
  // A read started before the change must not answer lookups after it
  pending.delete(chatId);

  const cached = cache.get(chatId);

  if (cached) {
    // Without it, a read failing right after the change would bring back the
    // state from before it: a topic switched back on or a removed user would
    // stay as they were for the whole outage
    cached.policy = applyPolicyChange(cached.policy, change);
    cached.invalidated = true;
  }
};

/**
 * Call after this process saved a change to a chat's policy: the next lookup
 * reads it, and other processes are told about it too
 * @example
 * policyChanged(chatId, { settings: saved });
 */
export const policyChanged = (
  chatId: number,
  change: IPolicyChange = {}
): void => {
  invalidateChatPolicy(chatId, change);
  announcePolicyChange(chatId, change);
};

/**
 * Keeps the cached policies in step with changes made by other processes
 * (two overlap during a deploy); without it they catch up within the TTL
 * @example
 * startPolicySync();
 */
export const startPolicySync = (): void => {
  startPolicyEvents({
    onChange: (chatId, change) => invalidateChatPolicy(chatId, change),
    // Changes announced while the listener was disconnected are lost: every
    // cached policy is re-read on its next use (in the background)
    onResync: () => {
      for (const cached of cache.values()) {
        cached.freshUntil = 0;
      }
    },
  });
};

/**
 * Stops listening for other processes' changes (on shutdown)
 * @example
 * await stopPolicySync();
 */
export const stopPolicySync = (): Promise<void> => stopPolicyEvents();

/**
 * Whether verdicts of this topic are acted on in the chat
 * @example
 * if (!(await isCategoryEnabled(chatId, "crypto"))) return;
 */
export const isCategoryEnabled = async (
  chatId: number,
  category: TModeratedCategory
): Promise<boolean> =>
  !(await getChatPolicy(chatId)).disabledCategories.has(category);

/**
 * Whether at least one topic is on in the chat; with none, a verdict could
 * not lead to an action and the AI call can be skipped
 * @example
 * if (!(await hasEnabledCategories(chatId))) return;
 */
export const hasEnabledCategories = async (
  chatId: number
): Promise<boolean> => {
  const { disabledCategories } = await getChatPolicy(chatId);

  return MODERATED_CATEGORIES.some(
    (category) => !disabledCategories.has(category)
  );
};

/**
 * The /settings values of a chat from the cached policy; waits for the
 * database only when the chat's policy is not cached yet or just changed
 * @example
 * const { muteDurationMinutes } = await getChatSettings(chatId);
 */
export const getChatSettings = async (chatId: number): Promise<IChatSettings> =>
  (await getChatPolicy(chatId)).settings;

/**
 * Pins a whitelist entry to the account that just wrote with its username.
 * The cached entry is pinned at once, so the account's next messages match
 * by id; the database write runs in the background and never holds up the
 * update loop, even when the database hangs
 * @example
 * pinWhitelistEntry(chatId, entry, user.id);
 */
const pinWhitelistEntry = (
  chatId: number,
  entry: IWhitelistEntry,
  userId: number
): void => {
  entry.userId = userId;

  runInBackground("pin whitelist entry", async () => {
    const result = await bindWhitelistUser(chatId, entry.username, userId);

    // Database down: the next successful read brings the entry back
    // unpinned, and the account's next message pins it again
    if (!result) {
      return;
    }

    // Removed by an admin in the meantime
    if (result.boundUserId === null) {
      invalidateChatPolicy(chatId, { removedEntryId: entry.id });
      return;
    }

    // Pinned earlier by another process (deploys overlap for a few
    // seconds): that account keeps the entry
    if (result.boundUserId !== userId) {
      entry.userId = result.boundUserId;
      logger.warn("Whitelisted username was pinned to another account", {
        chatId,
        username: entry.username,
        userId,
        boundUserId: result.boundUserId,
      });
      return;
    }

    // Other processes still see the entry unpinned
    announcePolicyChange(chatId);
  });
};

/**
 * Whether the chat's admins exempted this user from moderation. A username
 * entry is pinned to the first account seen with it, so after the username
 * changes hands its new owner is not trusted
 * @example
 * if (await isWhitelisted(chatId, message.from)) return;
 */
export const isWhitelisted = async (
  chatId: number,
  user: Pick<User, "id" | "username">
): Promise<boolean> => {
  const { whitelist } = await getChatPolicy(chatId);
  const username = user.username?.toLowerCase();
  const entry = username
    ? whitelist.find((item) => item.username === username)
    : undefined;

  // First message with this username here. An account already trusted under
  // another name pins it too: otherwise the username's next owner would be
  // the first account seen with it
  if (entry && entry.userId === null) {
    pinWhitelistEntry(chatId, entry, user.id);
    return true;
  }

  if (whitelist.some((item) => item.userId === user.id)) {
    return true;
  }

  if (entry) {
    logger.warn("Whitelisted username is used by another account, moderating", {
      chatId,
      username,
      userId: user.id,
      boundUserId: entry.userId,
    });
  }

  return false;
};
