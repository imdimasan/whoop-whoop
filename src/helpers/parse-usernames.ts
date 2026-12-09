// A Telegram username (4–32 characters, starts with a letter; 4-letter ones
// are collectible) written as "@name" or a t.me link. A bare word is not
// taken: an admin's answer may contain ordinary Latin words («HR из Wolt»),
// and each wrongly added name would exempt whoever holds it
const USERNAME_TOKEN =
  /^(?:@|(?:https?:\/\/)?(?:t|telegram)\.me\/)([a-z][a-z0-9_]{2,30}[a-z0-9])\/?$/i;

// Punctuation people put around names in a list, including the typographic
// quotes and ellipsis that phones substitute
const WRAPPING_PUNCTUATION = /^[«"'(“‘„[]+|[»"').!?:…”’\]]+$/g;

/**
 * Picks Telegram usernames out of free text (lowercase, without "@");
 * tokens that are not usernames are returned as invalid
 * @example
 * parseUsernames("@Shop_Team, t.me/hr_team из Wolt"); // { usernames: ["shop_team", "hr_team"], invalid: ["из", "Wolt"] }
 */
const parseUsernames = (
  text: string
): { usernames: string[]; invalid: string[] } => {
  const usernames = new Set<string>();
  const invalid: string[] = [];

  text
    .split(/[\s,;]+/)
    .map((token) => token.replace(WRAPPING_PUNCTUATION, ""))
    .filter(Boolean)
    .forEach((token) => {
      const match = token.match(USERNAME_TOKEN);

      if (match) {
        usernames.add(match[1].toLowerCase());
      } else {
        invalid.push(token);
      }
    });

  return { usernames: [...usernames], invalid };
};

export default parseUsernames;
