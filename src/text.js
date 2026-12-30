// Formatting helpers shared by the scanners and the reports.

export const cents = (amount) => Math.round(amount * 100) / 100;
export const dollars = (amount) => `$${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const integer = (n) => Math.round(n).toLocaleString("en-US");
export const plural = (n, noun) => `${integer(n)} ${noun}${n === 1 ? "" : "s"}`;

/**
 * Quotes a value that comes from the user's files (path, session, model or variable name).
 * Control characters, backticks and pipes are removed, so such a value can neither send escape codes
 * to a terminal nor inject links, mentions or table cells into a pull request comment.
 */
export function code(value, { keepEnd = false } = {}) {
  const safe = String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`|]/gu, "?") || "?";
  const short = safe.length <= 80 ? safe : keepEnd ? `…${safe.slice(-79)}` : `${safe.slice(0, 79)}…`;
  return `\`${short}\``;
}

export const withoutTicks = (text) => text.replaceAll("`", "");
