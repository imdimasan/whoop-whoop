/**
 * Categories the classifier may return; the response schema is built from
 * this list, so a category added here becomes valid output right away
 */
export const CONTENT_TYPES = [
  "drugs",
  "jobs",
  "gambling",
  "tickets",
  "financial",
  "scam",
  "crypto",
  "default",
] as const;

export type TContentType = (typeof CONTENT_TYPES)[number];

/**
 * Categories that lead to an action; admins can switch each one off per group
 */
export type TModeratedCategory = Exclude<TContentType, "default">;

export const MODERATED_CATEGORIES: readonly TModeratedCategory[] =
  CONTENT_TYPES.filter(
    (type): type is TModeratedCategory => type !== "default"
  );

/**
 * Narrows an arbitrary value (callback data, a stored setting) to a moderated category
 * @example
 * isModeratedCategory("crypto"); // true
 */
export const isModeratedCategory = (
  value: unknown
): value is TModeratedCategory =>
  typeof value === "string" &&
  (MODERATED_CATEGORIES as readonly string[]).includes(value);

/**
 * Order in which the classification rules apply the categories (see
 * "Disambiguation rules" in the prompt). When a post fits several and its
 * category is switched off in a group, the next one that is on acts.
 * A Record, so a new category does not compile without a rank
 */
export const CATEGORY_RANK: Record<TModeratedCategory, number> = {
  drugs: 1,
  gambling: 2,
  jobs: 3,
  tickets: 4,
  scam: 5,
  crypto: 6,
  financial: 7,
};
