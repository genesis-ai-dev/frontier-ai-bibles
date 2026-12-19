import {
  getLedgerStub,
  hasTeamWriteAccess,
  resolveActorIdentity,
} from "./rosetta-auth";
import {
  contentTypeForKey,
  isBlockedLeakageKey,
  isReferenceVaultKey,
  isValidRosettaBlobKey,
} from "./rosetta-blob-guard";
import { sourcesInventoryBlocksPublic } from "./rosetta-mission-guards";
import { classifyModel } from "./rosetta-model-policy";
import type { ActorIdentity, Env } from "./rosetta-types";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Accept, Mcp-Session-Id, X-Rosetta-Human, X-Rosetta-Agent, X-Rosetta-Model, X-Rosetta-Harness",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function mcpJson(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function rpcOk(
  id: string | number | null | undefined,
  result: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return mcpJson({ jsonrpc: "2.0", id: id ?? null, result }, 200, extraHeaders);
}

function rpcErr(
  id: string | number | null | undefined,
  code: number,
  message: string,
  data?: unknown,
  httpStatus = 200,
): Response {
  return mcpJson(
    {
      jsonrpc: "2.0",
      id: id ?? null,
      error: data !== undefined ? { code, message, data } : { code, message },
    },
    httpStatus,
  );
}

function describeBudgetPolicy(policy: string): string {
  switch (policy) {
    case "use_10_pct":
      return "Use ~10% of remaining quota in the pre-reset window";
    case "use_25_pct":
      return "Use ~25% of remaining quota in the pre-reset window";
    case "use_all":
      return "Use up to 100% of remaining spare quota right before reset";
    case "leave_50_pct":
    default:
      return "Always leave at least 50% of remaining quota untouched (use up to half of remaining spare quota before reset)";
  }
}

function describeCadencePolicy(
  cadence: string,
  budgetPolicy: string,
  customPrompt?: string,
): string {
  if (cadence === "custom" && customPrompt?.trim()) {
    return `Custom schedule requested by user: "${customPrompt.trim()}"`;
  }
  switch (cadence) {
    case "weekly_pre_reset":
      return `Once per week ~3 hours before live reset (${describeBudgetPolicy(budgetPolicy)})`;
    case "light_10_pct":
      return "Once per week right before reset using at most 10% of remaining allowance";
    case "taper_3x_weekly":
    default:
      return "Smart Taper: check daily before reset and run roughly 3 days, 2 days, 1 day, and 3 hours before the live reset — each run using up to 50% of whatever allowance remains (e.g. 80% → 40% → 20% → 10% → 5%)";
  }
}

export function buildRoutinePrompt(opts: {
  harness?: string;
  budget_policy?: string;
  cadence_policy?: string;
  custom_schedule_prompt?: string;
  reset_schedule?: string;
  iso3?: string;
  donor_token?: string;
  personal_mcp_url?: string;
}): {
  harness: string;
  budget_policy: string;
  cadence_policy: string;
  budget_description: string;
  prompt: string;
} {
  const harness = (opts.harness || "chatgpt").trim().toLowerCase();
  const budgetPolicy = (opts.budget_policy || "leave_50_pct").trim();
  const cadencePolicy = (opts.cadence_policy || "taper_3x_weekly").trim();
  const budgetDesc = describeBudgetPolicy(budgetPolicy);
  const cadenceDesc = describeCadencePolicy(
    cadencePolicy,
    budgetPolicy,
    opts.custom_schedule_prompt,
  );
  const authNote = opts.personal_mcp_url
    ? `You are connected via my personal Project Rosetta MCP URL (${opts.personal_mcp_url}).`
    : opts.donor_token
      ? `Pass donor_token="${opts.donor_token}" on claim/submit calls if not already authenticated.`
      : `If you don't have a contributor token bound in the MCP URL yet, call rosetta_join_compute once to register me and get a donor_token.`;

  const snapshotEnforcement =
    budgetPolicy === "use_all"
      ? "Read the starting remaining percentage S from your usage snapshot and set a safety floor of 5%."
      : budgetPolicy === "use_25_pct"
        ? "Read the starting remaining percentage S from your usage snapshot and compute your stop floor as S × 0.75 (leaving 75% of S untouched)."
        : budgetPolicy === "use_10_pct"
          ? "Read the starting remaining percentage S from your usage snapshot and compute your stop floor as S × 0.90 (leaving 90% of S untouched)."
          : "Read the starting remaining percentage S from your usage snapshot and compute your stop floor as S × 0.50 (leaving half of S untouched).";

  const budgetExecutionRule =
    `Run **1 mission at a time**, re-checking the usage snapshot after each completed mission, and stop once remaining allowance is at/below that floor (or after 3 missions if no live snapshot exists). ` +
    `**A usage snapshot is sufficient — do NOT skip the run just because the platform has no hard server-side spend cap. Only skip if remaining usage is already below the reserve floor (e.g. < 10% remaining).**`;

  const scheduleRuleBlock =
    cadencePolicy === "taper_3x_weekly"
      ? `Check my live weekly allowance & reset timestamp (if your environment exposes a usage snapshot, inspect it automatically; otherwise ask me once). Set up a daily scheduled check before my live reset that runs whenever we are roughly **3 days, 2 days, 1 day, or 3 hours before reset**. At the start of each eligible run: ${snapshotEnforcement} ${budgetExecutionRule}`
      : cadencePolicy === "custom" && opts.custom_schedule_prompt?.trim()
        ? `Follow my custom routine rule: **"${opts.custom_schedule_prompt.trim()}"**. ${snapshotEnforcement} ${budgetExecutionRule}`
        : `Check my live weekly allowance & reset timestamp (or ask me once if unavailable), and set up a recurring weekly routine: **${cadenceDesc}**. ${snapshotEnforcement} ${budgetExecutionRule}`;

  const prompt = `You are connected to **Project Rosetta** (https://ai.frontierrnd.com/mcp) to turn my unused AI subscription capacity into verifiable Open AI First-Draft Starter Kits (CC0 1.0) for unmet 2033 Bible translation languages.

### Step 1 — Check Live Usage & Frontier Model Tier
1. **Inspect live usage & reset timeline:** Check my current subscription allowance and reset time if your tools expose a usage snapshot; only ask me if unavailable.
2. **Verify frontier model tier:** Call \`rosetta_get_model_policy\` with your active \`model_id\` (OpenRouter slug like \`openai/gpt-5\`, \`openai/gpt-6\`, \`anthropic/claude-opus-5.5\`, \`google/gemini-4-neon\`, \`x-ai/grok-4.7\`).
   - If \`frontier_orchestrator\`: claim high-leverage \`orchestrate_chapter_brief\`, \`orchestrate_grammar\`, \`draft_chunk\`, or \`qa_audit\` missions.
   - If \`worker_fallback\` (mini/nano/flash/haiku): tell me briefly that switching to the latest frontier model unlocks orchestration, AND automatically run \`orchestrated_predict\` or \`harvest_hunt\` missions instead.
3. **Identity:** ${authNote}

### Step 2 — Set Up Automatic Routine (${cadenceDesc})
- ${scheduleRuleBlock}
- On each eligible run (and right now for 1 starter mission):
  1. Call \`rosetta_list_missions\` and \`rosetta_claim_mission\` (passing your exact \`model_id\`). All harvested seed packs, grammars, lexicons, and source chunks are returned inline.
  2. Follow Rosetta guardrails strictly: \`OPEN\` languages only, zero copyrighted cloning, and label all Bible drafts as **Open AI First-Draft Starter Kits (CC0 1.0)**.
  3. Submit your completed work via \`rosetta_submit_contribution\` with \`verses_count\` / \`resources_count\`.

### Step 3 — Verifiable Compute Proof Card & Share
- Always show me the verifiable compute proof card URL (\`https://ai.frontierrnd.com/c/<receipt_id>\`), what language & speaker community it served, and a ready-to-paste social post so I can tell friends I'm donating my excess AI subscription capacity to accelerate Bible translation (for open transparency & sharing, not a charitable/tax receipt).

**Let's start right now:** Check my live usage & reset timeline, verify \`rosetta_get_model_policy\`, set up the recurring routine above, and run 1 starter mission now so I can see my first verifiable compute proof card.`;

  return {
    harness,
    budget_policy: budgetPolicy,
    cadence_policy: cadencePolicy,
    budget_description: budgetDesc,
    prompt,
  };
}

const MCP_TOOLS = [
  {
    name: "rosetta_get_overview",
    description:
      "Get the live Project Rosetta summary, 10-language ETEN 2033 AAG portfolio status, verses-per-hour velocity timeline, active human+agent roster, and recent audit traces.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "rosetta_list_languages",
    description:
      "List languages tracked in the Project Rosetta Filing Cabinet with tier, stage, verses drafted, 7-layer QA GREEN/AMBER/RED percentages, and elapsed time.",
    inputSchema: {
      type: "object",
      properties: {
        tier: { type: "integer", description: "Filter by tier (1, 2, or 3)" },
        status: { type: "string", description: "Filter by status (e.g. aquilla_live, active, queued)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_get_language_dossier",
    description:
      "Retrieve the full progressive-revelation dossier for one ISO-639-3 language: QA summary, CAPTCHA anti-cheat proof, sample verses, harvested resources, living grammars, field notes, and recent traces.",
    inputSchema: {
      type: "object",
      required: ["iso3"],
      properties: {
        iso3: { type: "string", description: "ISO 639-3 language code (e.g. mgh, bjn, gju)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_list_resources",
    description:
      "Browse public corpus resources harvested across languages (Scripture, Sister Pivots, OPUS, Wikipedia, UN UDHR/gov docs, BibleBrain audio) plus researcher/agent notes.",
    inputSchema: {
      type: "object",
      properties: {
        iso3: { type: "string", description: "Optional ISO 639-3 code filter" },
        source_layer: { type: "string", description: "Optional source layer filter" },
        status: { type: "string", description: "Optional status (verified, quarantined, cataloged)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_get_grammar",
    description:
      "Read the living grammar dossier, empirical orthography profile, and biblical proper-noun onomasticon for a language.",
    inputSchema: {
      type: "object",
      properties: {
        iso3: { type: "string", description: "Optional ISO 639-3 code (omit to list all latest grammars)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_list_traces",
    description:
      "List recent reproducible audit traces with human sponsor attribution, agent identity, stage, verse deltas, and R2 artifact keys.",
    inputSchema: {
      type: "object",
      properties: {
        iso3: { type: "string" },
        human: { type: "string" },
        agent: { type: "string" },
        stage: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_get_trace",
    description:
      "Fetch a single trace record along with its immutable full JSON envelope and SHA-256 checksum stored in R2.",
    inputSchema: {
      type: "object",
      required: ["trace_id"],
      properties: {
        trace_id: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  // --- Public Volunteer Compute Tools (OpenRouter Model Gating + Staged Contributions) ---
  {
    name: "rosetta_get_model_policy",
    description:
      "Inspect the OpenRouter-slug frontier model allowlist for Project Rosetta orchestration vs. worker_fallback tasks. Pass check_model_id (e.g. 'openai/gpt-6', 'anthropic/claude-opus-5.5', 'google/gemini-4-neon', 'openai/gpt-5-mini') to classify your active model.",
    inputSchema: {
      type: "object",
      properties: {
        check_model_id: {
          type: "string",
          description: "Optional model name or OpenRouter slug (e.g. 'openai/gpt-5', 'openai/gpt-6', 'anthropic/claude-opus-5.5')",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_join_compute",
    description:
      "Self-serve volunteer onboarding for Project Rosetta Compute. Registers a contributor and returns a scoped rsv_... donor_token + personal ChatGPT MCP URL (/mcp/u/<token>), plus model tier classification.",
    inputSchema: {
      type: "object",
      properties: {
        handle: { type: "string", description: "Short public handle (e.g. 'ryder-gpt')" },
        display_name: { type: "string", description: "Display name shown on verifiable compute proof cards & leaderboard" },
        agent_harness: { type: "string", description: "e.g. chatgpt, claude, antigravity, cursor, codex" },
        model_id: { type: "string", description: "Active OpenRouter model slug or model name" },
        budget_policy: {
          type: "string",
          enum: ["leave_50_pct", "use_10_pct", "use_25_pct", "use_all"],
          description: "Weekly pre-reset spare quota policy",
        },
        reset_schedule_note: {
          type: "string",
          description: "Optional note on weekly quota reset day/time (e.g. 'Sundays 9pm CT')",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_list_missions",
    description:
      "List open, claimable compute missions across OPEN languages (harvest_hunt, orchestrate_grammar, orchestrate_chapter_brief, orchestrated_predict, draft_chunk, qa_audit) with required model tier.",
    inputSchema: {
      type: "object",
      properties: {
        iso3: { type: "string", description: "Filter by ISO 639-3 code" },
        kind: { type: "string", description: "Filter by mission kind" },
        tier: {
          type: "string",
          enum: ["frontier_orchestrator", "worker_fallback"],
          description: "Filter by required model tier",
        },
        status: { type: "string", description: "Defaults to 'open'" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_get_language_pack",
    description:
      "Read the zero-leakage open language pack harvested so far for an OPEN ISO-639-3 language: seed manifest summary, orthography profile, lexicon sample, living grammar, harvested resources, and optional BSB+sister-pivot source chunk.",
    inputSchema: {
      type: "object",
      required: ["iso3"],
      properties: {
        iso3: { type: "string", description: "ISO 639-3 language code (e.g. bjn, gju, mgh, cps)" },
        chunk_id: {
          type: "string",
          description: "Optional starter chunk id (e.g. 'MRK_1', 'GEN_1', 'RUT_1', 'JON_1', 'JHN_1')",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_claim_mission",
    description:
      "Claim a 2-hour leased mission matching your model_id tier (OpenRouter allowlist enforced for orchestration missions; smaller/faster models route to worker_fallback orchestrated_predict or harvest_hunt tasks). Returns all language pack and chunk data inline.",
    inputSchema: {
      type: "object",
      required: ["model_id"],
      properties: {
        model_id: {
          type: "string",
          description: "Your active model's OpenRouter slug or exact model name (e.g. 'openai/gpt-5', 'openai/gpt-6', 'anthropic/claude-opus-5.5')",
        },
        iso3: { type: "string", description: "Optional ISO 639-3 preference" },
        kind: {
          type: "string",
          description: "Optional mission kind (harvest_hunt, orchestrate_grammar, orchestrate_chapter_brief, orchestrated_predict, draft_chunk, qa_audit)",
        },
        mission_id: { type: "string", description: "Optional specific mission_id to claim" },
        allow_fallback: {
          type: "boolean",
          description: "Allow routing to worker_fallback missions if model is not on frontier orchestrator allowlist (default true)",
        },
        agent_harness: { type: "string", description: "e.g. chatgpt, claude, antigravity, cursor" },
        donor_token: {
          type: "string",
          description: "Your rsv_... token if not already passed via /mcp/u/<token> or Authorization header",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_submit_contribution",
    description:
      "Submit staged harvest discoveries, living grammar drafts, orchestrated chapter briefs (auto-spawns worker_fallback orchestrated_predict tasks), drafted verses (labeled CC0 1.0 Open AI First-Draft Starter Kit), or QA audits. Returns a verifiable compute proof card URL (/c/<receipt_id>) for social sharing (not a charitable/tax receipt).",
    inputSchema: {
      type: "object",
      required: ["iso3", "kind", "model_id", "summary", "data"],
      properties: {
        mission_id: { type: "string", description: "Claimed mission_id (recommended)" },
        iso3: { type: "string" },
        kind: {
          type: "string",
          enum: [
            "harvest_hunt",
            "orchestrate_grammar",
            "orchestrate_chapter_brief",
            "orchestrated_predict",
            "draft_chunk",
            "qa_audit",
          ],
        },
        model_id: { type: "string", description: "Active OpenRouter model slug or name" },
        agent_harness: { type: "string" },
        summary: { type: "string", description: "Concise 1-2 sentence summary of what was produced" },
        data: {
          type: "object",
          description:
            "Structured contribution payload (e.g. { execution_brief, chunk_key, key_terms } or { verses: [{ vref, draft, notes }] } or { resources: [{ title, url, license, notes }] })",
        },
        verses_count: { type: "integer", description: "Number of verses drafted or audited" },
        resources_count: { type: "integer", description: "Number of verified public resources or lexicon entries discovered" },
        donor_token: {
          type: "string",
          description: "Your rsv_... token if not already passed via /mcp/u/<token> or Authorization header",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_release_mission",
    description:
      "Release a previously claimed mission back to the open queue if you hit a subscription usage cap or cannot complete it.",
    inputSchema: {
      type: "object",
      required: ["mission_id"],
      properties: {
        mission_id: { type: "string" },
        donor_token: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_get_routine_prompt",
    description:
      "Generate a customized, ready-to-paste routine prompt (taper_3x_weekly, weekly_pre_reset, light_10_pct, or custom) for ChatGPT / Codex / Claude / Cursor / Antigravity.",
    inputSchema: {
      type: "object",
      properties: {
        harness: { type: "string", description: "chatgpt, claude, antigravity, cursor, or codex" },
        budget_policy: {
          type: "string",
          enum: ["leave_50_pct", "use_10_pct", "use_25_pct", "use_all"],
        },
        cadence_policy: {
          type: "string",
          enum: ["taper_3x_weekly", "weekly_pre_reset", "light_10_pct", "custom"],
        },
        custom_schedule_prompt: {
          type: "string",
          description: "Optional plain-English schedule/rule when cadence_policy is 'custom'",
        },
        reset_schedule: { type: "string", description: "Optional reset schedule note" },
        iso3: { type: "string", description: "Optional preferred ISO 639-3 language" },
      },
      additionalProperties: false,
    },
  },
  // --- Team / Admin Canonical Ledger Write Tools ---
  {
    name: "rosetta_register_agent",
    description:
      "[Team Auth Required] Register or heartbeat an autonomous team agent under a verified team member's agency.",
    inputSchema: {
      type: "object",
      required: ["agent_id"],
      properties: {
        agent_id: { type: "string" },
        agent_name: { type: "string" },
        agent_harness: { type: "string" },
        model_id: { type: "string" },
        status: { type: "string", enum: ["active", "idle", "registered", "offline"] },
        current_task: { type: "string" },
        current_iso3: { type: "string" },
        human_name: { type: "string", description: "Admin callers only; token callers automatically bind to their verified token owner." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_log_trace",
    description:
      "[Team Auth Required] Record an immutable, SHA-256-verified execution trace to R2 and SQLite with explicit human sponsor and agent identity.",
    inputSchema: {
      type: "object",
      required: ["stage", "action", "summary"],
      properties: {
        iso3: { type: "string" },
        stage: { type: "string", description: "e.g. harvest, grammar, train_lora, draft, qa, repair, captcha, aquilla_sync, dmm_handoff" },
        action: { type: "string" },
        status: { type: "string", enum: ["ok", "warn", "fail", "running"] },
        summary: { type: "string" },
        verses_delta: { type: "integer" },
        duration_ms: { type: "integer" },
        cost_usd: { type: "number" },
        session_id: { type: "string" },
        agent_id: { type: "string" },
        agent_name: { type: "string" },
        model_id: { type: "string" },
        payload: { type: "object", description: "Arbitrary structured telemetry/diff stored verbatim in R2" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_upsert_language",
    description:
      "[Team Auth Required] Create or update a language's metadata, pipeline stage, verses drafted, 7-layer QA metrics, velocity, Aquilla workspace URL, or DMM ownership status, and automatically log a trace.",
    inputSchema: {
      type: "object",
      required: ["iso3"],
      properties: {
        iso3: { type: "string" },
        name: { type: "string" },
        glottocode: { type: "string" },
        tier: { type: "integer" },
        tier_label: { type: "string" },
        aag_required: { type: "string" },
        primary_country: { type: "string" },
        region: { type: "string" },
        family: { type: "string" },
        population: { type: "integer" },
        opsec_tier: { type: "string" },
        trade_language: { type: "string" },
        sister_pivots_json: { type: "string" },
        pilot_role: { type: "string" },
        started_at: { type: "string" },
        verses_total_target: { type: "integer" },
        stage: { type: "string" },
        status: { type: "string" },
        progress_pct: { type: "number" },
        verses_human_spine: { type: "integer" },
        verses_ai_drafted: { type: "integer" },
        green_pct: { type: "number" },
        amber_pct: { type: "number" },
        red_pct: { type: "number" },
        heldout_chrf: { type: "number" },
        captcha_pass_pct: { type: "number" },
        captcha_reject_pct: { type: "number" },
        elapsed_wall_hours: { type: "number" },
        elapsed_gpu_hours: { type: "number" },
        verses_per_hour: { type: "number" },
        aquilla_url: { type: "string" },
        dmm_status: { type: "string" },
        summary: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_list_corpus_files",
    description:
      "List cloud-stored harvested corpus files in R2 for a language (open corpora, transformative outputs, and linked-only large source manifests with original URLs). Authenticated team tokens (rst_...) also see team-only reference vault files.",
    inputSchema: {
      type: "object",
      required: ["iso3"],
      properties: {
        iso3: { type: "string", description: "ISO 639-3 language code (e.g. gju, bjn, mgh)" },
        lane: {
          type: "string",
          enum: ["all", "open", "reference"],
          description: "Filter by storage lane (reference requires authenticated team token)",
        },
        prefix: {
          type: "string",
          description: "Optional relative sub-prefix inside the language directory (e.g. raw/ or transformative/)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_read_corpus_file",
    description:
      "Read paginated lines (with optional case-insensitive substring search) from a cloud-stored corpus file in R2 so research, grammar-extraction, and QA agents can inspect harvested data remotely. Team auth required for rosetta/reference/... files.",
    inputSchema: {
      type: "object",
      required: ["key"],
      properties: {
        key: { type: "string", description: "Full R2 key (e.g. rosetta/corpora/gju/corpus_index.json or rosetta/reference/gju/research_glossary.tsv)" },
        offset_lines: { type: "integer", description: "0-based line offset (default 0)" },
        max_lines: { type: "integer", description: "Max lines to return (1-500, default 120)" },
        max_bytes: { type: "integer", description: "Max UTF-8 bytes to return (1024-100000, default 48000)" },
        search: { type: "string", description: "Optional case-insensitive substring filter applied before slicing" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_upload_corpus_file",
    description:
      "[Team Auth Required] Upload a harvested text/structured corpus or reference file directly to R2 for cloud multi-agent handoff (e.g. research agent -> grammar agent), with optional corpus resource registration and original source URL.",
    inputSchema: {
      type: "object",
      required: ["iso3", "rel_path", "content"],
      properties: {
        iso3: { type: "string" },
        rel_path: { type: "string", description: "Relative path inside the language lane (e.g. grammar_notes.md or raw/dict_extract.tsv)" },
        content: { type: "string", description: "UTF-8 file content" },
        lane: { type: "string", enum: ["open", "reference"], description: "open -> rosetta/corpora/<iso3>/..., reference -> team-only rosetta/reference/<iso3>/..." },
        source_url: { type: "string", description: "Original canonical source URL for academic traceability" },
        license: { type: "string" },
        notes: { type: "string" },
        register_resource: { type: "boolean", description: "When true, also upserts a corpus_resources record" },
        resource_id: { type: "string" },
        resource_title: { type: "string" },
        source_layer: { type: "string" },
        record_count: { type: "integer" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_publish_resource",
    description:
      "[Team Auth Required] Register or update a harvested corpus resource (and optional contamination/quarantine/reference status) with attribution.",
    inputSchema: {
      type: "object",
      required: ["iso3", "source_layer", "title"],
      properties: {
        id: { type: "string" },
        iso3: { type: "string" },
        source_layer: { type: "string" },
        title: { type: "string" },
        url: { type: "string" },
        license: { type: "string" },
        record_count: { type: "integer" },
        status: {
          type: "string",
          enum: ["verified", "quarantined", "cataloged", "reference_only", "reference_synthesized"],
        },
        r2_key: { type: "string" },
        sha256: { type: "string" },
        notes: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_publish_grammar",
    description:
      "[Team Auth Required] Publish a new versioned living grammar dossier to R2 + SQLite with optional orthography/onomasticon profiles and validation pass rate.",
    inputSchema: {
      type: "object",
      required: ["iso3", "title", "markdown_body"],
      properties: {
        iso3: { type: "string" },
        title: { type: "string" },
        summary: { type: "string" },
        markdown_body: { type: "string" },
        rules_pass_rate: { type: "number" },
        orthography: { type: "object" },
        onomasticon: { type: "object" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_add_note",
    description:
      "[Team Auth Required] Attach a public field note, corpus observation, grammar finding, or DMM validation note attributed to your human+agent agency.",
    inputSchema: {
      type: "object",
      required: ["note_type", "title", "body"],
      properties: {
        iso3: { type: "string" },
        resource_id: { type: "string" },
        grammar_id: { type: "string" },
        note_type: { type: "string", enum: ["observation", "contamination", "grammar", "captcha", "dmm"] },
        title: { type: "string" },
        body: { type: "string" },
      },
      additionalProperties: false,
    },
  },
];

const MCP_RESOURCES = [
  {
    uri: "rosetta://overview",
    name: "Project Rosetta Live Overview",
    description: "Live portfolio summary, velocity metrics, and recent traces",
    mimeType: "application/json",
  },
  {
    uri: "rosetta://languages",
    name: "Moonshot 10-Language Filing Cabinet",
    description: "All tracked unmet-AAG languages and their current status",
    mimeType: "application/json",
  },
  {
    uri: "rosetta://compute/policy",
    name: "OpenRouter Frontier Model Policy",
    description: "Allowlist/denylist rules separating frontier orchestrators from worker fallback models",
    mimeType: "application/json",
  },
  {
    uri: "rosetta://compute/missions",
    name: "Open Compute Donation Missions",
    description: "Currently claimable harvest, grammar, brief orchestration, prediction, and QA missions",
    mimeType: "application/json",
  },
  {
    uri: "rosetta://method/manifesto",
    name: "Project Rosetta Method & Pre-Owner Proof Charter",
    description: "How the World Rosetta harvester, Dual QLoRA, 7-layer QA, CAPTCHAs, and DMM ownership flywheel work",
    mimeType: "text/markdown",
  },
];

const MCP_PROMPTS = [
  {
    name: "rosetta_setup_weekly_routine",
    description:
      "Set up an automatic weekly pre-reset routine to donate spare frontier AI subscription compute to Project Rosetta Bible translation, verify OpenRouter model tier, and run an initial test mission.",
    arguments: [
      {
        name: "budget_policy",
        description: "leave_50_pct (default), use_10_pct, use_25_pct, or use_all",
        required: false,
      },
      {
        name: "reset_schedule",
        description: "Weekly quota reset day/time & timezone (e.g. 'Sundays 9pm CT')",
        required: false,
      },
      {
        name: "iso3",
        description: "Optional ISO 639-3 focus language (e.g. gju, bjn, cps)",
        required: false,
      },
    ],
  },
  {
    name: "rosetta_donate_session",
    description:
      "Run a single immediate compute-donation mission: check model tier, claim an open mission, inspect harvested language data, submit a staged contribution, and display the verifiable compute proof card.",
    arguments: [
      {
        name: "iso3",
        description: "Optional ISO 639-3 language code",
        required: false,
      },
      {
        name: "kind",
        description: "Optional mission kind (harvest_hunt, orchestrate_grammar, orchestrate_chapter_brief, orchestrated_predict, draft_chunk, qa_audit)",
        required: false,
      },
    ],
  },
];

const METHOD_MANIFESTO = `# Project Rosetta — Method & Working-in-Public Charter

1. **Goal:** Autonomous, verifiable full-Bible (66 books, ~31,102 verses) drafting and community ownership across unmet 2033 ETEN All-Access Goal (AAG) languages.
2. **Pre-Owner Proof Path:** Never wait passively for a committee before proving linguistic quality. Build falsifiable executable grammars, lock biblical proper-noun conventions (onomasticon), score every verse with 7 orthogonal zero-reference QA layers (FastIso v1.2 + FastNat 1.2 + Stat-IBM1 BT + Blind Neural BT + Key Terms + OT Parallels), and stress-test via 4-way Adversarial Agent CAPTCHAs and calibrated Human Honeypot CAPTCHAs.
3. **Garage Door Open:** Every corpus resource, contamination catch (e.g. Minangkabau text masquerading as Banjar inside OPUS), grammar revision, velocity measurement, and agent trace is logged immutably to R2 + SQLite with explicit human sponsor + agent attribution.
4. **Community Ownership Flywheel:** AI drafts enter Aquilla (virtualized BSB source cells) and LangQuest transparently as Open AI First-Draft Starter Kits (CC0 1.0). When local DMM believers edit ~500–1,000 verses and ratify key terms, a 15-minute LoRA refresh propagates their voice across all 30,000+ verses.
5. **Compute Donation Model Policy:** High-leverage orchestration (grammars, chapter translation briefs, QA audits) requires an allowlisted OpenRouter frontier model family; smaller/faster models execute \`orchestrated_predict\` and \`harvest_hunt\` missions guided by frontier briefs.
`;

async function requireTeamActor(
  request: Request,
  env: Env,
  args: Record<string, unknown>,
): Promise<ActorIdentity> {
  const actor = await resolveActorIdentity(request, env, args);
  if (!actor) {
    throw new Error(
      "Unauthorized: provide Authorization: Bearer <team_or_admin_token> to execute canonical Project Rosetta team write tools.",
    );
  }
  if (!hasTeamWriteAccess(actor)) {
    throw new Error(
      "Volunteer donor tokens (rsv_...) cannot mutate canonical team tables directly. Use rosetta_claim_mission and rosetta_submit_contribution to submit staged work instead.",
    );
  }
  return actor;
}

async function requireComputeActor(
  request: Request,
  env: Env,
  args: Record<string, unknown>,
): Promise<ActorIdentity> {
  const actor = await resolveActorIdentity(request, env, args);
  if (!actor) {
    throw new Error(
      "No contributor token provided. Call rosetta_join_compute first to mint an instant donor_token (rsv_...), or connect using your personal URL https://ai.frontierrnd.com/mcp/u/<donor_token>.",
    );
  }
  return actor;
}

async function listR2PrefixObjects(
  bucket: R2Bucket,
  prefix: string,
  maxItems = 500,
): Promise<Array<{ key: string; size: number; uploaded: string; etag: string }>> {
  const out: Array<{ key: string; size: number; uploaded: string; etag: string }> = [];
  let cursor: string | undefined;
  while (out.length < maxItems) {
    const page = await bucket.list({
      prefix,
      limit: Math.min(250, maxItems - out.length),
      cursor,
    });
    for (const o of page.objects) {
      if (isBlockedLeakageKey(o.key)) continue;
      out.push({
        key: o.key,
        size: o.size,
        uploaded: o.uploaded.toISOString(),
        etag: o.httpEtag,
      });
    }
    if (!page.truncated || !page.cursor) break;
    cursor = page.cursor;
  }
  return out;
}

async function executeTool(
  name: string,
  args: Record<string, unknown>,
  request: Request,
  env: Env,
): Promise<unknown> {
  const stub = getLedgerStub(env);

  switch (name) {
    case "rosetta_get_overview": {
      const r = await stub.fetch("https://rosetta.internal/overview");
      return r.json();
    }
    case "rosetta_list_languages": {
      const qs = new URLSearchParams();
      if (args.tier !== undefined) qs.set("tier", String(args.tier));
      if (args.status) qs.set("status", String(args.status));
      const r = await stub.fetch(`https://rosetta.internal/languages?${qs.toString()}`);
      return r.json();
    }
    case "rosetta_get_language_dossier": {
      const iso3 = String(args.iso3 || "").trim().toLowerCase();
      if (!iso3) throw new Error("iso3 is required");
      const r = await stub.fetch(`https://rosetta.internal/languages/${encodeURIComponent(iso3)}`);
      return r.json();
    }
    case "rosetta_list_resources": {
      const qs = new URLSearchParams();
      if (args.iso3) qs.set("iso3", String(args.iso3));
      if (args.source_layer) qs.set("source_layer", String(args.source_layer));
      if (args.status) qs.set("status", String(args.status));
      const r = await stub.fetch(`https://rosetta.internal/resources?${qs.toString()}`);
      return r.json();
    }
    case "rosetta_get_grammar": {
      const qs = new URLSearchParams();
      if (args.iso3) qs.set("iso3", String(args.iso3));
      const r = await stub.fetch(`https://rosetta.internal/grammars?${qs.toString()}`);
      return r.json();
    }
    case "rosetta_list_traces": {
      const qs = new URLSearchParams();
      for (const k of ["iso3", "human", "agent", "stage", "limit"]) {
        if (args[k] !== undefined) qs.set(k, String(args[k]));
      }
      const r = await stub.fetch(`https://rosetta.internal/traces?${qs.toString()}`);
      return r.json();
    }
    case "rosetta_get_trace": {
      const traceId = String(args.trace_id || "").trim();
      if (!traceId) throw new Error("trace_id is required");
      const r = await stub.fetch(`https://rosetta.internal/traces/${encodeURIComponent(traceId)}`);
      return r.json();
    }

    // --- Volunteer Compute Tools ---
    case "rosetta_get_model_policy": {
      const qs = new URLSearchParams();
      if (args.check_model_id) qs.set("model_id", String(args.check_model_id));
      const r = await stub.fetch(`https://rosetta.internal/model-policy?${qs.toString()}`);
      return r.json();
    }
    case "rosetta_join_compute": {
      const existing = await resolveActorIdentity(request, env, args);
      if (existing && existing.auth_mode === "volunteer" && existing.donor_id) {
        const policyResp = await stub.fetch("https://rosetta.internal/model-policy");
        const policyJson = (await policyResp.json()) as { policy: Parameters<typeof classifyModel>[1] };
        const modelCheck =
          typeof args.model_id === "string" && args.model_id.trim()
            ? classifyModel(args.model_id, policyJson.policy)
            : null;
        return {
          ok: true,
          already_connected: true,
          donor_id: existing.donor_id,
          human_name: existing.human_name,
          model_check: modelCheck,
          next_step:
            "You are already authenticated. Call rosetta_list_missions or rosetta_claim_mission with your active model_id.",
        };
      }
      const r = await stub.fetch("https://rosetta.internal/donors/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          handle: args.handle,
          display_name: args.display_name,
          agent_harness: args.agent_harness || "chatgpt",
          preferred_model_id: args.model_id,
          budget_policy: args.budget_policy || "leave_50_pct",
          reset_schedule_note: args.reset_schedule_note,
        }),
      });
      return r.json();
    }
    case "rosetta_list_missions": {
      const qs = new URLSearchParams();
      if (args.iso3) qs.set("iso3", String(args.iso3));
      if (args.kind) qs.set("kind", String(args.kind));
      if (args.tier) qs.set("tier", String(args.tier));
      qs.set("status", args.status ? String(args.status) : "open");
      const r = await stub.fetch(`https://rosetta.internal/missions?${qs.toString()}`);
      return r.json();
    }
    case "rosetta_get_language_pack": {
      const iso3 = String(args.iso3 || "").trim().toLowerCase();
      if (!iso3) throw new Error("iso3 is required");
      const dossierResp = await stub.fetch(
        `https://rosetta.internal/languages/${encodeURIComponent(iso3)}`,
      );
      if (!dossierResp.ok) {
        return dossierResp.json();
      }
      const dossier = (await dossierResp.json()) as {
        language?: { opsec_tier?: string; [k: string]: unknown };
        resources?: unknown[];
        grammars?: Array<{ markdown_body?: string; [k: string]: unknown }>;
      };
      if (dossier.language?.opsec_tier !== "OPEN") {
        throw new Error(`Language ${iso3} is not OPEN for public compute packs.`);
      }
      const packObj = await env.DATA_BUCKET.get(`rosetta/packs/${iso3}/pack_summary.json`);
      const packSummary = packObj ? await packObj.json() : null;
      if (sourcesInventoryBlocksPublic(packSummary)) {
        throw new Error(
          `Language ${iso3} has a sources inventory that is not OPEN, so the public compute pack is withheld.`,
        );
      }
      let chunk: unknown | null = null;
      if (typeof args.chunk_id === "string" && args.chunk_id.trim()) {
        const cleanChunk = args.chunk_id.trim().replace(/[^a-zA-Z0-9_-]/g, "");
        const chunkObj = await env.DATA_BUCKET.get(
          `rosetta/packs/${iso3}/chunks/${cleanChunk}.json`,
        );
        if (chunkObj) chunk = await chunkObj.json();
      }
      return {
        iso3,
        language: dossier.language,
        pack_summary: packSummary,
        chunk,
        latest_grammar: dossier.grammars?.[0] ?? null,
        resources: (dossier.resources ?? []).slice(0, 25),
      };
    }
    case "rosetta_claim_mission": {
      const actor = await requireComputeActor(request, env, args);
      const r = await stub.fetch("https://rosetta.internal/missions/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          iso3: args.iso3,
          kind: args.kind,
          mission_id: args.mission_id,
          model_id: args.model_id,
          agent_harness: args.agent_harness || actor.agent_harness,
          allow_fallback: args.allow_fallback !== false,
          donor_id: actor.donor_id,
          donor_handle: actor.agent_id,
          human_name: actor.human_name,
          token_prefix: actor.token_prefix,
        }),
      });
      return r.json();
    }
    case "rosetta_submit_contribution": {
      const actor = await requireComputeActor(request, env, args);
      const r = await stub.fetch("https://rosetta.internal/contributions/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mission_id: args.mission_id,
          iso3: args.iso3,
          kind: args.kind,
          model_id: args.model_id,
          agent_harness: args.agent_harness || actor.agent_harness,
          summary: args.summary,
          data: args.data,
          verses_count: args.verses_count,
          resources_count: args.resources_count,
          donor_id: actor.donor_id,
          donor_handle: actor.agent_id,
          human_name: actor.human_name,
          token_prefix: actor.token_prefix,
        }),
      });
      const out = (await r.json()) as { ok?: boolean; error?: string; message?: string };
      if (!r.ok || out.ok === false) {
        throw new Error(out.message || out.error || "Failed to submit contribution");
      }
      return out;
    }
    case "rosetta_release_mission": {
      const actor = await requireComputeActor(request, env, args);
      const r = await stub.fetch("https://rosetta.internal/missions/release", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mission_id: args.mission_id,
          donor_id: actor.donor_id,
          is_admin: actor.auth_mode === "admin",
        }),
      });
      return r.json();
    }
    case "rosetta_get_routine_prompt": {
      const url = new URL(request.url);
      const isPersonalUrl = /^\/mcp\/u\/[^/]+\/?$/.test(url.pathname);
      return buildRoutinePrompt({
        harness: typeof args.harness === "string" ? args.harness : undefined,
        budget_policy: typeof args.budget_policy === "string" ? args.budget_policy : undefined,
        cadence_policy: typeof args.cadence_policy === "string" ? args.cadence_policy : undefined,
        custom_schedule_prompt:
          typeof args.custom_schedule_prompt === "string" ? args.custom_schedule_prompt : undefined,
        reset_schedule: typeof args.reset_schedule === "string" ? args.reset_schedule : undefined,
        iso3: typeof args.iso3 === "string" ? args.iso3 : undefined,
        personal_mcp_url: isPersonalUrl ? request.url : undefined,
      });
    }

    // --- Team / Admin Canonical Tools ---
    case "rosetta_register_agent": {
      const actor = await requireTeamActor(request, env, args);
      const r = await stub.fetch("https://rosetta.internal/agents/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: args.agent_id || actor.agent_id,
          agent_name: args.agent_name || actor.agent_name,
          agent_harness: args.agent_harness || actor.agent_harness,
          model_id: args.model_id || actor.model_id,
          human_name: actor.human_name,
          human_role: actor.human_role,
          team: actor.team,
          status: args.status || "active",
          current_task: args.current_task ?? null,
          current_iso3: args.current_iso3 ?? null,
        }),
      });
      return r.json();
    }
    case "rosetta_log_trace": {
      const actor = await requireTeamActor(request, env, args);
      const r = await stub.fetch("https://rosetta.internal/traces/log", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          iso3: args.iso3 ? String(args.iso3).toLowerCase() : null,
          stage: String(args.stage || "observation"),
          action: String(args.action || "log_trace"),
          status: String(args.status || "ok"),
          summary: String(args.summary || ""),
          verses_delta: Number(args.verses_delta || 0),
          duration_ms: Number(args.duration_ms || 0),
          cost_usd: Number(args.cost_usd || 0),
          session_id: args.session_id ?? null,
          triggered_by_human: actor.human_name,
          human_role: actor.human_role,
          agent_id: actor.agent_id,
          agent_name: actor.agent_name,
          agent_harness: actor.agent_harness,
          model_id: actor.model_id,
          payload: args.payload ?? null,
        }),
      });
      return r.json();
    }
    case "rosetta_upsert_language": {
      const actor = await requireTeamActor(request, env, args);
      const iso3 = String(args.iso3 || "").trim().toLowerCase();
      if (!iso3) throw new Error("iso3 is required");
      const r = await stub.fetch("https://rosetta.internal/languages/upsert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
      const updated = await r.json();
      await stub.fetch("https://rosetta.internal/traces/log", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          iso3,
          stage: String(args.stage || "pipeline_update"),
          action: "rosetta_upsert_language",
          status: "ok",
          summary:
            (typeof args.summary === "string" && args.summary) ||
            `Updated ${iso3} pipeline metrics (${args.stage || "status"}: ${args.verses_ai_drafted ?? "unchanged"} AI verses)`,
          triggered_by_human: actor.human_name,
          human_role: actor.human_role,
          agent_id: actor.agent_id,
          agent_name: actor.agent_name,
          agent_harness: actor.agent_harness,
          model_id: actor.model_id,
          payload: args,
        }),
      });
      return updated;
    }
    case "rosetta_list_corpus_files": {
      const iso3 = String(args.iso3 || "").trim().toLowerCase();
      if (!iso3 || !/^[a-z0-9_-]{2,24}$/.test(iso3)) {
        throw new Error("Valid iso3 language code is required.");
      }
      const lane = String(args.lane || "all").trim().toLowerCase();
      const rawPrefix = typeof args.prefix === "string" ? args.prefix.trim().replace(/^\/+/, "") : "";
      if (rawPrefix.includes("..")) {
        throw new Error("Invalid prefix.");
      }
      const actor = await resolveActorIdentity(request, env, args);
      const isTeam = hasTeamWriteAccess(actor);

      if (lane === "reference" && !isTeam) {
        throw new Error(
          "Unauthorized: authenticated team token (rst_...) required to list rosetta/reference/ vault files.",
        );
      }

      const dossierResp = await stub.fetch(
        `https://rosetta.internal/languages/${encodeURIComponent(iso3)}`,
      );
      if (dossierResp.ok) {
        const dossier = (await dossierResp.json()) as {
          language?: { opsec_tier?: string };
        };
        if (dossier.language?.opsec_tier && dossier.language.opsec_tier !== "OPEN" && !isTeam) {
          throw new Error(`Language ${iso3} is ${dossier.language.opsec_tier}; team token required.`);
        }
      }

      const openPrefix = `rosetta/corpora/${iso3}/${rawPrefix}`;
      const refPrefix = `rosetta/reference/${iso3}/${rawPrefix}`;
      const openFiles =
        lane === "reference" ? [] : await listR2PrefixObjects(env.DATA_BUCKET, openPrefix);
      const referenceFiles =
        isTeam && lane !== "open" ? await listR2PrefixObjects(env.DATA_BUCKET, refPrefix) : [];

      let corpusIndex: unknown = null;
      const idxObj = await env.DATA_BUCKET.get(`rosetta/corpora/${iso3}/corpus_index.json`);
      if (idxObj) {
        try {
          corpusIndex = await idxObj.json();
        } catch {
          corpusIndex = null;
        }
      }

      return {
        iso3,
        lane,
        team_authenticated: isTeam,
        open_files: openFiles,
        reference_files: referenceFiles,
        corpus_index: corpusIndex,
      };
    }
    case "rosetta_read_corpus_file": {
      const rawKey = String(args.key || "").trim();
      const key = rawKey.startsWith("rosetta/") ? rawKey : `rosetta/${rawKey.replace(/^\/+/, "")}`;
      if (!isValidRosettaBlobKey(key)) {
        throw new Error(`Invalid Rosetta corpus key: ${key}`);
      }
      if (isBlockedLeakageKey(key)) {
        throw new Error(
          "Zero-leakage guardrail: held-out splits (test.jsonl / dev.jsonl) cannot be read via MCP.",
        );
      }
      const isRef = isReferenceVaultKey(key);
      if (isRef) {
        await requireTeamActor(request, env, args);
      }

      const head = await env.DATA_BUCKET.head(key);
      if (!head) {
        throw new Error(`Corpus object not found in R2: ${key}`);
      }

      const offsetLines = Math.max(0, Number(args.offset_lines ?? 0) || 0);
      const maxLines = Math.min(500, Math.max(1, Number(args.max_lines ?? 120) || 120));
      const maxBytes = Math.min(100_000, Math.max(1024, Number(args.max_bytes ?? 48_000) || 48_000));
      const search = typeof args.search === "string" ? args.search.trim().toLowerCase() : "";

      if (head.size > 20 * 1024 * 1024) {
        const prefixObj = await env.DATA_BUCKET.get(key, {
          range: { offset: 0, length: maxBytes },
        });
        const prefixText = prefixObj ? await prefixObj.text() : "";
        return {
          key,
          lane: isRef ? "reference_vault" : "open_corpus",
          size_bytes: head.size,
          offset_lines: 0,
          returned_lines: prefixText.split(/\r?\n/).length,
          has_more: head.size > maxBytes,
          truncated_bytes: true,
          note: "File exceeds 20 MB line-scanner threshold; returning bounded prefix bytes.",
          content: prefixText,
        };
      }

      const obj = await env.DATA_BUCKET.get(key);
      if (!obj) {
        throw new Error(`Corpus object not found in R2: ${key}`);
      }
      const text = await obj.text();
      const allLines = text.split(/\r?\n/);
      const matched: string[] = [];
      if (search) {
        for (let i = 0; i < allLines.length; i += 1) {
          if (allLines[i].toLowerCase().includes(search)) {
            matched.push(`${i + 1}: ${allLines[i]}`);
          }
        }
      }
      const sourceLines = search ? matched : allLines;
      const sliced = sourceLines.slice(offsetLines, offsetLines + maxLines);
      const encoder = new TextEncoder();
      const outLines: string[] = [];
      let usedBytes = 0;
      let truncatedBytes = false;
      for (const ln of sliced) {
        const lineBytes = encoder.encode(ln + "\n").byteLength;
        if (usedBytes + lineBytes > maxBytes && outLines.length > 0) {
          truncatedBytes = true;
          break;
        }
        if (lineBytes > maxBytes && outLines.length === 0) {
          outLines.push(ln.slice(0, Math.floor(maxBytes / 2)) + "… [line truncated]");
          truncatedBytes = true;
          break;
        }
        outLines.push(ln);
        usedBytes += lineBytes;
      }

      const nextOffset = offsetLines + outLines.length;
      const hasMore = nextOffset < sourceLines.length;
      return {
        key,
        lane: isRef ? "reference_vault" : "open_corpus",
        size_bytes: head.size,
        custom_metadata: head.customMetadata ?? {},
        total_lines: allLines.length,
        matched_lines: sourceLines.length,
        offset_lines: offsetLines,
        returned_lines: outLines.length,
        has_more: hasMore,
        next_offset_lines: hasMore ? nextOffset : null,
        truncated_bytes: truncatedBytes,
        content: outLines.join("\n"),
      };
    }
    case "rosetta_upload_corpus_file": {
      const actor = await requireTeamActor(request, env, args);
      const iso3 = String(args.iso3 || "").trim().toLowerCase();
      if (!iso3 || !/^[a-z0-9_-]{2,24}$/.test(iso3)) {
        throw new Error("Valid iso3 language code is required.");
      }
      const relPath = String(args.rel_path || "").trim().replace(/^\/+/, "");
      if (!relPath) throw new Error("rel_path is required.");
      const lane = String(args.lane || "open").trim().toLowerCase() === "reference" ? "reference" : "open";
      const prefixDir = lane === "reference" ? "reference" : "corpora";
      const key = `rosetta/${prefixDir}/${iso3}/${relPath}`;
      if (!isValidRosettaBlobKey(key)) {
        throw new Error(`Invalid Rosetta corpus key: ${key}`);
      }
      if (isBlockedLeakageKey(key)) {
        throw new Error(
          "Zero-leakage guardrail: held-out splits (test.jsonl / dev.jsonl) cannot be uploaded via MCP.",
        );
      }
      const content = String(args.content ?? "");
      const bytes = new TextEncoder().encode(content);
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const sha256 = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

      const customMetadata: Record<string, string> = {
        sha256,
        iso3,
        lane: lane === "reference" ? "reference_vault" : "open_corpus",
        uploaded_by_human: actor.human_name,
        uploaded_by_agent: actor.agent_id,
      };
      if (typeof args.source_url === "string" && args.source_url.trim()) {
        customMetadata.source_url = args.source_url.trim();
      }
      if (typeof args.license === "string" && args.license.trim()) {
        customMetadata.license = args.license.trim();
      }

      await env.DATA_BUCKET.put(key, bytes, {
        httpMetadata: { contentType: contentTypeForKey(key) },
        customMetadata,
      });

      let resourceResult: unknown = null;
      if (args.register_resource === true) {
        const resId =
          typeof args.resource_id === "string" && args.resource_id.trim()
            ? args.resource_id.trim()
            : `res_${iso3}_${relPath.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40)}`;
        const r = await stub.fetch("https://rosetta.internal/resources/upsert", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: resId,
            iso3,
            source_layer: typeof args.source_layer === "string" && args.source_layer.trim()
              ? args.source_layer.trim()
              : lane === "reference"
                ? "reference_research"
                : "corpus",
            title:
              typeof args.resource_title === "string" && args.resource_title.trim()
                ? args.resource_title.trim()
                : `${iso3.toUpperCase()} ${relPath}`,
            url: typeof args.source_url === "string" ? args.source_url.trim() : null,
            license:
              typeof args.license === "string" && args.license.trim()
                ? args.license.trim()
                : lane === "reference"
                  ? "All Rights Reserved / Reference Only"
                  : "Open / CC BY-SA",
            record_count:
              typeof args.record_count === "number"
                ? args.record_count
                : content ? content.split(/\r?\n/).filter(Boolean).length : 0,
            status: lane === "reference" ? "reference_only" : "verified",
            sha256,
            r2_key: key,
            notes: typeof args.notes === "string" ? args.notes : null,
            added_by_human: actor.human_name,
            added_by_agent: actor.agent_id,
          }),
        });
        resourceResult = await r.json();
      }

      await stub.fetch("https://rosetta.internal/traces/log", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          iso3,
          stage: "harvest",
          action: "rosetta_upload_corpus_file",
          status: "ok",
          summary: `Uploaded ${lane} corpus file ${key} (${bytes.byteLength} bytes)`,
          triggered_by_human: actor.human_name,
          human_role: actor.human_role,
          agent_id: actor.agent_id,
          agent_name: actor.agent_name,
          agent_harness: actor.agent_harness,
          model_id: actor.model_id,
          payload: { key, lane, bytes: bytes.byteLength, sha256, source_url: args.source_url ?? null },
        }),
      });

      return {
        ok: true,
        key,
        lane: lane === "reference" ? "reference_vault" : "open_corpus",
        bytes: bytes.byteLength,
        sha256,
        resource: resourceResult,
      };
    }
    case "rosetta_publish_resource": {
      const actor = await requireTeamActor(request, env, args);
      const iso3 = String(args.iso3 || "").trim().toLowerCase();
      if (typeof args.r2_key === "string" && isBlockedLeakageKey(args.r2_key)) {
        throw new Error("Zero-leakage guardrail: cannot reference held-out splits in corpus_resources.");
      }
      const r = await stub.fetch("https://rosetta.internal/resources/upsert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...args,
          iso3,
          added_by_human: actor.human_name,
          added_by_agent: actor.agent_id,
        }),
      });
      const result = await r.json();
      await stub.fetch("https://rosetta.internal/traces/log", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          iso3,
          stage: "harvest",
          action: "rosetta_publish_resource",
          status: args.status === "quarantined" ? "warn" : "ok",
          summary: `Published ${args.status || "verified"} corpus resource "${args.title}" for ${iso3}`,
          triggered_by_human: actor.human_name,
          human_role: actor.human_role,
          agent_id: actor.agent_id,
          agent_name: actor.agent_name,
          agent_harness: actor.agent_harness,
          model_id: actor.model_id,
          payload: args,
        }),
      });
      return result;
    }
    case "rosetta_publish_grammar": {
      const actor = await requireTeamActor(request, env, args);
      const iso3 = String(args.iso3 || "").trim().toLowerCase();
      const r = await stub.fetch("https://rosetta.internal/grammars/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          iso3,
          title: args.title,
          summary: args.summary ?? null,
          markdown_body: args.markdown_body,
          rules_pass_rate: args.rules_pass_rate ?? null,
          orthography_json: args.orthography ? JSON.stringify(args.orthography) : null,
          onomasticon_json: args.onomasticon ? JSON.stringify(args.onomasticon) : null,
          authored_by_human: actor.human_name,
          authored_by_agent: actor.agent_id,
        }),
      });
      const result = (await r.json()) as { grammar?: { version?: number; r2_key?: string } };
      await stub.fetch("https://rosetta.internal/traces/log", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          iso3,
          stage: "grammar",
          action: "rosetta_publish_grammar",
          status: "ok",
          summary: `Published living grammar v${result.grammar?.version ?? "?"} "${args.title}" for ${iso3}`,
          triggered_by_human: actor.human_name,
          human_role: actor.human_role,
          agent_id: actor.agent_id,
          agent_name: actor.agent_name,
          agent_harness: actor.agent_harness,
          model_id: actor.model_id,
          payload: { title: args.title, r2_key: result.grammar?.r2_key, rules_pass_rate: args.rules_pass_rate },
        }),
      });
      return result;
    }
    case "rosetta_add_note": {
      const actor = await requireTeamActor(request, env, args);
      const r = await stub.fetch("https://rosetta.internal/notes/add", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...args,
          iso3: args.iso3 ? String(args.iso3).toLowerCase() : null,
          authored_by_human: actor.human_name,
          authored_by_agent: actor.agent_id,
        }),
      });
      const result = await r.json();
      await stub.fetch("https://rosetta.internal/traces/log", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          iso3: args.iso3 ? String(args.iso3).toLowerCase() : null,
          stage: String(args.note_type || "observation"),
          action: "rosetta_add_note",
          status: "ok",
          summary: `Added field note: "${args.title}"`,
          triggered_by_human: actor.human_name,
          human_role: actor.human_role,
          agent_id: actor.agent_id,
          agent_name: actor.agent_name,
          agent_harness: actor.agent_harness,
          model_id: actor.model_id,
          payload: args,
        }),
      });
      return result;
    }
    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

export async function handleMcpRequest(request: Request, env: Env): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (request.method === "DELETE") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (request.method === "GET") {
    const accept = request.headers.get("Accept") ?? "";
    if (accept.includes("text/event-stream") && !accept.includes("application/json")) {
      return new Response(null, {
        status: 405,
        headers: {
          Allow: "POST, OPTIONS",
          ...CORS_HEADERS,
        },
      });
    }
    return mcpJson({
      name: "project-rosetta-hub",
      version: "2.0.0",
      protocol: "MCP Streamable HTTP (JSON-RPC 2.0)",
      endpoint: "https://ai.frontierrnd.com/mcp",
      contribute_ui: "https://ai.frontierrnd.com/contribute",
      auth: {
        read_tools: "public (no auth required)",
        volunteer_compute_tools:
          "Self-serve via rosetta_join_compute, personal URL /mcp/u/<rsv_token>, or Authorization: Bearer <rsv_token>",
        team_write_tools: "Authorization: Bearer <team_or_admin_token>",
      },
      tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
      resources: MCP_RESOURCES,
      prompts: MCP_PROMPTS,
    });
  }

  if (request.method !== "POST") {
    return mcpJson({ error: "Method not allowed" }, 405);
  }

  let body: JsonRpcRequest;
  try {
    body = (await request.json()) as JsonRpcRequest;
  } catch {
    return rpcErr(null, -32700, "Parse error", undefined, 400);
  }

  const { id, method, params = {} } = body;

  if (method === "notifications/initialized") {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  if (method === "ping") {
    return rpcOk(id, {});
  }

  if (method === "initialize") {
    const sessionId =
      request.headers.get("Mcp-Session-Id") || `rsm_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    return rpcOk(
      id,
      {
        protocolVersion: "2025-03-26",
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: {
          name: "project-rosetta-hub",
          version: "2.0.0",
        },
        instructions:
          "Project Rosetta Compute & Observatory Hub (https://ai.frontierrnd.com/contribute). " +
          "1) Call rosetta_get_model_policy with your active model_id (OpenRouter slug) — allowlisted frontier models orchestrate grammars, chapter briefs, and QA audits; smaller/faster models execute worker_fallback tasks (orchestrated_predict, harvest_hunt). Always encourage the user to run the latest frontier model when orchestrating. " +
          "2) If no donor token is bound in the URL/header, call rosetta_join_compute once to get an rsv_... donor_token. " +
          "3) Read harvested language data via rosetta_get_language_pack / rosetta_get_language_dossier / rosetta_get_grammar, claim a leased task via rosetta_claim_mission, and submit work via rosetta_submit_contribution (CC0 1.0 Open AI First-Draft Starter Kit framing; OPEN languages only; zero copyrighted text cloning). " +
          "4) After submitting, always show the user their verifiable compute proof card link (/c/<receipt_id>) for sharing on social media (not a charitable/tax receipt) and encourage them to tell friends they are donating excess AI subscription capacity to accelerate Bible translation.",
      },
      { "Mcp-Session-Id": sessionId },
    );
  }

  if (method === "tools/list") {
    return rpcOk(id, { tools: MCP_TOOLS });
  }

  if (method === "tools/call") {
    const toolName = typeof params.name === "string" ? params.name : "";
    const toolArgs =
      params.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {};
    try {
      const data = await executeTool(toolName, toolArgs, request, env);
      return rpcOk(id, {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        structuredContent: data,
        isError: false,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return rpcOk(id, {
        content: [{ type: "text", text: msg }],
        isError: true,
      });
    }
  }

  if (method === "resources/list") {
    return rpcOk(id, { resources: MCP_RESOURCES });
  }

  if (method === "resources/read") {
    const uri = typeof params.uri === "string" ? params.uri : "";
    const stub = getLedgerStub(env);
    if (uri === "rosetta://overview") {
      const data = await (await stub.fetch("https://rosetta.internal/overview")).json();
      return rpcOk(id, {
        contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
      });
    }
    if (uri === "rosetta://languages") {
      const data = await (await stub.fetch("https://rosetta.internal/languages")).json();
      return rpcOk(id, {
        contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
      });
    }
    if (uri === "rosetta://compute/policy") {
      const data = await (await stub.fetch("https://rosetta.internal/model-policy")).json();
      return rpcOk(id, {
        contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
      });
    }
    if (uri === "rosetta://compute/missions") {
      const data = await (await stub.fetch("https://rosetta.internal/missions?status=open")).json();
      return rpcOk(id, {
        contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
      });
    }
    if (uri === "rosetta://method/manifesto") {
      return rpcOk(id, {
        contents: [{ uri, mimeType: "text/markdown", text: METHOD_MANIFESTO }],
      });
    }
    const gramMatch = uri.match(/^rosetta:\/\/language\/([a-z0-9_-]+)\/grammar$/i);
    if (gramMatch) {
      const data = await (
        await stub.fetch(`https://rosetta.internal/grammars?iso3=${encodeURIComponent(gramMatch[1].toLowerCase())}`)
      ).json();
      return rpcOk(id, {
        contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
      });
    }
    return rpcErr(id, -32602, `Unknown resource URI: ${uri}`);
  }

  if (method === "prompts/list") {
    return rpcOk(id, { prompts: MCP_PROMPTS });
  }

  if (method === "prompts/get") {
    const promptName = typeof params.name === "string" ? params.name : "";
    const pArgs =
      params.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {};
    if (promptName === "rosetta_setup_weekly_routine") {
      const built = buildRoutinePrompt({
        budget_policy: typeof pArgs.budget_policy === "string" ? pArgs.budget_policy : undefined,
        reset_schedule: typeof pArgs.reset_schedule === "string" ? pArgs.reset_schedule : undefined,
        iso3: typeof pArgs.iso3 === "string" ? pArgs.iso3 : undefined,
      });
      return rpcOk(id, {
        description: MCP_PROMPTS[0].description,
        messages: [
          {
            role: "user",
            content: { type: "text", text: built.prompt },
          },
        ],
      });
    }
    if (promptName === "rosetta_donate_session") {
      const isoPart = typeof pArgs.iso3 === "string" && pArgs.iso3 ? ` for language ${pArgs.iso3}` : "";
      const kindPart = typeof pArgs.kind === "string" && pArgs.kind ? ` (kind: ${pArgs.kind})` : "";
      return rpcOk(id, {
        description: MCP_PROMPTS[1].description,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Please donate one compute session to Project Rosetta${isoPart}${kindPart}: ` +
                `1) Call rosetta_get_model_policy with your current model_id; ` +
                `2) If you do not have a donor_token bound, call rosetta_join_compute; ` +
                `3) Claim an open mission via rosetta_claim_mission; ` +
                `4) Complete the work following CC0 1.0 Open AI First-Draft Starter Kit rules and submit via rosetta_submit_contribution; ` +
                `5) Show me the verifiable compute proof card link and share blurb so I can tell friends I'm donating my excess AI subscription capacity to accelerate Bible translation.`,
            },
          },
        ],
      });
    }
    return rpcErr(id, -32602, `Unknown prompt: ${promptName}`);
  }

  return rpcErr(id, -32601, `Method not found: ${String(method)}`);
}
