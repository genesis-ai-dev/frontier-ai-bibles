export type ModelTier = "frontier_orchestrator" | "worker_fallback";

export type MissionKind =
  | "harvest_hunt"
  | "orchestrate_grammar"
  | "orchestrate_chapter_brief"
  | "orchestrated_predict"
  | "draft_chunk"
  | "qa_audit";

export interface ModelPolicyConfig {
  version: string;
  updated_at: string;
  orchestrator_allow_patterns: string[];
  orchestrator_deny_patterns: string[];
  orchestrator_mission_kinds: MissionKind[];
  fallback_mission_kinds: MissionKind[];
  notes: string;
}

export interface ModelClassification {
  raw: string;
  normalized: string;
  tier: ModelTier;
  can_orchestrate: boolean;
  matched_pattern: string | null;
  denied_by: string | null;
  allowed_mission_kinds: MissionKind[];
  recommendation: string;
}

export const DEFAULT_MODEL_POLICY: ModelPolicyConfig = {
  version: "2026-12-08.1",
  updated_at: "2026-12-08T00:00:00Z",
  orchestrator_allow_patterns: [
    "openai/gpt-5",
    "openai/gpt-5.*",
    "openai/gpt-5-*",
    "openai/gpt-6*",
    "openai/gpt-7*",
    "openai/o3*",
    "openai/o4*",
    "anthropic/claude-opus-4*",
    "anthropic/claude-opus-5*",
    "anthropic/claude-opus-6*",
    "google/gemini-3*pro*",
    "google/gemini-4*",
    "google/gemini-5*",
    "x-ai/grok-4*",
    "x-ai/grok-5*",
  ],
  orchestrator_deny_patterns: [
    "*-mini*",
    "*-nano*",
    "*-lite*",
    "*-flash-lite*",
    "*-fast*",
    "*chat-latest*",
    "*-haiku*",
  ],
  orchestrator_mission_kinds: [
    "orchestrate_grammar",
    "orchestrate_chapter_brief",
    "draft_chunk",
    "qa_audit",
    "harvest_hunt",
    "orchestrated_predict",
  ],
  fallback_mission_kinds: ["orchestrated_predict", "harvest_hunt"],
  notes:
    "Uses OpenRouter-style provider/model slugs so frontier reasoning families (and newer minor/major iterations) orchestrate grammars, chapter briefs, and QA audits, while smaller/faster models execute orchestrated predictions and harvest verification.",
};

const SUFFIX_RE = /:(free|batch|thinking|extended|online|nitro|exacto)$/i;

export function normalizeModelSlug(raw: string): string {
  let s = String(raw || "").trim().toLowerCase();
  if (!s) return "unknown/unspecified";

  // Strip common OpenRouter routing modifiers
  while (SUFFIX_RE.test(s)) {
    s = s.replace(SUFFIX_RE, "");
  }

  // Normalize spaces/underscores inside names (preserve slashes)
  s = s.replace(/[\s_]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");

  // Handle common display names without provider prefix
  if (!s.includes("/")) {
    if (s.startsWith("chatgpt-")) {
      const rest = s.slice("chatgpt-".length);
      if (/^[567]/.test(rest)) {
        s = `openai/gpt-${rest}`;
      } else {
        s = `openai/${s}`;
      }
    } else if (/^(gpt-|o3|o4)/.test(s)) {
      s = `openai/${s}`;
    } else if (s.startsWith("claude-")) {
      s = `anthropic/${s}`;
    } else if (s.startsWith("gemini-")) {
      s = `google/${s}`;
    } else if (s.startsWith("grok-")) {
      s = `x-ai/${s}`;
    } else if (s.startsWith("qwen")) {
      s = `qwen/${s}`;
    } else if (s.startsWith("llama")) {
      s = `meta-llama/${s}`;
    } else if (s.startsWith("deepseek")) {
      s = `deepseek/${s}`;
    }
  } else {
    // Normalize xai/ -> x-ai/
    if (s.startsWith("xai/")) {
      s = `x-ai/${s.slice(4)}`;
    }
  }

  return s;
}

function wildcardToRegex(pattern: string): RegExp {
  const norm = pattern.trim().toLowerCase();
  const escaped = norm.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function matchFirstPattern(slug: string, patterns: string[]): string | null {
  for (const pat of patterns) {
    if (!pat || !pat.trim()) continue;
    if (wildcardToRegex(pat).test(slug)) {
      return pat;
    }
  }
  return null;
}

export function classifyModel(
  rawModelId: string,
  policy: ModelPolicyConfig = DEFAULT_MODEL_POLICY,
): ModelClassification {
  const raw = String(rawModelId || "").trim() || "unspecified";
  const normalized = normalizeModelSlug(raw);

  const deniedBy = matchFirstPattern(normalized, policy.orchestrator_deny_patterns);
  if (deniedBy) {
    return {
      raw,
      normalized,
      tier: "worker_fallback",
      can_orchestrate: false,
      matched_pattern: null,
      denied_by: deniedBy,
      allowed_mission_kinds: policy.fallback_mission_kinds,
      recommendation:
        "Switch to an allowlisted frontier model (e.g., openai/gpt-5, openai/gpt-6, anthropic/claude-opus-5.5, google/gemini-4-neon, or x-ai/grok-4.7) to unlock grammar/chapter orchestration and QA audits, or run worker_fallback tasks (orchestrated_predict, harvest_hunt).",
    };
  }

  const matchedPattern = matchFirstPattern(normalized, policy.orchestrator_allow_patterns);
  if (matchedPattern) {
    return {
      raw,
      normalized,
      tier: "frontier_orchestrator",
      can_orchestrate: true,
      matched_pattern: matchedPattern,
      denied_by: null,
      allowed_mission_kinds: policy.orchestrator_mission_kinds,
      recommendation:
        "Frontier orchestrator verified. Eligible for high-leverage grammar synthesis, chapter brief orchestration, drafting, and QA audits.",
    };
  }

  return {
    raw,
    normalized,
    tier: "worker_fallback",
    can_orchestrate: false,
    matched_pattern: null,
    denied_by: null,
    allowed_mission_kinds: policy.fallback_mission_kinds,
    recommendation:
      "Model is not on the OpenRouter frontier orchestrator allowlist; routing to worker_fallback tasks (orchestrated_predict and harvest_hunt). Ask the user to switch to their latest frontier model to orchestrate.",
  };
}

export function isOrchestrationMissionKind(kind: string): boolean {
  return (
    kind === "orchestrate_grammar" ||
    kind === "orchestrate_chapter_brief" ||
    kind === "draft_chunk" ||
    kind === "qa_audit"
  );
}
