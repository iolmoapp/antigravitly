import {
  hashAccountKey,
  unavailable,
  windowFromUsedPct,
  type UsageReport,
  type UsageScope,
  type UsageSourceRegistration,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import {
  accountIdSchema,
  AGY_USAGE_SOURCE_ID,
  PROVIDER_ID,
  USAGE_SOURCE_ID,
  type AntigravityUsageSummary,
  type WebUsageSummary,
} from "../shared/contracts";
import { googleEmailsMatch } from "../shared/email";
import type { AccountManager } from "./accounts";
import type { AntigravityManager } from "./antigravity";
import { AntigravitlyError, toPublicDiagnostic } from "./errors";

const usageLocatorSchema = z.object({
  accountId: accountIdSchema,
});

function shortPlanBadge(planLabel: string | null | undefined): string {
  if (!planLabel) return "Gemini";
  if (/ultra/i.test(planLabel)) return "AI Ultra";
  if (/pro/i.test(planLabel)) return "AI Pro";
  if (/plus/i.test(planLabel)) return "AI Plus";
  if (/free/i.test(planLabel)) return "Free";
  return planLabel.slice(0, 18);
}

/**
 * Formats a concise account footer label so narrow mobile cards never truncate the email
 * when the account label is just the email's local-part prefix.
 */
export function formatUsageAccountLabel(label: string, email: string): string {
  const cleanLabel = label.trim();
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanLabel) return cleanEmail;
  const localPart = cleanEmail.split("@")[0] ?? "";
  if (
    cleanLabel.toLowerCase() === cleanEmail ||
    (localPart && cleanLabel.toLowerCase() === localPart)
  ) {
    return cleanEmail;
  }
  return `${cleanLabel} (${cleanEmail})`;
}

/**
 * Pure formatter turning a Gemini Web usage snapshot into Paseo's standalone UsageReport.
 * Uses concise labels so Paseo's compact Usage popover never truncates the source name.
 */
export function formatGeminiUsageReport(usage: WebUsageSummary): UsageReport {
  const validWindows = (Array.isArray(usage.windows) ? usage.windows : [])
    .filter((win) => win && (win.kind === "fiveHours" || win.kind === "weekly"))
    .map((win) => {
      const clampedFraction =
        typeof win.fractionUsed === "number" && Number.isFinite(win.fractionUsed)
          ? Math.max(0, Math.min(1, win.fractionUsed))
          : null;
      const resetsAt =
        typeof win.resetsAt === "string" && Number.isFinite(Date.parse(win.resetsAt))
          ? win.resetsAt
          : null;

      return windowFromUsedPct({
        id: win.kind === "fiveHours" ? "gemini-5h" : "gemini-weekly",
        label: win.kind === "fiveHours" ? "Gemini · 5h" : "Gemini · Weekly",
        shortLabel: win.kind === "fiveHours" ? "5h" : "wk",
        summary: true,
        utilizationPct: clampedFraction !== null ? clampedFraction * 100 : null,
        durationSeconds: win.kind === "fiveHours" ? 5 * 60 * 60 : 7 * 24 * 60 * 60,
        resetsAt,
      });
    });

  if (validWindows.length === 0) {
    return unavailable({
      kind: "no_quota",
      detail: "Gemini did not expose quota windows for this account.",
    });
  }

  return {
    status: "available",
    planLabel: shortPlanBadge(usage.planLabel),
    observedAt: usage.checkedAt,
    windows: validWindows,
  };
}

/**
 * Pure formatter turning an isolated Antigravity CLI (`agy`) quota snapshot into a Paseo UsageReport.
 */
export function formatAntigravityUsageReport(usage: AntigravityUsageSummary): UsageReport {
  const windows = (Array.isArray(usage.windows) ? usage.windows : []).map((win) =>
    windowFromUsedPct({
      id: win.id,
      label: win.label,
      shortLabel: win.shortLabel,
      summary: true,
      utilizationPct: win.fractionUsed !== null ? win.fractionUsed * 100 : null,
      durationSeconds: win.window === "5h" ? 5 * 60 * 60 : 7 * 24 * 60 * 60,
      resetsAt: win.resetsAt,
    }),
  );

  if (windows.length === 0) {
    return unavailable({
      kind: "no_quota",
      detail: "Antigravity did not expose quota buckets for this account.",
    });
  }

  return {
    status: "available",
    observedAt: usage.checkedAt,
    windows,
  };
}

/**
 * Standalone Gemini quota source — displayed completely separated
 * from Paseo's native Antigravity quota view, and strictly scoped to the selected
 * account inside active Gemini sessions.
 */
export function createAntigravitlyUsageSource(
  accounts: AccountManager,
  getLiveAccountId?: (agentId: string) => string | null,
): UsageSourceRegistration {
  return {
    id: USAGE_SOURCE_ID,
    label: "Gemini",
    icon: "assets/gemini.svg",
    providers: [PROVIDER_ID],
    locatorEnvKeys: ["ANTIGRAVITLY_ACCOUNT_ID", "ANTIGRAVITLY_AGENT_ID"],
    input: usageLocatorSchema,
    refresh: "automatic",
    cacheTtlMs: 300_000,

    async discover(scope: UsageScope) {
      if (scope.kind === "session") {
        if (scope.provider !== PROVIDER_ID) {
          return [];
        }
        const { accounts: all, defaultAccountId } = await accounts.list();
        const envAgentId = (scope.env.ANTIGRAVITLY_AGENT_ID ?? "").trim();
        const envAccountId = (scope.env.ANTIGRAVITLY_ACCOUNT_ID ?? "").trim();
        const selectedId =
          (envAgentId ? getLiveAccountId?.(envAgentId) : null) ||
          envAccountId ||
          defaultAccountId;
        const selected =
          (selectedId ? all.find((acc) => acc.id === selectedId) : undefined) ??
          all.find((acc) => acc.connected) ??
          all[0];
        if (!selected) return [];
        return [
          {
            key: hashAccountKey(`antigravitly:gemini-web:${selected.id}`),
            label: formatUsageAccountLabel(selected.label, selected.email),
            harness: "Gemini",
            provider: PROVIDER_ID,
            input: { accountId: selected.id },
          },
        ];
      }

      const { accounts: all } = await accounts.list();
      return all
        .filter((account) => account.connected)
        .map((account) => ({
          key: hashAccountKey(`antigravitly:gemini-web:${account.id}`),
          label: formatUsageAccountLabel(account.label, account.email),
          harness: "Gemini",
          provider: PROVIDER_ID,
          input: { accountId: account.id },
        }));
    },

    async fetch(rawInput): Promise<UsageReport> {
      const parsed = usageLocatorSchema.safeParse(rawInput);
      if (!parsed.success) {
        return { status: "error", error: "Invalid Gemini usage account locator." };
      }

      try {
        const usage = await accounts.getUsage(parsed.data.accountId);
        return formatGeminiUsageReport(usage);
      } catch (error) {
        if (error instanceof AntigravitlyError) {
          if (error.code === "SESSION_EXPIRED") {
            return unavailable({
              kind: "rejected",
              status: 401,
              refreshedBy: "Refresh login from the Account menu or click Reconnect in Antigravitly.",
            });
          }
          if (error.code === "USAGE_UNAVAILABLE") {
            return unavailable({
              kind: "no_quota",
              detail: error.message,
            });
          }
          if (error.code === "RATE_LIMITED") {
            return {
              status: "error",
              error: error.message,
              retryAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
            };
          }
        }
        const diag = toPublicDiagnostic(error, "Could not fetch Gemini quota.");
        return { status: "error", error: diag.message };
      }
    },
  };
}

/**
 * Additional isolated Antigravity (`agy`) accounts usage source for Settings > Usage.
 * Paseo's built-in Antigravity source already reports the host's system-signed-in account,
 * so this source publishes only isolated accounts (avoiding duplicate cards for the same account)
 * and scopes active isolated Antigravity sessions via ANTIGRAVITLY_AGY_ACCOUNT_ID.
 */
export function createExtraAntigravityUsageSource(
  accounts: AccountManager,
  antigravity: AntigravityManager,
): UsageSourceRegistration {
  const buildEntry = (
    account: { id: string; label: string; email: string },
    signedInEmail: string | null,
  ) => {
    const displayEmail = signedInEmail || account.email;
    const label =
      signedInEmail && !googleEmailsMatch(signedInEmail, account.email)
        ? formatUsageAccountLabel(account.label, displayEmail)
        : formatUsageAccountLabel(account.label, account.email);
    return {
      key: hashAccountKey(`antigravitly:agy:${account.id}`),
      label,
      harness: "Antigravity",
      provider: "antigravity",
      input: { accountId: account.id },
    };
  };

  return {
    id: AGY_USAGE_SOURCE_ID,
    label: "Antigravity",
    icon: "assets/antigravity.svg",
    providers: ["antigravity"],
    locatorEnvKeys: ["ANTIGRAVITLY_AGY_ACCOUNT_ID"],
    input: usageLocatorSchema,
    refresh: "automatic",
    cacheTtlMs: 300_000,

    async discover(scope: UsageScope) {
      if (scope.kind === "session") {
        if (scope.provider !== "antigravity") {
          return [];
        }
        const envAccountId = (scope.env.ANTIGRAVITLY_AGY_ACCOUNT_ID ?? "").trim();
        if (!envAccountId) return [];
        const { accounts: all } = await accounts.list();
        const target = all.find((acc) => acc.id === envAccountId);
        if (!target) return [];
        const link = await antigravity.resolveLinkForAccount(target);
        if (!link.connected || link.mode !== "isolated") return [];
        return [buildEntry(target, link.signedInEmail)];
      }

      const { accounts: all } = await accounts.list();

      const extraAccounts: Array<{
        key: string;
        label: string;
        harness: string;
        provider: string;
        input: { accountId: string };
      }> = [];

      const links = await Promise.all(
        all.map(async (account) => ({
          account,
          link: await antigravity.resolveLinkForAccount(account),
        })),
      );

      for (const { account, link } of links) {
        // Skip the host system-matched account so it never duplicates Paseo's built-in Antigravity card.
        if (!link.connected || link.mode !== "isolated") continue;
        extraAccounts.push(buildEntry(account, link.signedInEmail));
      }

      return extraAccounts;
    },

    async fetch(rawInput): Promise<UsageReport> {
      const parsed = usageLocatorSchema.safeParse(rawInput);
      if (!parsed.success) {
        return { status: "error", error: "Invalid Antigravity account locator." };
      }

      try {
        const { accounts: all } = await accounts.list();
        const target = all.find((acc) => acc.id === parsed.data.accountId);
        if (!target) {
          return unavailable({
            kind: "no_quota",
            detail: "This Antigravity account was removed.",
          });
        }
        const usage = await antigravity.getUsage(target);
        return formatAntigravityUsageReport(usage);
      } catch (error) {
        if (error instanceof AntigravitlyError && error.code === "SESSION_EXPIRED") {
          return unavailable({
            kind: "rejected",
            status: 401,
            refreshedBy: "Open Antigravitly and reconnect this Antigravity account.",
          });
        }
        const diag = toPublicDiagnostic(error, "Could not fetch Antigravity quota.");
        return { status: "error", error: diag.message };
      }
    },
  };
}
