import type { GatewayModelInfo, HydratedModel } from "./contracts";

export interface AccessibleGeminiModel {
  /** Gateway & harness OpenAI model ID (e.g. "gemini-neon", "gemini-helium", "gemini-auto"). */
  gatewayId: string;
  /** Exact 16-hex Gemini Web modeId when available. */
  modeId?: string;
  /** Short model label for Gemini's own provider picker (e.g. "Gemini Neon", "Gemini Helium", "Auto"). */
  displayName: string;
  /** Exact model display name for harnesses (e.g. "Gemini · Neon", "Gemini · Helium", "Gemini · Auto"). */
  harnessName: string;
  /** Short description for model tooltips. */
  description: string;
  /** Whether the model exposes reasoning / thinking capabilities. */
  reasoning: boolean;
}

function slugifyModelToken(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/^gemini\s+/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function formatGeminiDisplayName(rawTitle: string): string {
  const cleaned = rawTitle.trim();
  if (!cleaned) return "Auto";
  if (/^auto$/i.test(cleaned) || /^gemini\s+auto$/i.test(cleaned)) {
    return "Auto";
  }
  if (/^gemini\b/i.test(cleaned)) {
    return cleaned;
  }
  return `Gemini ${cleaned}`;
}

export function formatHarnessModelName(rawTitle: string): string {
  const display = formatGeminiDisplayName(rawTitle);
  const shortName = display.replace(/^gemini\s+/i, "").trim() || "Auto";
  return `Gemini · ${shortName}`;
}

export function toGatewayModelId(rawTitle: string, fallbackId?: string): string {
  const slug = slugifyModelToken(rawTitle);
  if (slug) return `gemini-${slug}`;
  const cleanFallback = (fallbackId ?? "auto").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  return cleanFallback.startsWith("gemini-") ? cleanFallback : `gemini-${cleanFallback || "auto"}`;
}

function supportsReasoning(_model: HydratedModel): boolean {
  // Match Google's Antigravity provider: expose Google's 4 thinking levels (low/medium/high/xhigh) on every Gemini model.
  return true;
}

/**
 * Maps an account's real hydrated Gemini Web `availableModels` strictly to the models
 * actually accessible on that account — with zero synthetic preset aliases.
 */
export function buildAccessibleGeminiModels(
  hydratedModels: readonly HydratedModel[],
): AccessibleGeminiModel[] {
  const result: AccessibleGeminiModel[] = [];
  const seenIds = new Set<string>();

  for (const model of hydratedModels) {
    const gatewayId = toGatewayModelId(model.title, model.alias ?? model.id);
    if (seenIds.has(gatewayId)) continue;
    seenIds.add(gatewayId);

    const displayName = formatGeminiDisplayName(model.title);
    result.push({
      gatewayId,
      ...(model.modeId ? { modeId: model.modeId } : {}),
      displayName,
      harnessName: formatHarnessModelName(model.title),
      description: model.description || displayName,
      reasoning: supportsReasoning(model),
    });
  }

  if (result.length === 0) {
    return [
      {
        gatewayId: "gemini-auto",
        displayName: "Auto",
        harnessName: "Gemini · Auto",
        description: "Automatic Gemini model selection",
        reasoning: true,
      },
    ];
  }

  return result;
}

export function toHarnessGatewayModels(
  hydratedModels: readonly HydratedModel[],
): GatewayModelInfo[] {
  return buildAccessibleGeminiModels(hydratedModels).map((m) => ({
    id: m.gatewayId,
    label: m.harnessName,
    reasoning: m.reasoning,
  }));
}

const GEMINI_WEB_MODEL_SLUG_RE =
  /^(?:gemini|antigravitly)[/:](.+)$|^gemini-(?:neon|helium|carbon|hydrogen|auto|pro|flash|thinking|ultra)(?:$|[-_:@])/i;

/**
 * Returns true when a harness session (`antigravitly`, `pi`, `opencode`, or `codex`)
 * is configured to use a model backed by Gemini Web quota (directly or via the local gateway).
 */
export function isGeminiWebHarnessModel(
  provider: string | null | undefined,
  model: string | null | undefined,
): boolean {
  const prov = (provider ?? "").trim().toLowerCase();
  if (prov === "antigravitly") return true;
  if (prov !== "pi" && prov !== "opencode" && prov !== "codex") return false;
  const raw = (model ?? "").trim();
  if (!raw) return false;
  return GEMINI_WEB_MODEL_SLUG_RE.test(raw);
}
