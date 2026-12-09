import { randomUUID } from "crypto";
import { Client, Notification } from "pg";
import pool, { connectionOptions } from "../database/connection.js";
import { runInBackground } from "../helpers/background-tasks.js";
import { logger } from "../utils/logger.js";
import type { IPolicyChange } from "./chat-policy.js";

// Every process caches chat policies; a change saved by one process (two run
// side by side during a deploy, more with replicas) is announced to the others
// through Postgres LISTEN/NOTIFY
const CHANNEL = "chat_policy_changed";

// Lets a process skip its own announcements
const PROCESS_ID = randomUUID();

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;

// A connection that died silently (no FIN, e.g. a network partition) is only
// noticed when it is used
const HEALTH_CHECK_MS = 60000;

// Closing a connection to a hung server waits for an answer that never comes
const CLOSE_TIMEOUT_MS = 2000;

// NOTIFY payloads must stay under 8000 bytes; a change that does not fit is
// announced without it (the other process then simply re-reads)
const MAX_PAYLOAD_BYTES = 7000;

/**
 * What the listener reports to the policy cache
 */
export interface IPolicyEventHandlers {
  /** Another process changed this chat's policy */
  onChange: (chatId: number, change: IPolicyChange) => void;
  /** Announcements may have been missed while disconnected */
  onResync: () => void;
}

let handlers: IPolicyEventHandlers | null = null;
let listener: Client | null = null;
let running = false;
let failures = 0;
let reconnectTimer: NodeJS.Timeout | undefined;
let healthTimer: NodeJS.Timeout | undefined;

/**
 * Tells other processes that a chat's policy changed, with the change itself
 * so they can apply it even if their re-read fails. Best effort: if it is
 * lost they still re-read the policy within the cache TTL
 * @example
 * announcePolicyChange(-1001, { removedEntryId: 7 });
 */
export const announcePolicyChange = (
  chatId: number,
  change: IPolicyChange = {}
): void => {
  let payload = JSON.stringify({ chatId, origin: PROCESS_ID, change });

  if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) {
    payload = JSON.stringify({ chatId, origin: PROCESS_ID, change: {} });
  }

  runInBackground("announce policy change", () =>
    pool.query("SELECT pg_notify($1, $2)", [CHANNEL, payload])
  );
};

/**
 * Passes another process's announcement to the handlers
 * @example
 * client.on("notification", handleNotification);
 */
const handleNotification = (notification: Notification): void => {
  if (notification.channel !== CHANNEL || !notification.payload) {
    return;
  }

  try {
    const { chatId, origin, change } = JSON.parse(notification.payload);

    if (origin === PROCESS_ID || !Number.isSafeInteger(chatId)) {
      return;
    }

    handlers?.onChange(
      chatId,
      change && typeof change === "object" ? change : {}
    );
  } catch {
    logger.warn("Unreadable policy change announcement", {
      payload: notification.payload.slice(0, 100),
    });
  }
};

/**
 * Closes a connection, giving up after CLOSE_TIMEOUT_MS
 * @example
 * await closeQuietly(client);
 */
const closeQuietly = async (client: Client): Promise<void> => {
  client.removeAllListeners("notification");

  let timer: NodeJS.Timeout | undefined;

  await Promise.race([
    client.end().catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
};

/**
 * Closes the current listener connection, if any
 * @example
 * await dropListener();
 */
const dropListener = async (): Promise<void> => {
  const current = listener;

  listener = null;
  clearInterval(healthTimer);
  healthTimer = undefined;

  if (current) {
    await closeQuietly(current);
  }
};

/**
 * Tries to listen again after a delay that grows with each failure
 * @example
 * scheduleReconnect();
 */
const scheduleReconnect = (): void => {
  if (!running || reconnectTimer) {
    return;
  }

  const delay = Math.min(RECONNECT_BASE_MS * 2 ** failures, RECONNECT_MAX_MS);

  failures += 1;
  // unref: a pending reconnect must not keep the process alive on shutdown
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    void listen();
  }, delay);
  reconnectTimer.unref();
};

/**
 * Drops a broken listener connection and schedules a new one
 * @example
 * onListenerLost(client, error);
 */
const onListenerLost = (client: Client, error?: Error): void => {
  if (listener !== client) {
    return;
  }

  logger.warn("Policy change listener disconnected", {
    error: error?.message,
  });
  void dropListener();
  scheduleReconnect();
};

/**
 * Opens a dedicated connection and LISTENs on the channel
 * @example
 * await listen();
 */
const listen = async (): Promise<void> => {
  if (!running || listener) {
    return;
  }

  const client = new Client({ ...connectionOptions, keepAlive: true });

  // pg emits "error" for a broken connection; without a handler it would
  // crash the process
  client.on("error", (error) => onListenerLost(client, error));
  client.on("end", () => onListenerLost(client));
  client.on("notification", handleNotification);

  try {
    await client.connect();
    await client.query(`LISTEN ${CHANNEL}`);
  } catch (error) {
    logger.warn("Could not listen for policy changes, retrying", {
      error: error instanceof Error ? error.message : String(error),
      failures,
    });
    await closeQuietly(client);
    scheduleReconnect();
    return;
  }

  if (!running) {
    await closeQuietly(client);
    return;
  }

  listener = client;
  failures = 0;

  healthTimer = setInterval(() => {
    client
      .query("SELECT 1")
      .catch((error: Error) => onListenerLost(client, error));
  }, HEALTH_CHECK_MS);
  healthTimer.unref();

  logger.info("Listening for policy changes of other processes");

  // Policies cached before this LISTEN (after a reconnect, or while the first
  // connect was slow or failing) may have missed announcements
  handlers?.onResync();
};

/**
 * Starts listening for other processes' policy changes; reconnects by itself
 * @example
 * startPolicyEvents({ onChange: invalidate, onResync: markStale });
 */
export const startPolicyEvents = (next: IPolicyEventHandlers): void => {
  handlers = next;

  if (running) {
    return;
  }

  running = true;
  void listen();
};

/**
 * Stops listening and closes the connection (on shutdown)
 * @example
 * await stopPolicyEvents();
 */
export const stopPolicyEvents = async (): Promise<void> => {
  running = false;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  await dropListener();
};
