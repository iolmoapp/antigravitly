export type AntigravitlyErrorCode =
  | "GEM_NOT_FOUND"
  | "GEM_INVALID_PATH"
  | "AGY_NOT_INSTALLED"
  | "KEYCHAIN_DENIED"
  | "APP_BOUND_ENCRYPTION"
  | "BROWSER_COOKIE_BLOCKED"
  | "BROWSER_PROFILE_MISMATCH"
  | "NO_SIGNED_IN_ACCOUNTS"
  | "INVALID_CURL_OR_COOKIE"
  | "SESSION_EXPIRED"
  | "SLOT_MISMATCH"
  | "EMAIL_MISMATCH"
  | "RATE_LIMITED"
  | "NETWORK_ERROR"
  | "TIMEOUT"
  | "USAGE_UNAVAILABLE"
  | "ACCOUNT_BUSY"
  | "ACCOUNT_NOT_FOUND"
  | "PROMPT_REJECTED"
  | "UPSTREAM_ERROR";

export class AntigravitlyError extends Error {
  readonly code: AntigravitlyErrorCode;

  constructor(code: AntigravitlyErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AntigravitlyError";
    this.code = code;
  }
}

export function isAntigravitlyError(error: unknown): error is AntigravitlyError {
  return error instanceof AntigravitlyError;
}

/**
 * Translates raw gem runtime errors, Node errno errors, and upstream status text
 * into clear, actionable English diagnostics with zero raw localized leaks.
 */
export function mapDiagnosticError(
  rawText: string,
  context: {
    platform?: NodeJS.Platform;
    httpStatus?: number | string;
    timedOut?: boolean;
    errnoCode?: string;
    fallback?: string;
  } = {},
): AntigravitlyError {
  const combined = rawText.trim();
  const lower = combined.toLowerCase();
  const statusNum =
    typeof context.httpStatus === "number"
      ? context.httpStatus
      : typeof context.httpStatus === "string" && /^\d+$/.test(context.httpStatus)
        ? Number(context.httpStatus)
        : undefined;

  if (context.errnoCode === "ENOENT" || context.errnoCode === "EACCES") {
    return new AntigravitlyError(
      "GEM_NOT_FOUND",
      "Could not find or run the gem runtime on the Paseo daemon host.",
    );
  }

  if (
    context.timedOut ||
    context.errnoCode === "ETIMEDOUT" ||
    context.errnoCode === "ABORT_ERR" ||
    /\btimed?\s*out\b|timeout|exceeded.*deadline/i.test(combined)
  ) {
    return new AntigravitlyError(
      "TIMEOUT",
      "The request to Gemini Web timed out. Check your connection and try again, or switch to a faster model.",
    );
  }

  if (
    statusNum === 429 ||
    /\b429\b|too many requests|rate limit|quota exceeded|resource_exhausted/i.test(combined)
  ) {
    return new AntigravitlyError(
      "RATE_LIMITED",
      "Gemini Web temporarily rate-limited this account (HTTP 429). Wait a few minutes or switch to another connected account.",
    );
  }

  if (
    /user canceled|errsecauthfailed|interaction is not allowed|keychain|钥匙串|safe storage|secitemcopymatching/i.test(
      combined,
    )
  ) {
    return new AntigravitlyError(
      "KEYCHAIN_DENIED",
      "macOS Keychain access was denied or canceled while reading browser encryption keys. Retry and choose Allow (or Always Allow), or use Import via Copy as cURL.",
    );
  }

  if (
    /app-bound|v20|dpapi|os_crypt|windows.*cookie|仅支持 macos 与 linux/i.test(combined) ||
    (context.platform === "win32" && /cookie|decrypt|chrome/i.test(combined))
  ) {
    return new AntigravitlyError(
      "APP_BOUND_ENCRYPTION",
      "Automatic browser cookie decryption is blocked on Windows (Chrome v127+ App-Bound Encryption). Use Import via Copy as cURL below instead.",
    );
  }

  if (
    /secret-tool|gnome-keyring|kwallet|decrypt|cookies db|cookies database|未找到.*cookies|读取.*cookie.*失败|扫描本地浏览器/i.test(
      combined,
    )
  ) {
    return new AntigravitlyError(
      "BROWSER_COOKIE_BLOCKED",
      "Could not read or decrypt Google cookies from this browser profile. Confirm you are signed in to gemini.google.com in that profile, or use Import via Copy as cURL.",
    );
  }

  if (
    statusNum === 401 ||
    statusNum === 403 ||
    /\b1061\b|snlm0e|logged out|unauthenticated|session expired|accounts\.google\.com|未处于有效.*登录|登录态.*失效/i.test(
      combined,
    )
  ) {
    return new AntigravitlyError(
      "SESSION_EXPIRED",
      "This Gemini Web session expired or was rejected by Google. Click Reconnect on the account card to refresh your sign-in.",
    );
  }

  if (
    /missing.*(__secure-1psid|sapisid)|缺少.*(__secure-1psid|sapisid)|no valid.*cookie|invalid cookie|parse.*cookie/i.test(
      combined,
    )
  ) {
    return new AntigravitlyError(
      "INVALID_CURL_OR_COOKIE",
      "The pasted text did not include required Google session cookies (__Secure-1PSID and SAPISID). Copy a request to gemini.google.com as cURL from DevTools and try again.",
    );
  }

  if (
    /enotfound|econnrefused|econnreset|enetunreach|ehostunreach|fetch failed|ssl|certificate|proxy|dns|socket hang up/i.test(
      lower,
    )
  ) {
    return new AntigravitlyError(
      "NETWORK_ERROR",
      "Could not reach gemini.google.com from the Paseo daemon host. Check your network connection or proxy configuration and try again.",
    );
  }

  return new AntigravitlyError(
    "UPSTREAM_ERROR",
    context.fallback ??
      "Gemini Web could not complete the request. Verify your account connection and try again.",
  );
}

export function toPublicDiagnostic(error: unknown, fallback = "An unexpected error occurred."): {
  code: AntigravitlyErrorCode;
  message: string;
} {
  if (isAntigravitlyError(error)) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof Error) {
    const errnoCode =
      "code" in error && typeof (error as NodeJS.ErrnoException).code === "string"
        ? (error as NodeJS.ErrnoException).code
        : undefined;
    const mapped = mapDiagnosticError(error.message, { errnoCode, fallback });
    return { code: mapped.code, message: mapped.message };
  }
  return { code: "UPSTREAM_ERROR", message: fallback };
}
