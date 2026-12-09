import { TModerationAction } from "./i-actions.js";
import { TContentType } from "./i-content.js";

/**
 * Moderation result from OpenAI
 */
export interface IModerationResult {
  shouldModerate: boolean;
  reason?: string;
  severity: "low" | "medium" | "high";
  suggestedAction: TModerationAction;
  confidence: number;
  /** The verdict's category; absent when there is no verdict */
  category?: TContentType;
  /**
   * Results for the other categories the post fits by itself, in rule order:
   * the first one switched on acts when the admins switched category off
   */
  alternatives?: IModerationResult[];
}
