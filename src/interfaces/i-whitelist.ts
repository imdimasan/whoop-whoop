/**
 * A user whose messages a group's admins exempted from moderation
 */
export interface IWhitelistEntry {
  id: number;
  /** Lowercase, without "@" */
  username: string;
  /** Account first seen with this username; null until it writes in the group */
  userId: number | null;
}
