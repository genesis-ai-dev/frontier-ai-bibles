import { DurableObject } from "cloudflare:workers";
import type {
  AgentRecord,
  CorpusResource,
  Env,
  FieldNote,
  GrammarVersion,
  LanguageRecord,
  RosettaSeedPayload,
  RosettaSummary,
  TraceRecord,
  VelocityPoint,
} from "./rosetta-types";

type SqlRow = Record<string, string | number | null | ArrayBuffer>;

function nowIso(): string {
  return new Date().toISOString();
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function makeId(prefix: string): string {
  const rand = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

const ACTIVE_STATUSES = new Set([
  "in_progress",
  "harvesting",
  "training",
  "drafting",
  "drafted",
  "qa_repair",
  "aquilla_live",
  "dmm_validating",
]);

const DRAFTED_STATUSES = new Set([
  "drafted",
  "aquilla_live",
  "dmm_validating",
  "complete",
]);

export class RosettaLedgerDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
    });
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS project_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS languages (
        iso3 TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        glottocode TEXT,
        tier INTEGER NOT NULL,
        tier_label TEXT,
        aag_required TEXT,
        primary_country TEXT,
        region TEXT,
        family TEXT,
        population INTEGER DEFAULT 0,
        opsec_tier TEXT DEFAULT 'OPEN',
        trade_language TEXT,
        sister_pivots_json TEXT,
        stage TEXT NOT NULL DEFAULT 'queued',
        status TEXT NOT NULL DEFAULT 'queued',
        progress_pct REAL DEFAULT 0,
        verses_human_spine INTEGER DEFAULT 0,
        verses_ai_drafted INTEGER DEFAULT 0,
        verses_total_target INTEGER DEFAULT 31102,
        green_pct REAL,
        amber_pct REAL,
        red_pct REAL,
        heldout_chrf REAL,
        captcha_pass_pct REAL,
        captcha_reject_pct REAL,
        elapsed_wall_hours REAL DEFAULT 0,
        elapsed_gpu_hours REAL DEFAULT 0,
        verses_per_hour REAL DEFAULT 0,
        aquilla_url TEXT,
        dmm_status TEXT DEFAULT 'seeking_owner',
        pilot_role TEXT,
        qa_summary_json TEXT,
        captcha_report_json TEXT,
        sample_verses_json TEXT,
        onomasticon_json TEXT,
        started_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS velocity_points (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        recorded_at TEXT NOT NULL,
        iso3 TEXT,
        label TEXT,
        cumulative_verses_drafted INTEGER NOT NULL,
        cumulative_verses_green INTEGER NOT NULL,
        languages_active INTEGER NOT NULL,
        languages_drafted INTEGER NOT NULL,
        verses_per_hour REAL NOT NULL,
        estimated_hours_per_bible REAL NOT NULL,
        notes TEXT
      );

      CREATE TABLE IF NOT EXISTS corpus_resources (
        id TEXT PRIMARY KEY,
        iso3 TEXT NOT NULL,
        source_layer TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT,
        license TEXT,
        record_count INTEGER DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'verified',
        sha256 TEXT,
        r2_key TEXT,
        notes TEXT,
        added_by_human TEXT NOT NULL,
        added_by_agent TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS grammars (
        id TEXT PRIMARY KEY,
        iso3 TEXT NOT NULL,
        version INTEGER NOT NULL,
        title TEXT NOT NULL,
        summary TEXT,
        markdown_body TEXT NOT NULL,
        orthography_json TEXT,
        onomasticon_json TEXT,
        rules_pass_rate REAL,
        r2_key TEXT,
        sha256 TEXT,
        authored_by_human TEXT NOT NULL,
        authored_by_agent TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS field_notes (
        id TEXT PRIMARY KEY,
        iso3 TEXT,
        resource_id TEXT,
        grammar_id TEXT,
        note_type TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        authored_by_human TEXT NOT NULL,
        authored_by_agent TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        agent_id TEXT PRIMARY KEY,
        agent_name TEXT NOT NULL,
        agent_harness TEXT NOT NULL,
        model_id TEXT,
        human_name TEXT NOT NULL,
        human_role TEXT,
        team TEXT DEFAULT 'Frontier R&D',
        status TEXT DEFAULT 'idle',
        current_task TEXT,
        current_iso3 TEXT,
        total_traces INTEGER DEFAULT 0,
        total_verses_logged INTEGER DEFAULT 0,
        last_seen_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_tokens (
        token_hash TEXT PRIMARY KEY,
        token_prefix TEXT NOT NULL,
        human_name TEXT NOT NULL,
        human_role TEXT,
        team TEXT DEFAULT 'Frontier R&D',
        default_agent_id TEXT,
        default_agent_name TEXT,
        default_harness TEXT,
        scopes TEXT NOT NULL DEFAULT 'read,write,trace',
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS traces (
        trace_id TEXT PRIMARY KEY,
        iso3 TEXT,
        stage TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ok',
        triggered_by_human TEXT NOT NULL,
        human_role TEXT,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        agent_harness TEXT,
        model_id TEXT,
        session_id TEXT,
        verses_delta INTEGER DEFAULT 0,
        duration_ms INTEGER DEFAULT 0,
        cost_usd REAL DEFAULT 0,
        summary TEXT NOT NULL,
        r2_key TEXT,
        sha256 TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_traces_created ON traces(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_traces_iso3 ON traces(iso3, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_resources_iso3 ON corpus_resources(iso3);
      CREATE INDEX IF NOT EXISTS idx_grammars_iso3 ON grammars(iso3, version DESC);
    `);
  }

  private getMetaMap(): Record<string, string> {
    const rows = this.sql
      .exec<{ key: string; value: string }>("SELECT key, value FROM project_meta")
      .toArray();
    const out: Record<string, string> = {};
    for (const r of rows) out[r.key] = r.value;
    return out;
  }

  private setMeta(key: string, value: string, updatedAt = nowIso()): void {
    this.sql.exec(
      `INSERT INTO project_meta (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      value,
      updatedAt,
    );
  }

  private computeSummary(): RosettaSummary {
    const meta = this.getMetaMap();
    const langs = this.sql
      .exec<LanguageRecord & SqlRow>("SELECT * FROM languages ORDER BY tier ASC, population DESC")
      .toArray();

    let inProgress = 0;
    let drafted = 0;
    let queued = 0;
    let totalSpeakers = 0;
    let totalAiDrafted = 0;
    let totalHumanSpine = 0;
    let totalWholeBible = 0;
    let weightedGreenVerses = 0;
    let weightedGreenDenom = 0;
    let totalHours = 0;
    let completedOrDraftedCount = 0;
    let latestRate = 0;

    for (const l of langs) {
      totalSpeakers += Number(l.population || 0);
      const aiV = Number(l.verses_ai_drafted || 0);
      const humV = Number(l.verses_human_spine || 0);
      const combined = aiV + humV;
      totalAiDrafted += aiV;
      totalHumanSpine += humV;
      totalWholeBible += combined;

      if (typeof l.green_pct === "number" && combined > 0) {
        weightedGreenVerses += Math.round((l.green_pct / 100) * combined);
        weightedGreenDenom += combined;
      }

      const st = String(l.status || "queued");
      if (ACTIVE_STATUSES.has(st)) inProgress += 1;
      else if (st === "queued") queued += 1;

      if (DRAFTED_STATUSES.has(st) || aiV >= 20000) {
        drafted += 1;
        if (Number(l.elapsed_wall_hours || 0) > 0) {
          totalHours += Number(l.elapsed_wall_hours || 0);
          completedOrDraftedCount += 1;
        }
      }
      if (Number(l.verses_per_hour || 0) > latestRate) {
        latestRate = Number(l.verses_per_hour || 0);
      }
    }

    const latestVelocity = this.sql
      .exec<VelocityPoint & SqlRow>(
        "SELECT * FROM velocity_points ORDER BY recorded_at DESC, id DESC LIMIT 1",
      )
      .toArray()[0];

    const traceCountRow = this.sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM traces")
      .one();
    const resCountRow = this.sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM corpus_resources")
      .one();
    const gramCountRow = this.sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM grammars")
      .one();
    const agentCountRow = this.sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM agents")
      .one();
    const humansRow = this.sql
      .exec<{ c: number }>(
        "SELECT COUNT(DISTINCT human_name) AS c FROM (SELECT human_name FROM agents UNION SELECT triggered_by_human AS human_name FROM traces)",
      )
      .one();

    const avgHoursPerBible =
      completedOrDraftedCount > 0
        ? Number((totalHours / completedOrDraftedCount).toFixed(2))
        : Number(latestVelocity?.estimated_hours_per_bible || 6.8);

    const currentVph =
      Number(latestVelocity?.verses_per_hour || latestRate || 3140);

    return {
      project: meta.project || "Project Rosetta",
      north_star:
        meta.north_star ||
        "Autonomous 66-book Bible translation & verifiable community ownership across unmet 2033 ETEN All-Access Goal languages.",
      start_date: meta.start_date || "2026-12-01T13:50:35-06:00",
      target_year: Number(meta.target_year || 2033),
      languages_total: langs.length,
      languages_in_progress: inProgress,
      languages_drafted: drafted,
      languages_queued: queued,
      total_speakers: totalSpeakers,
      total_verses_drafted: totalAiDrafted,
      total_verses_human_spine: totalHumanSpine,
      total_verses_whole_bible: totalWholeBible,
      total_verses_verified_green: weightedGreenVerses,
      green_pct_weighted:
        weightedGreenDenom > 0
          ? Number(((weightedGreenVerses / weightedGreenDenom) * 100).toFixed(2))
          : 0,
      avg_hours_per_bible: avgHoursPerBible,
      current_verses_per_hour: currentVph,
      total_traces: Number(traceCountRow?.c || 0),
      total_resources: Number(resCountRow?.c || 0),
      total_grammars: Number(gramCountRow?.c || 0),
      active_agents: Number(agentCountRow?.c || 0),
      registered_humans: Number(humansRow?.c || 0),
      updated_at: meta.updated_at || nowIso(),
    };
  }

  private upsertLanguage(l: Partial<LanguageRecord> & { iso3: string }): void {
    const existing = this.sql
      .exec<LanguageRecord & SqlRow>(
        "SELECT * FROM languages WHERE iso3 = ?",
        l.iso3,
      )
      .toArray()[0];
    const ts = l.updated_at || nowIso();

    if (!existing) {
      this.sql.exec(
        `INSERT INTO languages (
          iso3, name, glottocode, tier, tier_label, aag_required, primary_country,
          region, family, population, opsec_tier, trade_language, sister_pivots_json,
          stage, status, progress_pct, verses_human_spine, verses_ai_drafted,
          verses_total_target, green_pct, amber_pct, red_pct, heldout_chrf,
          captcha_pass_pct, captcha_reject_pct, elapsed_wall_hours, elapsed_gpu_hours,
          verses_per_hour, aquilla_url, dmm_status, pilot_role, qa_summary_json,
          captcha_report_json, sample_verses_json, onomasticon_json, started_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        l.iso3,
        l.name ?? l.iso3.toUpperCase(),
        l.glottocode ?? null,
        l.tier ?? 1,
        l.tier_label ?? null,
        l.aag_required ?? "Full Bible",
        l.primary_country ?? null,
        l.region ?? null,
        l.family ?? null,
        l.population ?? 0,
        l.opsec_tier ?? "OPEN",
        l.trade_language ?? null,
        l.sister_pivots_json ?? null,
        l.stage ?? "queued",
        l.status ?? "queued",
        l.progress_pct ?? 0,
        l.verses_human_spine ?? 0,
        l.verses_ai_drafted ?? 0,
        l.verses_total_target ?? 31102,
        l.green_pct ?? null,
        l.amber_pct ?? null,
        l.red_pct ?? null,
        l.heldout_chrf ?? null,
        l.captcha_pass_pct ?? null,
        l.captcha_reject_pct ?? null,
        l.elapsed_wall_hours ?? 0,
        l.elapsed_gpu_hours ?? 0,
        l.verses_per_hour ?? 0,
        l.aquilla_url ?? null,
        l.dmm_status ?? "seeking_owner",
        l.pilot_role ?? null,
        l.qa_summary_json ?? null,
        l.captcha_report_json ?? null,
        l.sample_verses_json ?? null,
        l.onomasticon_json ?? null,
        l.started_at ?? null,
        ts,
      );
      return;
    }

    this.sql.exec(
      `UPDATE languages SET
        name = ?, glottocode = ?, tier = ?, tier_label = ?, aag_required = ?,
        primary_country = ?, region = ?, family = ?, population = ?, opsec_tier = ?,
        trade_language = ?, sister_pivots_json = ?, stage = ?, status = ?, progress_pct = ?,
        verses_human_spine = ?, verses_ai_drafted = ?, verses_total_target = ?,
        green_pct = ?, amber_pct = ?, red_pct = ?, heldout_chrf = ?,
        captcha_pass_pct = ?, captcha_reject_pct = ?, elapsed_wall_hours = ?,
        elapsed_gpu_hours = ?, verses_per_hour = ?, aquilla_url = ?, dmm_status = ?,
        pilot_role = ?, qa_summary_json = ?, captcha_report_json = ?,
        sample_verses_json = ?, onomasticon_json = ?, started_at = ?, updated_at = ?
      WHERE iso3 = ?`,
      l.name ?? existing.name,
      l.glottocode !== undefined ? l.glottocode : existing.glottocode,
      l.tier ?? existing.tier,
      l.tier_label !== undefined ? l.tier_label : existing.tier_label,
      l.aag_required !== undefined ? l.aag_required : existing.aag_required,
      l.primary_country !== undefined ? l.primary_country : existing.primary_country,
      l.region !== undefined ? l.region : existing.region,
      l.family !== undefined ? l.family : existing.family,
      l.population ?? existing.population,
      l.opsec_tier ?? existing.opsec_tier,
      l.trade_language !== undefined ? l.trade_language : existing.trade_language,
      l.sister_pivots_json !== undefined
        ? l.sister_pivots_json
        : existing.sister_pivots_json,
      l.stage ?? existing.stage,
      l.status ?? existing.status,
      l.progress_pct ?? existing.progress_pct,
      l.verses_human_spine ?? existing.verses_human_spine,
      l.verses_ai_drafted ?? existing.verses_ai_drafted,
      l.verses_total_target ?? existing.verses_total_target,
      l.green_pct !== undefined ? l.green_pct : existing.green_pct,
      l.amber_pct !== undefined ? l.amber_pct : existing.amber_pct,
      l.red_pct !== undefined ? l.red_pct : existing.red_pct,
      l.heldout_chrf !== undefined ? l.heldout_chrf : existing.heldout_chrf,
      l.captcha_pass_pct !== undefined
        ? l.captcha_pass_pct
        : existing.captcha_pass_pct,
      l.captcha_reject_pct !== undefined
        ? l.captcha_reject_pct
        : existing.captcha_reject_pct,
      l.elapsed_wall_hours ?? existing.elapsed_wall_hours,
      l.elapsed_gpu_hours ?? existing.elapsed_gpu_hours,
      l.verses_per_hour ?? existing.verses_per_hour,
      l.aquilla_url !== undefined ? l.aquilla_url : existing.aquilla_url,
      l.dmm_status ?? existing.dmm_status,
      l.pilot_role !== undefined ? l.pilot_role : existing.pilot_role,
      l.qa_summary_json !== undefined ? l.qa_summary_json : existing.qa_summary_json,
      l.captcha_report_json !== undefined
        ? l.captcha_report_json
        : existing.captcha_report_json,
      l.sample_verses_json !== undefined
        ? l.sample_verses_json
        : existing.sample_verses_json,
      l.onomasticon_json !== undefined
        ? l.onomasticon_json
        : existing.onomasticon_json,
      l.started_at !== undefined ? l.started_at : existing.started_at,
      ts,
      l.iso3,
    );
  }

  private upsertAgent(a: Partial<AgentRecord> & { agent_id: string }): AgentRecord {
    const ts = a.last_seen_at || nowIso();
    const existing = this.sql
      .exec<AgentRecord & SqlRow>(
        "SELECT * FROM agents WHERE agent_id = ?",
        a.agent_id,
      )
      .toArray()[0];

    if (!existing) {
      this.sql.exec(
        `INSERT INTO agents (
          agent_id, agent_name, agent_harness, model_id, human_name, human_role,
          team, status, current_task, current_iso3, total_traces, total_verses_logged,
          last_seen_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        a.agent_id,
        a.agent_name ?? a.agent_id,
        a.agent_harness ?? "mcp-http",
        a.model_id ?? null,
        a.human_name ?? "Frontier Team",
        a.human_role ?? null,
        a.team ?? "Frontier R&D",
        a.status ?? "active",
        a.current_task ?? null,
        a.current_iso3 ?? null,
        a.total_traces ?? 0,
        a.total_verses_logged ?? 0,
        ts,
        a.created_at ?? ts,
      );
    } else {
      this.sql.exec(
        `UPDATE agents SET
          agent_name = ?, agent_harness = ?, model_id = ?, human_name = ?,
          human_role = ?, team = ?, status = ?, current_task = ?, current_iso3 = ?,
          total_traces = COALESCE(?, total_traces),
          total_verses_logged = COALESCE(?, total_verses_logged),
          last_seen_at = ?
        WHERE agent_id = ?`,
        a.agent_name ?? existing.agent_name,
        a.agent_harness ?? existing.agent_harness,
        a.model_id !== undefined ? a.model_id : existing.model_id,
        a.human_name ?? existing.human_name,
        a.human_role !== undefined ? a.human_role : existing.human_role,
        a.team ?? existing.team,
        a.status ?? existing.status,
        a.current_task !== undefined ? a.current_task : existing.current_task,
        a.current_iso3 !== undefined ? a.current_iso3 : existing.current_iso3,
        a.total_traces ?? null,
        a.total_verses_logged ?? null,
        ts,
        a.agent_id,
      );
    }

    return this.sql
      .exec<AgentRecord & SqlRow>(
        "SELECT * FROM agents WHERE agent_id = ?",
        a.agent_id,
      )
      .one();
  }

  private upsertResource(r: Partial<CorpusResource> & { id: string; iso3: string }): void {
    const ts = r.created_at || nowIso();
    this.sql.exec(
      `INSERT INTO corpus_resources (
        id, iso3, source_layer, title, url, license, record_count, status,
        sha256, r2_key, notes, added_by_human, added_by_agent, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        source_layer = excluded.source_layer,
        title = excluded.title,
        url = excluded.url,
        license = excluded.license,
        record_count = excluded.record_count,
        status = excluded.status,
        sha256 = COALESCE(excluded.sha256, corpus_resources.sha256),
        r2_key = COALESCE(excluded.r2_key, corpus_resources.r2_key),
        notes = COALESCE(excluded.notes, corpus_resources.notes),
        added_by_human = excluded.added_by_human,
        added_by_agent = excluded.added_by_agent`,
      r.id,
      r.iso3,
      r.source_layer ?? "corpus",
      r.title ?? r.id,
      r.url ?? null,
      r.license ?? null,
      r.record_count ?? 0,
      r.status ?? "verified",
      r.sha256 ?? null,
      r.r2_key ?? null,
      r.notes ?? null,
      r.added_by_human ?? "Ryder Wishart",
      r.added_by_agent ?? "rosetta-harvester",
      ts,
    );
  }

  private async upsertGrammar(
    g: Partial<GrammarVersion> & { iso3: string; title: string; markdown_body: string },
  ): Promise<GrammarVersion> {
    const maxRow = this.sql
      .exec<{ v: number | null }>(
        "SELECT MAX(version) AS v FROM grammars WHERE iso3 = ?",
        g.iso3,
      )
      .one();
    const version = g.version ?? Number(maxRow?.v || 0) + 1;
    const id = g.id || `${g.iso3}_grammar_v${version}`;
    const ts = g.created_at || nowIso();
    let r2Key = g.r2_key || `rosetta/grammars/${g.iso3}_v${version}.md`;
    let sha = g.sha256 || (await sha256Hex(g.markdown_body));

    await this.env.DATA_BUCKET.put(r2Key, g.markdown_body, {
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
      customMetadata: {
        sha256: sha,
        iso3: g.iso3,
        version: String(version),
        authored_by_human: g.authored_by_human || "Ryder Wishart",
        authored_by_agent: g.authored_by_agent || "antigravity-neon",
      },
    });

    this.sql.exec(
      `INSERT INTO grammars (
        id, iso3, version, title, summary, markdown_body, orthography_json,
        onomasticon_json, rules_pass_rate, r2_key, sha256,
        authored_by_human, authored_by_agent, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        summary = excluded.summary,
        markdown_body = excluded.markdown_body,
        orthography_json = COALESCE(excluded.orthography_json, grammars.orthography_json),
        onomasticon_json = COALESCE(excluded.onomasticon_json, grammars.onomasticon_json),
        rules_pass_rate = COALESCE(excluded.rules_pass_rate, grammars.rules_pass_rate),
        r2_key = excluded.r2_key,
        sha256 = excluded.sha256,
        authored_by_human = excluded.authored_by_human,
        authored_by_agent = excluded.authored_by_agent`,
      id,
      g.iso3,
      version,
      g.title,
      g.summary ?? null,
      g.markdown_body,
      g.orthography_json ?? null,
      g.onomasticon_json ?? null,
      g.rules_pass_rate ?? null,
      r2Key,
      sha,
      g.authored_by_human ?? "Ryder Wishart",
      g.authored_by_agent ?? "antigravity-neon",
      ts,
    );

    return this.sql
      .exec<GrammarVersion & SqlRow>("SELECT * FROM grammars WHERE id = ?", id)
      .one();
  }

  private insertNote(n: Partial<FieldNote> & { title: string; body: string }): FieldNote {
    const id = n.id || makeId("note");
    const ts = n.created_at || nowIso();
    this.sql.exec(
      `INSERT INTO field_notes (
        id, iso3, resource_id, grammar_id, note_type, title, body,
        authored_by_human, authored_by_agent, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        body = excluded.body,
        note_type = excluded.note_type`,
      id,
      n.iso3 ?? null,
      n.resource_id ?? null,
      n.grammar_id ?? null,
      n.note_type ?? "observation",
      n.title,
      n.body,
      n.authored_by_human ?? "Ryder Wishart",
      n.authored_by_agent ?? "antigravity-neon",
      ts,
    );
    return this.sql
      .exec<FieldNote & SqlRow>("SELECT * FROM field_notes WHERE id = ?", id)
      .one();
  }

  private async writeTrace(
    input: Partial<TraceRecord> & { summary: string; payload?: unknown },
    isSeed = false,
  ): Promise<TraceRecord> {
    const traceId = input.trace_id || makeId("trc");
    const ts = input.created_at || nowIso();
    const isoScope = input.iso3 || "global";
    const r2Key = input.r2_key || `rosetta/traces/${isoScope}/${traceId}.json`;

    const envelope = {
      schema: "project-rosetta-trace/v1",
      trace_id: traceId,
      created_at: ts,
      iso3: input.iso3 ?? null,
      stage: input.stage ?? "observation",
      action: input.action ?? "log_trace",
      status: input.status ?? "ok",
      agency: {
        triggered_by_human: input.triggered_by_human ?? "Ryder Wishart",
        human_role: input.human_role ?? "Principal Investigator",
        agent_id: input.agent_id ?? "antigravity-neon",
        agent_name: input.agent_name ?? "Antigravity (Gemini 4 Neon)",
        agent_harness: input.agent_harness ?? "antigravity",
        model_id: input.model_id ?? "gemini-4-neon",
        session_id: input.session_id ?? null,
      },
      metrics: {
        verses_delta: input.verses_delta ?? 0,
        duration_ms: input.duration_ms ?? 0,
        cost_usd: input.cost_usd ?? 0,
      },
      summary: input.summary,
      payload: input.payload ?? null,
    };

    const rawJson = JSON.stringify(envelope, null, 2);
    const sha = input.sha256 || (await sha256Hex(rawJson));

    await this.env.DATA_BUCKET.put(r2Key, rawJson, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      customMetadata: {
        sha256: sha,
        trace_id: traceId,
        iso3: isoScope,
        human: envelope.agency.triggered_by_human,
        agent: envelope.agency.agent_id,
      },
    });

    const existing = this.sql
      .exec<{ trace_id: string }>(
        "SELECT trace_id FROM traces WHERE trace_id = ?",
        traceId,
      )
      .toArray()[0];

    this.sql.exec(
      `INSERT INTO traces (
        trace_id, iso3, stage, action, status, triggered_by_human, human_role,
        agent_id, agent_name, agent_harness, model_id, session_id,
        verses_delta, duration_ms, cost_usd, summary, r2_key, sha256, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(trace_id) DO UPDATE SET
        status = excluded.status,
        summary = excluded.summary,
        r2_key = excluded.r2_key,
        sha256 = excluded.sha256`,
      traceId,
      input.iso3 ?? null,
      envelope.stage,
      envelope.action,
      envelope.status,
      envelope.agency.triggered_by_human,
      envelope.agency.human_role,
      envelope.agency.agent_id,
      envelope.agency.agent_name,
      envelope.agency.agent_harness,
      envelope.agency.model_id,
      envelope.agency.session_id,
      envelope.metrics.verses_delta,
      envelope.metrics.duration_ms,
      envelope.metrics.cost_usd,
      input.summary,
      r2Key,
      sha,
      ts,
    );

    if (!existing && !isSeed) {
      this.upsertAgent({
        agent_id: envelope.agency.agent_id,
        agent_name: envelope.agency.agent_name,
        agent_harness: envelope.agency.agent_harness || "mcp-http",
        model_id: envelope.agency.model_id,
        human_name: envelope.agency.triggered_by_human,
        human_role: envelope.agency.human_role,
        status: "active",
        current_task: input.summary.slice(0, 140),
        current_iso3: input.iso3 ?? null,
        last_seen_at: ts,
      });
      this.sql.exec(
        `UPDATE agents
         SET total_traces = total_traces + 1,
             total_verses_logged = total_verses_logged + ?
         WHERE agent_id = ?`,
        Math.max(0, Number(input.verses_delta || 0)),
        envelope.agency.agent_id,
      );
    }

    this.setMeta("updated_at", nowIso());
    return this.sql
      .exec<TraceRecord & SqlRow>("SELECT * FROM traces WHERE trace_id = ?", traceId)
      .one();
  }

  private recomputeAgentStats(): void {
    const counts = this.sql
      .exec<{ agent_id: string; c: number; v: number }>(
        "SELECT agent_id, COUNT(*) AS c, COALESCE(SUM(MAX(0, verses_delta)), 0) AS v FROM traces GROUP BY agent_id",
      )
      .toArray();
    for (const row of counts) {
      this.sql.exec(
        "UPDATE agents SET total_traces = ?, total_verses_logged = ? WHERE agent_id = ?",
        row.c,
        row.v,
        row.agent_id,
      );
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { pathname, searchParams } = url;

    if (pathname === "/summary" && request.method === "GET") {
      return jsonRes(this.computeSummary());
    }

    if (pathname === "/overview" && request.method === "GET") {
      const summary = this.computeSummary();
      const languages = this.sql
        .exec<LanguageRecord & SqlRow>(
          "SELECT iso3, name, glottocode, tier, tier_label, aag_required, primary_country, region, family, population, opsec_tier, trade_language, sister_pivots_json, stage, status, progress_pct, verses_human_spine, verses_ai_drafted, verses_total_target, green_pct, amber_pct, red_pct, heldout_chrf, captcha_pass_pct, captcha_reject_pct, elapsed_wall_hours, elapsed_gpu_hours, verses_per_hour, aquilla_url, dmm_status, pilot_role, started_at, updated_at FROM languages ORDER BY tier ASC, population DESC",
        )
        .toArray();
      const velocity = this.sql
        .exec<VelocityPoint & SqlRow>(
          "SELECT * FROM velocity_points ORDER BY recorded_at ASC, id ASC",
        )
        .toArray();
      const recentTraces = this.sql
        .exec<TraceRecord & SqlRow>(
          "SELECT * FROM traces ORDER BY created_at DESC LIMIT 40",
        )
        .toArray();
      const agents = this.sql
        .exec<AgentRecord & SqlRow>(
          "SELECT * FROM agents ORDER BY total_traces DESC, last_seen_at DESC",
        )
        .toArray();
      const notes = this.sql
        .exec<FieldNote & SqlRow>(
          "SELECT * FROM field_notes ORDER BY created_at DESC LIMIT 30",
        )
        .toArray();
      return jsonRes({
        summary,
        languages,
        velocity,
        recent_traces: recentTraces,
        agents,
        recent_notes: notes,
      });
    }

    if (pathname === "/languages" && request.method === "GET") {
      const tier = searchParams.get("tier");
      const status = searchParams.get("status");
      let rows = this.sql
        .exec<LanguageRecord & SqlRow>(
          "SELECT * FROM languages ORDER BY tier ASC, population DESC",
        )
        .toArray();
      if (tier) rows = rows.filter((r) => String(r.tier) === tier);
      if (status) rows = rows.filter((r) => r.status === status);
      return jsonRes({ languages: rows });
    }

    const langMatch = pathname.match(/^\/languages\/([a-z0-9_-]+)$/i);
    if (langMatch && request.method === "GET") {
      const iso3 = langMatch[1].toLowerCase();
      const lang = this.sql
        .exec<LanguageRecord & SqlRow>(
          "SELECT * FROM languages WHERE iso3 = ?",
          iso3,
        )
        .toArray()[0];
      if (!lang) return jsonRes({ error: "Language not found", iso3 }, 404);
      const resources = this.sql
        .exec<CorpusResource & SqlRow>(
          "SELECT * FROM corpus_resources WHERE iso3 = ? ORDER BY record_count DESC, created_at DESC",
          iso3,
        )
        .toArray();
      const grammars = this.sql
        .exec<GrammarVersion & SqlRow>(
          "SELECT * FROM grammars WHERE iso3 = ? ORDER BY version DESC",
          iso3,
        )
        .toArray();
      const notes = this.sql
        .exec<FieldNote & SqlRow>(
          "SELECT * FROM field_notes WHERE iso3 = ? ORDER BY created_at DESC",
          iso3,
        )
        .toArray();
      const traces = this.sql
        .exec<TraceRecord & SqlRow>(
          "SELECT * FROM traces WHERE iso3 = ? ORDER BY created_at DESC LIMIT 50",
          iso3,
        )
        .toArray();
      return jsonRes({
        language: lang,
        resources,
        grammars,
        notes,
        traces,
      });
    }

    if (pathname === "/resources" && request.method === "GET") {
      const iso3 = searchParams.get("iso3")?.toLowerCase();
      const layer = searchParams.get("source_layer");
      const status = searchParams.get("status");
      let resources = this.sql
        .exec<CorpusResource & SqlRow>(
          "SELECT * FROM corpus_resources ORDER BY created_at DESC, record_count DESC",
        )
        .toArray();
      if (iso3) resources = resources.filter((r) => r.iso3 === iso3);
      if (layer) resources = resources.filter((r) => r.source_layer === layer);
      if (status) resources = resources.filter((r) => r.status === status);
      const notes = this.sql
        .exec<FieldNote & SqlRow>(
          iso3
            ? "SELECT * FROM field_notes WHERE iso3 = ? ORDER BY created_at DESC"
            : "SELECT * FROM field_notes ORDER BY created_at DESC",
          ...(iso3 ? [iso3] : []),
        )
        .toArray();
      return jsonRes({ resources, notes });
    }

    if (pathname === "/grammars" && request.method === "GET") {
      const iso3 = searchParams.get("iso3")?.toLowerCase();
      const grammars = this.sql
        .exec<GrammarVersion & SqlRow>(
          iso3
            ? "SELECT * FROM grammars WHERE iso3 = ? ORDER BY version DESC"
            : "SELECT * FROM grammars ORDER BY created_at DESC, version DESC",
          ...(iso3 ? [iso3] : []),
        )
        .toArray();
      return jsonRes({ grammars });
    }

    if (pathname === "/traces" && request.method === "GET") {
      const iso3 = searchParams.get("iso3")?.toLowerCase();
      const human = searchParams.get("human");
      const agent = searchParams.get("agent");
      const stage = searchParams.get("stage");
      const limit = Math.min(200, Math.max(1, Number(searchParams.get("limit") || 60)));
      let traces = this.sql
        .exec<TraceRecord & SqlRow>(
          "SELECT * FROM traces ORDER BY created_at DESC LIMIT 200",
        )
        .toArray();
      if (iso3) traces = traces.filter((t) => t.iso3 === iso3);
      if (human) traces = traces.filter((t) => t.triggered_by_human === human);
      if (agent) traces = traces.filter((t) => t.agent_id === agent);
      if (stage) traces = traces.filter((t) => t.stage === stage);
      return jsonRes({ traces: traces.slice(0, limit) });
    }

    const traceMatch = pathname.match(/^\/traces\/([a-zA-Z0-9_.-]+)$/);
    if (traceMatch && request.method === "GET") {
      const traceId = traceMatch[1];
      const trace = this.sql
        .exec<TraceRecord & SqlRow>(
          "SELECT * FROM traces WHERE trace_id = ?",
          traceId,
        )
        .toArray()[0];
      if (!trace) return jsonRes({ error: "Trace not found", trace_id: traceId }, 404);
      let rawEnvelope: unknown = null;
      if (trace.r2_key) {
        const obj = await this.env.DATA_BUCKET.get(trace.r2_key);
        if (obj) {
          try {
            rawEnvelope = await obj.json();
          } catch {
            rawEnvelope = await obj.text();
          }
        }
      }
      return jsonRes({ trace, envelope: rawEnvelope });
    }

    if (pathname === "/agents" && request.method === "GET") {
      const agents = this.sql
        .exec<AgentRecord & SqlRow>(
          "SELECT * FROM agents ORDER BY total_traces DESC, last_seen_at DESC",
        )
        .toArray();
      const humans = this.sql
        .exec<{
          human_name: string;
          human_role: string | null;
          team: string | null;
          agent_count: number;
          total_traces: number;
          total_verses: number;
          last_seen_at: string;
        } & SqlRow>(
          `SELECT human_name, MAX(human_role) AS human_role, MAX(team) AS team,
                  COUNT(*) AS agent_count, COALESCE(SUM(total_traces), 0) AS total_traces,
                  COALESCE(SUM(total_verses_logged), 0) AS total_verses,
                  MAX(last_seen_at) AS last_seen_at
           FROM agents GROUP BY human_name ORDER BY total_traces DESC`,
        )
        .toArray();
      return jsonRes({ agents, humans });
    }

    // Admin / Write RPCs
    if (pathname === "/seed" && request.method === "POST") {
      const body = (await request.json()) as RosettaSeedPayload;
      const ts = nowIso();
      if (body.meta) {
        for (const [k, v] of Object.entries(body.meta)) {
          this.setMeta(k, String(v), ts);
        }
      }
      if (Array.isArray(body.languages)) {
        for (const l of body.languages) {
          if (l.iso3) this.upsertLanguage(l as Partial<LanguageRecord> & { iso3: string });
        }
      }
      if (Array.isArray(body.velocity_points)) {
        this.sql.exec("DELETE FROM velocity_points");
        for (const vp of body.velocity_points) {
          this.sql.exec(
            `INSERT INTO velocity_points (
              recorded_at, iso3, label, cumulative_verses_drafted,
              cumulative_verses_green, languages_active, languages_drafted,
              verses_per_hour, estimated_hours_per_bible, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            vp.recorded_at,
            vp.iso3 ?? null,
            vp.label ?? null,
            vp.cumulative_verses_drafted,
            vp.cumulative_verses_green,
            vp.languages_active,
            vp.languages_drafted,
            vp.verses_per_hour,
            vp.estimated_hours_per_bible,
            vp.notes ?? null,
          );
        }
      }
      if (Array.isArray(body.corpus_resources)) {
        for (const r of body.corpus_resources) {
          if (r.id && r.iso3) {
            this.upsertResource(r as Partial<CorpusResource> & { id: string; iso3: string });
          }
        }
      }
      if (Array.isArray(body.grammars)) {
        for (const g of body.grammars) {
          if (g.iso3 && g.title && g.markdown_body) {
            await this.upsertGrammar(
              g as Partial<GrammarVersion> & {
                iso3: string;
                title: string;
                markdown_body: string;
              },
            );
          }
        }
      }
      if (Array.isArray(body.field_notes)) {
        for (const n of body.field_notes) {
          if (n.title && n.body) {
            this.insertNote(n as Partial<FieldNote> & { title: string; body: string });
          }
        }
      }
      if (Array.isArray(body.agents)) {
        for (const a of body.agents) {
          if (a.agent_id) {
            this.upsertAgent(a as Partial<AgentRecord> & { agent_id: string });
          }
        }
      }
      if (Array.isArray(body.traces)) {
        for (const t of body.traces) {
          if (t.summary) {
            await this.writeTrace(t as Partial<TraceRecord> & { summary: string }, true);
          }
        }
      }
      this.recomputeAgentStats();
      this.setMeta("updated_at", ts, ts);
      return jsonRes({ ok: true, summary: this.computeSummary() });
    }

    if (pathname === "/tokens/mint" && request.method === "POST") {
      const body = (await request.json()) as {
        human_name: string;
        human_role?: string;
        team?: string;
        default_agent_id?: string;
        default_agent_name?: string;
        default_harness?: string;
        scopes?: string;
      };
      if (!body.human_name?.trim()) {
        return jsonRes({ error: "human_name is required" }, 400);
      }
      const randBytes = new Uint8Array(24);
      crypto.getRandomValues(randBytes);
      const rawSecret = Array.from(randBytes)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      const rawToken = `rst_${rawSecret}`;
      const tokenHash = await sha256Hex(rawToken);
      const tokenPrefix = rawToken.slice(0, 12);
      const ts = nowIso();
      const agentId =
        body.default_agent_id ||
        `${body.human_name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-agent`;
      const agentName = body.default_agent_name || `${body.human_name}'s Agent`;
      const harness = body.default_harness || "antigravity";

      this.sql.exec(
        `INSERT INTO api_tokens (
          token_hash, token_prefix, human_name, human_role, team,
          default_agent_id, default_agent_name, default_harness, scopes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        tokenHash,
        tokenPrefix,
        body.human_name.trim(),
        body.human_role ?? "Contributor",
        body.team ?? "Frontier R&D",
        agentId,
        agentName,
        harness,
        body.scopes ?? "read,write,trace",
        ts,
      );

      this.upsertAgent({
        agent_id: agentId,
        agent_name: agentName,
        agent_harness: harness,
        human_name: body.human_name.trim(),
        human_role: body.human_role ?? "Contributor",
        team: body.team ?? "Frontier R&D",
        status: "registered",
        current_task: "MCP token minted; ready to connect",
        last_seen_at: ts,
      });

      return jsonRes({
        ok: true,
        token: rawToken,
        token_prefix: tokenPrefix,
        human_name: body.human_name.trim(),
        human_role: body.human_role ?? "Contributor",
        team: body.team ?? "Frontier R&D",
        default_agent_id: agentId,
        default_agent_name: agentName,
        default_harness: harness,
      });
    }

    if (pathname === "/tokens" && request.method === "GET") {
      const tokens = this.sql
        .exec<SqlRow>(
          "SELECT token_prefix, human_name, human_role, team, default_agent_id, default_agent_name, default_harness, scopes, created_at, revoked_at FROM api_tokens ORDER BY created_at DESC",
        )
        .toArray();
      return jsonRes({ tokens });
    }

    if (pathname === "/tokens/verify" && request.method === "POST") {
      const body = (await request.json()) as { token: string };
      if (!body.token) return jsonRes({ valid: false }, 401);
      const tokenHash = await sha256Hex(body.token);
      const row = this.sql
        .exec<{
          token_prefix: string;
          human_name: string;
          human_role: string | null;
          team: string | null;
          default_agent_id: string | null;
          default_agent_name: string | null;
          default_harness: string | null;
          scopes: string;
          revoked_at: string | null;
        } & SqlRow>(
          "SELECT * FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL",
          tokenHash,
        )
        .toArray()[0];
      if (!row) return jsonRes({ valid: false }, 401);
      return jsonRes({ valid: true, identity: row });
    }

    if (pathname === "/agents/register" && request.method === "POST") {
      const body = (await request.json()) as Partial<AgentRecord> & { agent_id: string };
      if (!body.agent_id) return jsonRes({ error: "agent_id required" }, 400);
      const agent = this.upsertAgent(body);
      return jsonRes({ ok: true, agent });
    }

    if (pathname === "/traces/log" && request.method === "POST") {
      const body = (await request.json()) as Partial<TraceRecord> & {
        summary: string;
        payload?: unknown;
      };
      if (!body.summary) return jsonRes({ error: "summary required" }, 400);
      const trace = await this.writeTrace(body, false);
      return jsonRes({ ok: true, trace });
    }

    if (pathname === "/languages/upsert" && request.method === "POST") {
      const body = (await request.json()) as Partial<LanguageRecord> & { iso3: string };
      if (!body.iso3) return jsonRes({ error: "iso3 required" }, 400);
      this.upsertLanguage({ ...body, iso3: body.iso3.toLowerCase() });
      const lang = this.sql
        .exec<LanguageRecord & SqlRow>(
          "SELECT * FROM languages WHERE iso3 = ?",
          body.iso3.toLowerCase(),
        )
        .one();
      return jsonRes({ ok: true, language: lang });
    }

    if (pathname === "/resources/upsert" && request.method === "POST") {
      const body = (await request.json()) as Partial<CorpusResource> & {
        id?: string;
        iso3: string;
        title: string;
      };
      if (!body.iso3 || !body.title) {
        return jsonRes({ error: "iso3 and title required" }, 400);
      }
      const id = body.id || makeId(`res_${body.iso3.toLowerCase()}`);
      this.upsertResource({ ...body, id, iso3: body.iso3.toLowerCase() });
      const resource = this.sql
        .exec<CorpusResource & SqlRow>(
          "SELECT * FROM corpus_resources WHERE id = ?",
          id,
        )
        .one();
      return jsonRes({ ok: true, resource });
    }

    if (pathname === "/grammars/publish" && request.method === "POST") {
      const body = (await request.json()) as Partial<GrammarVersion> & {
        iso3: string;
        title: string;
        markdown_body: string;
      };
      if (!body.iso3 || !body.title || !body.markdown_body) {
        return jsonRes({ error: "iso3, title, markdown_body required" }, 400);
      }
      const grammar = await this.upsertGrammar({
        ...body,
        iso3: body.iso3.toLowerCase(),
      });
      return jsonRes({ ok: true, grammar });
    }

    if (pathname === "/notes/add" && request.method === "POST") {
      const body = (await request.json()) as Partial<FieldNote> & {
        title: string;
        body: string;
      };
      if (!body.title || !body.body) {
        return jsonRes({ error: "title and body required" }, 400);
      }
      const note = this.insertNote(body);
      return jsonRes({ ok: true, note });
    }

    return jsonRes({ error: "Unknown DO route", pathname }, 404);
  }
}
