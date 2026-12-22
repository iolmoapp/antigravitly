const GMAIL_DOMAIN_PATTERN = /^([^@]+)@(?:gmail|googlemail)\.com$/;

/**
 * Normalizes a Google account email for identity matching.
 * For @gmail.com and @googlemail.com addresses, dots and +tags in the local
 * part are ignored because Google treats them as the same mailbox.
 */
export function canonicalizeGoogleEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  const match = GMAIL_DOMAIN_PATTERN.exec(normalized);
  if (!match) return normalized;
  const localWithoutTag = match[1].split("+", 1)[0];
  const canonicalLocal = localWithoutTag.replace(/\./g, "");
  return canonicalLocal ? `${canonicalLocal}@gmail.com` : normalized;
}

export function googleEmailsMatch(left: string, right: string): boolean {
  if (!left.trim() || !right.trim()) return false;
  return canonicalizeGoogleEmail(left) === canonicalizeGoogleEmail(right);
}

export function defaultAccountLabel(email: string): string {
  const trimmed = email.trim();
  const atIndex = trimmed.indexOf("@");
  const base = atIndex > 0 ? trimmed.slice(0, atIndex) : trimmed;
  return (base || "Gemini Account").slice(0, 60);
}
