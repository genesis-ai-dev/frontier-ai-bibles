import { getLedgerStub, resolveActorIdentity } from "./rosetta-auth";
import type { ActorIdentity, Env } from "./rosetta-types";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Accept, Mcp-Session-Id, X-Rosetta-Human, X-Rosetta-Agent, X-Rosetta-Model, X-Rosetta-Harness",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function mcpJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

function rpcOk(id: string | number | null | undefined, result: unknown): Response {
  return mcpJson({ jsonrpc: "2.0", id: id ?? null, result });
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
        status: { type: "string", description: "Filter by status (e.g. aquilla_live, in_progress, queued)" },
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
        iso3: { type: "string", description: "ISO 639-3 language code (e.g. mgh, bjn, kde)" },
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
  {
    name: "rosetta_register_agent",
    description:
      "[Auth Required] Register or heartbeat an autonomous agent under a verified team member's agency so the live dashboard shows who is triggering work.",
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
      "[Auth Required] Record an immutable, SHA-256-verified execution trace to R2 and SQLite with explicit human sponsor and agent identity.",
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
      "[Auth Required] Create or update a language's metadata, pipeline stage, verses drafted, 7-layer QA metrics, velocity, Aquilla workspace URL, or DMM ownership status, and automatically log a trace.",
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
    name: "rosetta_publish_resource",
    description:
      "[Auth Required] Register or update a harvested public corpus resource (and optional contamination/quarantine status) with attribution.",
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
        status: { type: "string", enum: ["verified", "quarantined", "cataloged"] },
        notes: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rosetta_publish_grammar",
    description:
      "[Auth Required] Publish a new versioned living grammar dossier to R2 + SQLite with optional orthography/onomasticon profiles and validation pass rate.",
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
      "[Auth Required] Attach a public field note, corpus observation, grammar finding, or DMM validation note attributed to your human+agent agency.",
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
    uri: "rosetta://method/manifesto",
    name: "Project Rosetta Method & Pre-Owner Proof Charter",
    description: "How the World Rosetta harvester, Dual QLoRA, 7-layer QA, CAPTCHAs, and DMM ownership flywheel work",
    mimeType: "text/markdown",
  },
];

const METHOD_MANIFESTO = `# Project Rosetta — Method & Working-in-Public Charter

1. **Goal:** Autonomous, verifiable full-Bible (66 books, ~31,102 verses) drafting and community ownership across unmet 2033 ETEN All-Access Goal (AAG) languages.
2. **Pre-Owner Proof Path:** Never wait passively for a committee before proving linguistic quality. Build falsifiable executable grammars, lock biblical proper-noun conventions (onomasticon), score every verse with 7 orthogonal zero-reference QA layers (FastIso v1.2 + FastNat 1.2 + Stat-IBM1 BT + Blind Neural BT + Key Terms + OT Parallels), and stress-test via 4-way Adversarial Agent CAPTCHAs and calibrated Human Honeypot CAPTCHAs.
3. **Garage Door Open:** Every corpus resource, contamination catch (e.g. Minangkabau text masquerading as Banjar inside OPUS), grammar revision, velocity measurement, and agent trace is logged immutably to R2 + SQLite with explicit human sponsor + agent attribution.
4. **Community Ownership Flywheel:** AI drafts enter Aquilla (virtualized BSB source cells) and LangQuest transparently as Open AI First-Draft Starter Kits. When local DMM believers edit ~500–1,000 verses and ratify key terms, a 15-minute LoRA refresh propagates their voice across all 30,000+ verses.
`;

async function requireActor(
  request: Request,
  env: Env,
  args: Record<string, unknown>,
): Promise<ActorIdentity> {
  const actor = await resolveActorIdentity(request, env, args);
  if (!actor) {
    throw new Error(
      "Unauthorized: provide Authorization: Bearer <team_or_admin_token> to execute Project Rosetta write tools.",
    );
  }
  return actor;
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
    case "rosetta_register_agent": {
      const actor = await requireActor(request, env, args);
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
      const actor = await requireActor(request, env, args);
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
      const actor = await requireActor(request, env, args);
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
    case "rosetta_publish_resource": {
      const actor = await requireActor(request, env, args);
      const iso3 = String(args.iso3 || "").trim().toLowerCase();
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
      const actor = await requireActor(request, env, args);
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
      const actor = await requireActor(request, env, args);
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

  if (request.method === "GET") {
    return mcpJson({
      name: "project-rosetta-hub",
      version: "1.0.0",
      protocol: "MCP Streamable HTTP (JSON-RPC 2.0)",
      endpoint: "https://ai.frontierrnd.com/mcp",
      auth: {
        read_tools: "public (no auth required)",
        write_tools: "Authorization: Bearer <team_token> (binds human sponsor + agent provenance)",
      },
      tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
      resources: MCP_RESOURCES,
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
    return rpcOk(id, {
      protocolVersion: "2025-03-26",
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
      },
      serverInfo: {
        name: "project-rosetta-hub",
        version: "1.0.0",
      },
      instructions:
        "Project Rosetta Observatory MCP Hub. Public read tools work without credentials. Team write tools require Authorization: Bearer <token> and automatically log immutable R2 traces with your human sponsor and agent identity.",
    });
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

  return rpcErr(id, -32601, `Method not found: ${String(method)}`);
}
