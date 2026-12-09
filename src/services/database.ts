import pool from "../database/connection.js";
import { logger } from "../utils/logger.js";
import { TModeratedCategory } from "../interfaces/i-content.js";
import { IWhitelistEntry } from "../interfaces/i-whitelist.js";

export interface MessageReport {
  id: number;
  message_id: number;
  chat_id: number;
  target_user_id: number;
  reporter_user_id: number;
  reported_at: Date;
}

export interface GroupSettings {
  chat_id: number;
  settings: Record<string, any>;
}

export interface BlockedMember {
  id: number;
  group_id: number;
  user_id: number;
  action_type: "ban" | "mute" | "delete";
  reason: string | null;
  message_content: string | null;
  duration_minutes: number | null;
  blocked_at: Date;
  blocked_by: string;
}

/**
 * Initialize database tables
 * @example
 * await initializeTables();
 */
export const initializeTables = async (): Promise<void> => {
  try {
    // Create message_reports table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS message_reports (
        id SERIAL PRIMARY KEY,
        message_id BIGINT NOT NULL,
        chat_id BIGINT NOT NULL,
        target_user_id BIGINT NOT NULL,
        reporter_user_id BIGINT NOT NULL,
        reported_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(message_id, reporter_user_id)
      )
    `);

    // Create group_settings table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS group_settings (
        chat_id BIGINT PRIMARY KEY,
        settings JSONB NOT NULL DEFAULT '{}',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Create blocked_members table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS blocked_members (
        id SERIAL PRIMARY KEY,
        group_id BIGINT NOT NULL,
        user_id BIGINT NOT NULL,
        action_type VARCHAR(20) NOT NULL, -- 'ban', 'mute', 'delete'
        reason TEXT,
        message_content TEXT,
        duration_minutes INTEGER, -- NULL for permanent bans, number for mutes
        blocked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        blocked_by VARCHAR(50) DEFAULT 'bot' -- 'bot', 'admin', 'community_reports'
      )
    `);

    // Create whitelisted_users table (users exempted from moderation per group)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS whitelisted_users (
        id SERIAL PRIMARY KEY,
        chat_id BIGINT NOT NULL,
        username VARCHAR(32) NOT NULL, -- lowercase, without "@"
        user_id BIGINT, -- account first seen with this username, NULL until then
        added_by BIGINT NOT NULL,
        added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (chat_id, username)
      )
    `);

    // Create indexes
    await pool.query(
      `CREATE INDEX IF NOT EXISTS idx_message_reports_message_id ON message_reports(message_id)`
    );
    await pool.query(
      `CREATE INDEX IF NOT EXISTS idx_message_reports_chat_id ON message_reports(chat_id)`
    );
    await pool.query(
      `CREATE INDEX IF NOT EXISTS idx_blocked_members_group_id ON blocked_members(group_id)`
    );
    await pool.query(
      `CREATE INDEX IF NOT EXISTS idx_blocked_members_user_id ON blocked_members(user_id)`
    );
    await pool.query(
      `CREATE INDEX IF NOT EXISTS idx_blocked_members_action_type ON blocked_members(action_type)`
    );
    await pool.query(
      `CREATE INDEX IF NOT EXISTS idx_message_reports_target_user ON message_reports(target_user_id)`
    );

    logger.info("Database tables initialized successfully");
  } catch (error) {
    logger.error("Failed to initialize database tables", { error });
    throw error;
  }
};

const DB_INIT_RETRY_BASE_MS = 2000;
const DB_INIT_RETRY_MAX_MS = 60000;

/**
 * Initialize database tables, retrying in background with exponential backoff
 * while the database is unreachable. Never throws: moderation itself does not
 * need the database, so a database outage must not keep the bot from starting.
 * @example
 * await initializeTablesWithRetry();
 */
export const initializeTablesWithRetry = async (
  attempt: number = 1
): Promise<void> => {
  try {
    await initializeTables();

    if (attempt > 1) {
      logger.info("Database connection restored", { attempt });
    }
  } catch {
    // The cause is already logged by initializeTables
    const delayMs = Math.min(
      DB_INIT_RETRY_BASE_MS * 2 ** (attempt - 1),
      DB_INIT_RETRY_MAX_MS
    );

    logger.error(
      "Database is unavailable: settings, reports and moderation history are disabled until it is back",
      { attempt, retryInSeconds: delayMs / 1000 }
    );

    // unref: a pending retry must not keep the process alive on shutdown
    setTimeout(() => {
      void initializeTablesWithRetry(attempt + 1);
    }, delayMs).unref();
  }
};

/**
 * Close all database connections (call once on shutdown)
 * @example
 * await closeDatabase();
 */
export const closeDatabase = async (): Promise<void> => {
  try {
    await pool.end();
  } catch (error) {
    logger.error("Failed to close database pool", { error });
  }
};

/**
 * Add a report for a specific message
 * @example
 * const result = await addReport(123, -1001, 456, 789);
 */
export const addReport = async (
  messageId: number,
  chatId: number,
  targetUserId: number,
  reporterUserId: number
): Promise<{
  success: boolean;
  reportCount: number;
  alreadyReported: boolean;
}> => {
  try {
    // Try to insert report (will fail if already exists due to UNIQUE constraint)
    const insertResult = await pool.query(
      `INSERT INTO message_reports (message_id, chat_id, target_user_id, reporter_user_id) 
       VALUES ($1, $2, $3, $4) 
       ON CONFLICT (message_id, reporter_user_id) DO NOTHING 
       RETURNING id`,
      [messageId, chatId, targetUserId, reporterUserId]
    );

    const alreadyReported = insertResult.rows.length === 0;

    // Get total report count for this specific message
    const countResult = await pool.query(
      `SELECT COUNT(*) as count FROM message_reports WHERE message_id = $1`,
      [messageId]
    );

    const reportCount = parseInt(countResult.rows[0].count);

    logger.info("Report processed", {
      messageId,
      chatId,
      targetUserId,
      reporterUserId,
      reportCount,
      alreadyReported,
    });

    return { success: true, reportCount, alreadyReported };
  } catch (error) {
    logger.error("Database error adding report", {
      error,
      messageId,
      targetUserId,
      reporterUserId,
    });
    return { success: false, reportCount: 0, alreadyReported: false };
  }
};

/**
 * Reads group settings; null when the database failed, so callers can tell
 * "nothing configured" from "unknown"
 * @example
 * const settings = await readGroupSettings(-1001);
 */
export const readGroupSettings = async (
  chatId: number
): Promise<Record<string, any> | null> => {
  try {
    const result = await pool.query(
      `SELECT settings FROM group_settings WHERE chat_id = $1`,
      [chatId]
    );

    return result.rows[0]?.settings || {};
  } catch (error) {
    logger.error("Database error getting group settings", { error, chatId });
    return null;
  }
};

/**
 * Get group settings (defaults when the database failed)
 * @example
 * const settings = await getGroupSettings(-1001);
 */
export const getGroupSettings = async (
  chatId: number
): Promise<Record<string, any>> => (await readGroupSettings(chatId)) ?? {};

/**
 * Saves the given settings keys and keeps all others. The merge happens in
 * the statement itself, so two admins changing different settings at the
 * same time cannot overwrite each other
 * @example
 * await updateGroupSettings(-1001, { maxReports: 8 });
 */
export const updateGroupSettings = async (
  chatId: number,
  patch: Record<string, unknown>
): Promise<boolean> => {
  try {
    await pool.query(
      `INSERT INTO group_settings (chat_id, settings, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (chat_id)
       DO UPDATE SET settings = group_settings.settings || EXCLUDED.settings, updated_at = NOW()`,
      [chatId, JSON.stringify(patch)]
    );

    logger.info("Group settings updated", { chatId, settings: patch });
    return true;
  } catch (error) {
    logger.error("Database error updating group settings", { error, chatId });
    return false;
  }
};

// The stored list of switched-off topics, or an empty list when there is none
const DISABLED_CATEGORIES_SQL = `(CASE WHEN jsonb_typeof(gs.settings->'disabledCategories') = 'array' THEN gs.settings->'disabledCategories' ELSE '[]'::jsonb END)`;

/**
 * Switches a moderation topic on or off for a group in one statement, so two
 * admins switching topics at the same time cannot undo each other. Returns
 * the saved settings, or null when the database failed
 * @example
 * const settings = await setCategoryEnabled(-1001, "crypto", false);
 */
export const setCategoryEnabled = async (
  chatId: number,
  category: TModeratedCategory,
  enabled: boolean
): Promise<Record<string, any> | null> => {
  try {
    const result = await pool.query(
      `INSERT INTO group_settings AS gs (chat_id, settings, updated_at)
       VALUES (
         $1,
         jsonb_build_object(
           'disabledCategories',
           CASE WHEN $3::boolean THEN '[]'::jsonb ELSE jsonb_build_array($2::text) END
         ),
         NOW()
       )
       ON CONFLICT (chat_id) DO UPDATE SET
         settings = jsonb_set(
           gs.settings,
           '{disabledCategories}',
           CASE
             WHEN $3::boolean THEN ${DISABLED_CATEGORIES_SQL} - $2::text
             WHEN ${DISABLED_CATEGORIES_SQL} ? $2::text THEN ${DISABLED_CATEGORIES_SQL}
             ELSE ${DISABLED_CATEGORIES_SQL} || jsonb_build_array($2::text)
           END
         ),
         updated_at = NOW()
       RETURNING settings`,
      [chatId, category, enabled]
    );

    logger.info("Moderation topic switched", { chatId, category, enabled });
    return result.rows[0]?.settings ?? null;
  } catch (error) {
    logger.error("Database error switching moderation topic", {
      error,
      chatId,
      category,
    });
    return null;
  }
};

/**
 * Maps a whitelisted_users row; BIGINT columns arrive as strings, and
 * Telegram user ids fit a JS number
 * @example
 * const entry = toWhitelistEntry({ id: 1, username: "hr_team", user_id: null });
 */
const toWhitelistEntry = (row: {
  id: number;
  username: string;
  user_id: string | null;
}): IWhitelistEntry => ({
  id: row.id,
  username: row.username,
  userId: row.user_id === null ? null : Number(row.user_id),
});

/**
 * Whitelisted users of a group, oldest first; null when the database failed
 * @example
 * const entries = await listWhitelist(-1001);
 */
export const listWhitelist = async (
  chatId: number
): Promise<IWhitelistEntry[] | null> => {
  try {
    const result = await pool.query(
      `SELECT id, username, user_id FROM whitelisted_users WHERE chat_id = $1 ORDER BY id`,
      [chatId]
    );

    return result.rows.map(toWhitelistEntry);
  } catch (error) {
    logger.error("Database error getting whitelist", { error, chatId });
    return null;
  }
};

/**
 * Adds usernames (lowercase, without "@") to a group's whitelist while it has
 * room. The limit is a soft one: two admins adding at the same moment may
 * pass it by a few entries. Null when the database failed
 * @example
 * const result = await addWhitelistUsernames(-1001, ["hr_team"], 123, 50);
 */
export const addWhitelistUsernames = async (
  chatId: number,
  usernames: string[],
  addedBy: number,
  limit: number
): Promise<{
  added: string[];
  existing: string[];
  overLimit: string[];
} | null> => {
  try {
    const current = await pool.query(
      `SELECT username FROM whitelisted_users WHERE chat_id = $1`,
      [chatId]
    );
    const known = new Set<string>(current.rows.map((row) => row.username));
    const fresh = [...new Set(usernames)].filter((name) => !known.has(name));
    const room = Math.max(0, limit - known.size);
    const toInsert = fresh.slice(0, room);

    const added: string[] = [];

    if (toInsert.length) {
      const inserted = await pool.query(
        `INSERT INTO whitelisted_users (chat_id, username, added_by)
         SELECT $1, username, $3 FROM unnest($2::text[]) AS username
         ON CONFLICT (chat_id, username) DO NOTHING
         RETURNING username`,
        [chatId, toInsert, addedBy]
      );

      added.push(...inserted.rows.map((row) => String(row.username)));
    }

    logger.info("Whitelist updated", { chatId, added, addedBy });

    return {
      added,
      // Includes names another admin added between the two statements
      existing: usernames.filter(
        (name) =>
          known.has(name) || (toInsert.includes(name) && !added.includes(name))
      ),
      overLimit: fresh.slice(room),
    };
  } catch (error) {
    logger.error("Database error adding to whitelist", { error, chatId });
    return null;
  }
};

/**
 * Removes one whitelist entry of a group. `removed` is null when the entry
 * was already gone; the whole result is null when the database failed
 * @example
 * const result = await removeWhitelistEntry(-1001, 7);
 */
export const removeWhitelistEntry = async (
  chatId: number,
  entryId: number
): Promise<{ removed: IWhitelistEntry | null } | null> => {
  try {
    // Scoped by chat: an entry id alone must never reach another group's list
    const result = await pool.query(
      `DELETE FROM whitelisted_users WHERE chat_id = $1 AND id = $2
       RETURNING id, username, user_id`,
      [chatId, entryId]
    );
    const removed = result.rows[0] ? toWhitelistEntry(result.rows[0]) : null;

    logger.info("Whitelist entry removed", {
      chatId,
      entryId,
      found: !!removed,
    });
    return { removed };
  } catch (error) {
    logger.error("Database error removing from whitelist", {
      error,
      chatId,
      entryId,
    });
    return null;
  }
};

/**
 * Pins a whitelisted username to the account first seen with it, so whoever
 * gets the username later is not trusted. Returns the account the entry is
 * bound to now (an earlier binding wins), boundUserId null when the entry is
 * gone, or null when the database failed
 * @example
 * const result = await bindWhitelistUser(-1001, "hr_team", 123);
 */
export const bindWhitelistUser = async (
  chatId: number,
  username: string,
  userId: number
): Promise<{ boundUserId: number | null } | null> => {
  try {
    const result = await pool.query(
      `UPDATE whitelisted_users SET user_id = COALESCE(user_id, $3)
       WHERE chat_id = $1 AND username = $2
       RETURNING user_id`,
      [chatId, username, userId]
    );
    const row = result.rows[0];
    const boundUserId = row ? Number(row.user_id) : null;

    if (boundUserId === userId) {
      logger.info("Whitelisted username bound to account", {
        chatId,
        username,
        userId,
      });
    }

    return { boundUserId };
  } catch (error) {
    logger.error("Database error binding whitelisted user", {
      error,
      chatId,
      username,
    });
    return null;
  }
};

/**
 * Get report statistics for a message
 * @example
 * const stats = await getMessageReportStats(123);
 */
export const getMessageReportStats = async (
  messageId: number
): Promise<{
  reportCount: number;
  reporters: number[];
}> => {
  try {
    const result = await pool.query(
      `SELECT COUNT(*) as count, array_agg(reporter_user_id) as reporters 
       FROM message_reports WHERE message_id = $1`,
      [messageId]
    );

    const row = result.rows[0];
    return {
      reportCount: parseInt(row.count) || 0,
      reporters: row.reporters || [],
    };
  } catch (error) {
    logger.error("Database error getting message report stats", {
      error,
      messageId,
    });
    return { reportCount: 0, reporters: [] };
  }
};

/**
 * Record a moderation action (ban, mute, delete)
 * @example
 * await recordModerationAction(-1001, 123, 'ban', 'Drug dealer', 'продам травку', null, 'bot');
 */
export const recordModerationAction = async (
  groupId: number,
  userId: number,
  actionType: "ban" | "mute" | "delete",
  reason: string | null,
  messageContent: string | null,
  durationMinutes: number | null = null,
  blockedBy: string = "bot"
): Promise<boolean> => {
  try {
    await pool.query(
      `INSERT INTO blocked_members 
       (group_id, user_id, action_type, reason, message_content, duration_minutes, blocked_by) 
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        groupId,
        userId,
        actionType,
        reason,
        messageContent,
        durationMinutes,
        blockedBy,
      ]
    );

    logger.info("Moderation action recorded", {
      groupId,
      userId,
      actionType,
      reason,
      messageLength: messageContent?.length || 0,
      durationMinutes,
      blockedBy,
    });

    return true;
  } catch (error) {
    logger.error("Database error recording moderation action", {
      error,
      groupId,
      userId,
      actionType,
    });
    return false;
  }
};

/**
 * Get moderation statistics for a group
 * @example
 * const stats = await getModerationStats(-1001);
 */
export const getModerationStats = async (
  groupId: number
): Promise<{
  totalActions: number;
  bans: number;
  mutes: number;
  deletes: number;
  last24h: number;
  topReasons: Array<{ reason: string; count: number }>;
}> => {
  try {
    // Get total counts by action type
    const actionCounts = await pool.query(
      `SELECT action_type, COUNT(*) as count 
       FROM blocked_members 
       WHERE group_id = $1 
       GROUP BY action_type`,
      [groupId]
    );

    // Get actions in last 24 hours
    const recent = await pool.query(
      `SELECT COUNT(*) as count 
       FROM blocked_members 
       WHERE group_id = $1 AND blocked_at > NOW() - INTERVAL '24 hours'`,
      [groupId]
    );

    // Get top reasons
    const topReasons = await pool.query(
      `SELECT reason, COUNT(*) as count 
       FROM blocked_members 
       WHERE group_id = $1 AND reason IS NOT NULL 
       GROUP BY reason 
       ORDER BY count DESC 
       LIMIT 5`,
      [groupId]
    );

    const counts = { bans: 0, mutes: 0, deletes: 0 };
    actionCounts.rows.forEach((row) => {
      if (row.action_type === "ban") counts.bans = parseInt(row.count);
      else if (row.action_type === "mute") counts.mutes = parseInt(row.count);
      else if (row.action_type === "delete")
        counts.deletes = parseInt(row.count);
    });

    return {
      totalActions: counts.bans + counts.mutes + counts.deletes,
      bans: counts.bans,
      mutes: counts.mutes,
      deletes: counts.deletes,
      last24h: parseInt(recent.rows[0]?.count || "0"),
      topReasons: topReasons.rows.map((row) => ({
        reason: row.reason,
        count: parseInt(row.count),
      })),
    };
  } catch (error) {
    logger.error("Database error getting moderation stats", { error, groupId });
    return {
      totalActions: 0,
      bans: 0,
      mutes: 0,
      deletes: 0,
      last24h: 0,
      topReasons: [],
    };
  }
};

/**
 * Get user's moderation history
 * @example
 * const history = await getUserModerationHistory(-1001, 123);
 */
export const getUserModerationHistory = async (
  groupId: number,
  userId: number
): Promise<BlockedMember[]> => {
  try {
    const result = await pool.query(
      `SELECT * FROM blocked_members 
       WHERE group_id = $1 AND user_id = $2 
       ORDER BY blocked_at DESC`,
      [groupId, userId]
    );

    return result.rows;
  } catch (error) {
    logger.error("Database error getting user moderation history", {
      error,
      groupId,
      userId,
    });
    return [];
  }
};
