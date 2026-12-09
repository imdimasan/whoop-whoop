import { logger } from "../utils/logger.js";

// Updates are handled one at a time, so work that may wait on a slow or hung
// database (records, reports, stats) runs beside the loop instead of in it.
// Shutdown waits for it before the database pool is closed
const pending = new Set<Promise<void>>();

// Last task of each queue: tasks sharing a queue run one after another
const queues = new Map<string, Promise<void>>();

/**
 * Starts work without waiting for it; a failure is logged, never thrown.
 * Work with the same queue key runs in order, one at a time (e.g. reports of
 * one chat, which count each other)
 * @example
 * runInBackground("record ban", () => recordModerationAction(...));
 */
export const runInBackground = (
  label: string,
  work: () => Promise<unknown>,
  queue?: string
): void => {
  const previous = (queue && queues.get(queue)) || Promise.resolve();
  const task: Promise<void> = previous
    .then(work)
    .then(
      () => undefined,
      (error) => {
        logger.error("Background task failed", { label, error });
      }
    )
    .finally(() => {
      pending.delete(task);

      if (queue && queues.get(queue) === task) {
        queues.delete(queue);
      }
    });

  pending.add(task);

  if (queue) {
    queues.set(queue, task);
  }
};

/**
 * Waits until background work is done (including work it starts), at most
 * timeoutMs; call on shutdown before closing the database
 * @example
 * await drainBackgroundTasks(10000);
 */
export const drainBackgroundTasks = async (
  timeoutMs: number
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;

  while (pending.size) {
    const left = deadline - Date.now();

    if (left <= 0) {
      logger.warn("Background tasks still running at shutdown", {
        count: pending.size,
      });
      return;
    }

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, left);
    });

    await Promise.race([Promise.allSettled([...pending]), timeout]);
    clearTimeout(timer);
  }
};
