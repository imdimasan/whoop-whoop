/**
 * Escapes text for Telegram's HTML parse mode: names and admin input must not
 * break the markup (Telegram rejects the whole message then)
 * @example
 * escapeHtml("<b>Bob & Co</b>"); // "&lt;b&gt;Bob &amp; Co&lt;/b&gt;"
 */
const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export default escapeHtml;
