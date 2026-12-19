import { DurableObject } from "cloudflare:workers";
import {
  classifyModel,
  DEFAULT_MODEL_POLICY,
  isOrchestrationMissionKind,
  type ModelPolicyConfig,
} from "./rosetta-model-policy";
import {
  chunkPayloadIsIssuable,
  draftSubmissionIssue,
  sourcesInventoryBlocksPublic,
} from "./rosetta-mission-guards";
import type {
  AgentRecord,
  ComputeOverview,
  ContributionReceipt,
  ContributionRecord,
  CorpusResource,
  DonorRecord,
  Env,
  FieldNote,
  GrammarVersion,
  LanguageRecord,
  MissionRecord,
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

/** Progress pushes inside one stage within this window update one checkpoint in place. */
const VELOCITY_COALESCE_MS = 6 * 60 * 60 * 1000;

function humanizeStage(stage: string): string {
  return stage
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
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

      CREATE TABLE IF NOT EXISTS donors (
        donor_id TEXT PRIMARY KEY,
        handle TEXT NOT NULL,
        display_name TEXT NOT NULL,
        token_prefix TEXT NOT NULL,
        agent_harness TEXT DEFAULT 'chatgpt',
        preferred_model_id TEXT,
        last_model_id TEXT,
        last_model_tier TEXT,
        budget_policy TEXT DEFAULT 'leave_50_pct',
        reset_schedule_note TEXT,
        cadence_policy TEXT DEFAULT 'taper_3x_weekly',
        custom_schedule_prompt TEXT,
        can_review_languages INTEGER DEFAULT 0,
        review_languages_text TEXT,
        review_email TEXT,
        quality_tier TEXT DEFAULT 'new',
        quality_notes TEXT,
        missions_claimed INTEGER DEFAULT 0,
        missions_completed INTEGER DEFAULT 0,
        contributions_submitted INTEGER DEFAULT 0,
        contributions_accepted INTEGER DEFAULT 0,
        contributions_rejected INTEGER DEFAULT 0,
        verses_contributed INTEGER DEFAULT 0,
        resources_contributed INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS missions (
        mission_id TEXT PRIMARY KEY,
        iso3 TEXT NOT NULL,
        kind TEXT NOT NULL,
        required_tier TEXT NOT NULL,
        priority INTEGER DEFAULT 50,
        title TEXT NOT NULL,
        instructions TEXT NOT NULL,
        payload_json TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        claimed_by_donor_id TEXT,
        claimed_by_handle TEXT,
        claimed_by_model TEXT,
        claimed_at TEXT,
        lease_expires_at TEXT,
        completed_contribution_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS contributions (
        contrib_id TEXT PRIMARY KEY,
        receipt_id TEXT UNIQUE NOT NULL,
        mission_id TEXT,
        iso3 TEXT NOT NULL,
        kind TEXT NOT NULL,
        donor_id TEXT NOT NULL,
        donor_handle TEXT NOT NULL,
        agent_harness TEXT,
        model_id TEXT NOT NULL,
        model_slug TEXT NOT NULL,
        model_tier TEXT NOT NULL,
        summary TEXT NOT NULL,
        verses_count INTEGER DEFAULT 0,
        resources_count INTEGER DEFAULT 0,
        review_status TEXT NOT NULL DEFAULT 'pending_qa',
        review_notes TEXT,
        r2_key TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_missions_queue ON missions(status, required_tier, priority DESC);
      CREATE INDEX IF NOT EXISTS idx_missions_iso3 ON missions(iso3, status);
      CREATE INDEX IF NOT EXISTS idx_contrib_created ON contributions(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_contrib_donor ON contributions(donor_id);
      CREATE INDEX IF NOT EXISTS idx_contrib_receipt ON contributions(receipt_id);
      CREATE INDEX IF NOT EXISTS idx_contrib_iso3_status ON contributions(iso3, review_status);
    `);

    const donorAlterColumns = [
      "ALTER TABLE donors ADD COLUMN cadence_policy TEXT DEFAULT 'taper_3x_weekly'",
      "ALTER TABLE donors ADD COLUMN custom_schedule_prompt TEXT",
      "ALTER TABLE donors ADD COLUMN can_review_languages INTEGER DEFAULT 0",
      "ALTER TABLE donors ADD COLUMN review_languages_text TEXT",
      "ALTER TABLE donors ADD COLUMN review_email TEXT",
    ];
    for (const stmt of donorAlterColumns) {
      try {
        this.sql.exec(stmt);
      } catch {
        // Column already exists on migrated DO instance
      }
    }

    // `source` separates checkpoints the ledger records itself ('auto') from
    // the hand-written seed timeline; `stage` lets consecutive progress pushes
    // inside one pipeline stage collapse into a single checkpoint.
    const velocityAlterColumns = [
      "ALTER TABLE velocity_points ADD COLUMN source TEXT",
      "ALTER TABLE velocity_points ADD COLUMN stage TEXT",
    ];
    for (const stmt of velocityAlterColumns) {
      try {
        this.sql.exec(stmt);
      } catch {
        // Column already exists on migrated DO instance
      }
    }

    const dedupDone = this.sql
      .exec<{ value: string }>(
        "SELECT value FROM project_meta WHERE key = 'migration_grammars_dedup_v1'",
      )
      .toArray()[0];
    if (!dedupDone) {
      this.sql.exec(`
        DELETE FROM grammars
        WHERE id NOT IN (
          SELECT id FROM (
            SELECT id,
                   ROW_NUMBER() OVER (
                     PARTITION BY iso3, COALESCE(sha256, id), title
                     ORDER BY version DESC, created_at DESC
                   ) AS rn
            FROM grammars
          )
          WHERE rn = 1
        )
      `);
      this.setMeta("migration_grammars_dedup_v1", nowIso());
    }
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

  private getModelPolicy(): ModelPolicyConfig {
    const meta = this.getMetaMap();
    if (!meta.model_policy_json) return DEFAULT_MODEL_POLICY;
    try {
      const parsed = JSON.parse(meta.model_policy_json) as Partial<ModelPolicyConfig>;
      return {
        ...DEFAULT_MODEL_POLICY,
        ...parsed,
        orchestrator_allow_patterns: Array.isArray(parsed.orchestrator_allow_patterns)
          ? parsed.orchestrator_allow_patterns
          : DEFAULT_MODEL_POLICY.orchestrator_allow_patterns,
        orchestrator_deny_patterns: Array.isArray(parsed.orchestrator_deny_patterns)
          ? parsed.orchestrator_deny_patterns
          : DEFAULT_MODEL_POLICY.orchestrator_deny_patterns,
        orchestrator_mission_kinds: Array.isArray(parsed.orchestrator_mission_kinds)
          ? parsed.orchestrator_mission_kinds
          : DEFAULT_MODEL_POLICY.orchestrator_mission_kinds,
        fallback_mission_kinds: Array.isArray(parsed.fallback_mission_kinds)
          ? parsed.fallback_mission_kinds
          : DEFAULT_MODEL_POLICY.fallback_mission_kinds,
      };
    } catch {
      return DEFAULT_MODEL_POLICY;
    }
  }

  private releaseExpiredMissions(): number {
    const now = nowIso();
    const expired = this.sql
      .exec<{ mission_id: string }>(
        "SELECT mission_id FROM missions WHERE status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?",
        now,
      )
      .toArray();
    if (expired.length === 0) return 0;
    this.sql.exec(
      `UPDATE missions
       SET status = 'open',
           claimed_by_donor_id = NULL,
           claimed_by_handle = NULL,
           claimed_by_model = NULL,
           claimed_at = NULL,
           lease_expires_at = NULL,
           updated_at = ?
       WHERE status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
      now,
      now,
    );
    return expired.length;
  }

  private ensureActorDonor(params: {
    donor_id?: string | null;
    handle?: string | null;
    display_name?: string | null;
    token_prefix?: string | null;
    agent_harness?: string | null;
    model_id?: string | null;
  }): DonorRecord {
    const ts = nowIso();
    if (params.donor_id) {
      const existing = this.sql
        .exec<DonorRecord & SqlRow>("SELECT * FROM donors WHERE donor_id = ?", params.donor_id)
        .toArray()[0];
      if (existing) return existing;
    }
    if (params.token_prefix && params.token_prefix !== "admin") {
      const byPrefix = this.sql
        .exec<DonorRecord & SqlRow>(
          "SELECT * FROM donors WHERE token_prefix = ? ORDER BY created_at DESC LIMIT 1",
          params.token_prefix,
        )
        .toArray()[0];
      if (byPrefix) return byPrefix;
    }

    const displayName = (params.display_name || params.handle || "Rosetta Contributor").trim();
    const baseSlug =
      (params.handle || displayName)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 28) || "donor";
    const donorId = params.donor_id || `dnr_${baseSlug}`;
    const existingById = this.sql
      .exec<DonorRecord & SqlRow>("SELECT * FROM donors WHERE donor_id = ?", donorId)
      .toArray()[0];
    if (existingById) return existingById;

    this.sql.exec(
      `INSERT INTO donors (
        donor_id, handle, display_name, token_prefix, agent_harness,
        preferred_model_id, last_model_id, budget_policy, quality_tier,
        created_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      donorId,
      baseSlug,
      displayName,
      params.token_prefix || "team",
      params.agent_harness || "chatgpt",
      params.model_id ?? null,
      params.model_id ?? null,
      "leave_50_pct",
      params.token_prefix === "admin" ? "trusted" : "new",
      ts,
      ts,
    );

    return this.sql
      .exec<DonorRecord & SqlRow>("SELECT * FROM donors WHERE donor_id = ?", donorId)
      .one();
  }

  private async readPackSummary(iso3: string): Promise<unknown | null> {
    try {
      const obj = await this.env.DATA_BUCKET.get(`rosetta/packs/${iso3}/pack_summary.json`);
      if (!obj) return null;
      return await obj.json();
    } catch {
      return null;
    }
  }

  private async readPackChunk(r2Key: string): Promise<unknown | null> {
    if (!r2Key || !r2Key.startsWith("rosetta/packs/")) return null;
    try {
      const obj = await this.env.DATA_BUCKET.get(r2Key);
      if (!obj) return null;
      return await obj.json();
    } catch {
      return null;
    }
  }

  private async packBlocksPublic(iso3: string, cache?: Map<string, boolean>): Promise<boolean> {
    const key = iso3.trim().toLowerCase();
    if (cache?.has(key)) return cache.get(key) === true;
    const blocked = sourcesInventoryBlocksPublic(await this.readPackSummary(key));
    cache?.set(key, blocked);
    return blocked;
  }

  private parseMissionPayload(payloadJson: string | null): Record<string, unknown> | null {
    if (!payloadJson) return null;
    try {
      const parsed = JSON.parse(payloadJson) as unknown;
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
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
        const wallH = Number(l.elapsed_wall_hours || 0);
        const gpuH = Number(l.elapsed_gpu_hours || 0);
        const effectiveHours = wallH >= 0.25 ? wallH : gpuH >= 0.25 ? gpuH : 0;
        if (effectiveHours > 0) {
          totalHours += effectiveHours;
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

  /**
   * Append a velocity checkpoint when a language upsert moves the portfolio:
   * a stage transition or a change in AI-drafted verses. Without this the
   * timeline only ever held the rows of the one-off seed, so the dashboard's
   * "Latest checkpoint" froze while the live totals kept moving.
   *
   * Progress pushes inside one stage rewrite the newest automatic checkpoint
   * in place (within VELOCITY_COALESCE_MS) instead of adding a row per push.
   */
  private recordVelocityCheckpoint(
    before: (LanguageRecord & SqlRow) | undefined,
    iso3: string,
  ): void {
    const after = this.sql
      .exec<LanguageRecord & SqlRow>("SELECT * FROM languages WHERE iso3 = ?", iso3)
      .toArray()[0];
    if (!after) return;

    const stage = String(after.stage || "queued");
    const verses = Number(after.verses_ai_drafted || 0);
    const stageChanged = before ? String(before.stage || "queued") !== stage : stage !== "queued";
    const versesChanged = verses !== Number(before?.verses_ai_drafted || 0);
    if (!stageChanged && !versesChanged) return;

    const latest = this.sql
      .exec<VelocityPoint & SqlRow>(
        "SELECT * FROM velocity_points ORDER BY recorded_at DESC, id DESC LIMIT 1",
      )
      .toArray()[0];
    const summary = this.computeSummary();
    const ts = nowIso();
    const name = after.name || iso3.toUpperCase();
    const label = `${name}: ${humanizeStage(stage)}`;
    const rate =
      Number(after.verses_per_hour || 0) || Number(latest?.verses_per_hour || 0);
    const hoursPerBible =
      Number(summary.avg_hours_per_bible || 0) ||
      Number(latest?.estimated_hours_per_bible || 0);
    const notes = `${verses.toLocaleString("en-US")} AI verses drafted for ${name}; ${summary.total_verses_drafted.toLocaleString("en-US")} across ${summary.languages_total} languages.`;

    const coalesce =
      latest &&
      latest.source === "auto" &&
      latest.iso3 === iso3 &&
      latest.stage === stage &&
      Date.parse(ts) - Date.parse(latest.recorded_at) < VELOCITY_COALESCE_MS;

    if (coalesce) {
      this.sql.exec(
        `UPDATE velocity_points SET
          recorded_at = ?, label = ?, cumulative_verses_drafted = ?,
          cumulative_verses_green = ?, languages_active = ?, languages_drafted = ?,
          verses_per_hour = ?, estimated_hours_per_bible = ?, notes = ?
        WHERE id = ?`,
        ts,
        label,
        summary.total_verses_drafted,
        summary.total_verses_verified_green,
        summary.languages_in_progress,
        summary.languages_drafted,
        rate,
        hoursPerBible,
        notes,
        latest.id ?? null,
      );
      return;
    }

    this.sql.exec(
      `INSERT INTO velocity_points (
        recorded_at, iso3, label, cumulative_verses_drafted,
        cumulative_verses_green, languages_active, languages_drafted,
        verses_per_hour, estimated_hours_per_bible, notes, source, stage
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?)`,
      ts,
      iso3,
      label,
      summary.total_verses_drafted,
      summary.total_verses_verified_green,
      summary.languages_in_progress,
      summary.languages_drafted,
      rate,
      hoursPerBible,
      notes,
      stage,
    );
  }

  private upsertLanguage(
    l: Partial<LanguageRecord> & { iso3: string },
    opts: { recordVelocity?: boolean } = {},
  ): void {
    const recordVelocity = opts.recordVelocity !== false;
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
      if (recordVelocity) this.recordVelocityCheckpoint(undefined, l.iso3);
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
      l.elapsed_wall_hours !== undefined && l.elapsed_wall_hours !== null
        ? Math.max(Number(l.elapsed_wall_hours), Number(existing.elapsed_wall_hours || 0))
        : existing.elapsed_wall_hours,
      l.elapsed_gpu_hours !== undefined && l.elapsed_gpu_hours !== null
        ? Math.max(Number(l.elapsed_gpu_hours), Number(existing.elapsed_gpu_hours || 0))
        : existing.elapsed_gpu_hours,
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
    if (recordVelocity) this.recordVelocityCheckpoint(existing, l.iso3);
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
    const sha = g.sha256 || (await sha256Hex(g.markdown_body));
    const latest = this.sql
      .exec<GrammarVersion & SqlRow>(
        "SELECT * FROM grammars WHERE iso3 = ? ORDER BY version DESC LIMIT 1",
        g.iso3,
      )
      .toArray()[0];

    if (g.version === undefined && !g.id && latest) {
      const sameBody = latest.sha256
        ? latest.sha256 === sha
        : latest.markdown_body === g.markdown_body;
      const sameTitle = latest.title === g.title;
      const sameSummary =
        g.summary === undefined || (g.summary ?? null) === (latest.summary ?? null);
      const sameOrtho =
        g.orthography_json === undefined ||
        g.orthography_json === null ||
        g.orthography_json === latest.orthography_json;
      const sameOnom =
        g.onomasticon_json === undefined ||
        g.onomasticon_json === null ||
        g.onomasticon_json === latest.onomasticon_json;
      const sameRate =
        g.rules_pass_rate === undefined ||
        g.rules_pass_rate === null ||
        g.rules_pass_rate === latest.rules_pass_rate;

      if (sameBody && sameTitle && sameSummary && sameOrtho && sameOnom && sameRate) {
        return latest;
      }
    }

    const version = g.version ?? Number(latest?.version || 0) + 1;
    const id = g.id || `${g.iso3}_grammar_v${version}`;
    const ts = g.created_at || nowIso();
    let r2Key = g.r2_key || `rosetta/grammars/${g.iso3}_v${version}.md`;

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
          "SELECT * FROM grammars WHERE iso3 = ? ORDER BY version DESC LIMIT 10",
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
      const allVersions = searchParams.get("all_versions") === "1";
      const limitParam = Number(searchParams.get("limit") || 0);
      let grammars: Array<GrammarVersion & SqlRow>;
      if (iso3) {
        const limit = Math.min(50, Math.max(1, limitParam || 10));
        grammars = this.sql
          .exec<GrammarVersion & SqlRow>(
            "SELECT * FROM grammars WHERE iso3 = ? ORDER BY version DESC LIMIT ?",
            iso3,
            limit,
          )
          .toArray();
      } else if (allVersions) {
        const limit = Math.min(100, Math.max(1, limitParam || 50));
        grammars = this.sql
          .exec<GrammarVersion & SqlRow>(
            "SELECT * FROM grammars ORDER BY created_at DESC, version DESC LIMIT ?",
            limit,
          )
          .toArray();
      } else {
        grammars = this.sql
          .exec<GrammarVersion & SqlRow>(
            `SELECT id, iso3, version, title, summary, markdown_body, orthography_json,
                    onomasticon_json, rules_pass_rate, r2_key, sha256,
                    authored_by_human, authored_by_agent, created_at
             FROM (
               SELECT *, ROW_NUMBER() OVER (PARTITION BY iso3 ORDER BY version DESC, created_at DESC) AS rn
               FROM grammars
             )
             WHERE rn = 1
             ORDER BY created_at DESC, version DESC`,
          )
          .toArray();
      }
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
          // The seed carries its own hand-written timeline; do not derive checkpoints from it.
          if (l.iso3) {
            this.upsertLanguage(l as Partial<LanguageRecord> & { iso3: string }, {
              recordVelocity: false,
            });
          }
        }
      }
      if (Array.isArray(body.velocity_points)) {
        // Replace the seeded timeline only: checkpoints the ledger recorded itself survive a re-seed.
        this.sql.exec("DELETE FROM velocity_points WHERE source IS NULL OR source != 'auto'");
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
      const donor = this.sql
        .exec<{ donor_id: string }>(
          "SELECT donor_id FROM donors WHERE token_prefix = ? LIMIT 1",
          row.token_prefix,
        )
        .toArray()[0];
      return jsonRes({
        valid: true,
        identity: {
          ...row,
          donor_id: donor?.donor_id ?? null,
        },
      });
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

    // -------------------------------------------------------------------------
    // Rosetta Compute: Model Policy, Donors, Missions, and Staged Contributions
    // -------------------------------------------------------------------------

    if (pathname === "/model-policy" && request.method === "GET") {
      const policy = this.getModelPolicy();
      const checkModelId = searchParams.get("model_id");
      return jsonRes({
        policy,
        ...(checkModelId ? { classification: classifyModel(checkModelId, policy) } : {}),
      });
    }

    if (pathname === "/model-policy" && request.method === "PUT") {
      const incoming = (await request.json()) as Partial<ModelPolicyConfig>;
      const current = this.getModelPolicy();
      const next: ModelPolicyConfig = {
        ...current,
        ...incoming,
        orchestrator_allow_patterns: Array.isArray(incoming.orchestrator_allow_patterns)
          ? incoming.orchestrator_allow_patterns.map((s) => String(s).trim()).filter(Boolean)
          : current.orchestrator_allow_patterns,
        orchestrator_deny_patterns: Array.isArray(incoming.orchestrator_deny_patterns)
          ? incoming.orchestrator_deny_patterns.map((s) => String(s).trim()).filter(Boolean)
          : current.orchestrator_deny_patterns,
        updated_at: nowIso(),
      };
      this.setMeta("model_policy_json", JSON.stringify(next), next.updated_at);
      return jsonRes({ ok: true, policy: next });
    }

    if (pathname === "/donors/register" && request.method === "POST") {
      const body = (await request.json()) as {
        handle?: string;
        display_name?: string;
        agent_harness?: string;
        preferred_model_id?: string;
        budget_policy?: string;
        reset_schedule_note?: string;
        cadence_policy?: string;
        custom_schedule_prompt?: string;
        can_review_languages?: boolean;
        review_languages_text?: string;
        review_email?: string;
      };

      const rawDisplay = (body.display_name || body.handle || "").trim();
      const randSuffix = crypto.randomUUID().replace(/-/g, "").slice(0, 4);
      const rawHandle = (body.handle || rawDisplay || `donor-${randSuffix}`)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 28) || `donor-${randSuffix}`;

      const handleCollision = this.sql
        .exec<{ donor_id: string }>("SELECT donor_id FROM donors WHERE handle = ?", rawHandle)
        .toArray()[0];
      const handle = handleCollision ? `${rawHandle.slice(0, 22)}-${randSuffix}` : rawHandle;
      const displayName = rawDisplay || handle;
      const harness = (body.agent_harness || "chatgpt").trim().slice(0, 40) || "chatgpt";
      const budgetPolicy = (body.budget_policy || "leave_50_pct").trim().slice(0, 40);
      const cadencePolicy = (body.cadence_policy || "taper_3x_weekly").trim().slice(0, 40);
      const customSchedulePrompt = body.custom_schedule_prompt?.trim().slice(0, 400) || null;
      const canReviewLanguages = body.can_review_languages ? 1 : 0;
      const reviewLanguagesText = canReviewLanguages
        ? body.review_languages_text?.trim().slice(0, 400) || null
        : null;
      const reviewEmail = canReviewLanguages
        ? body.review_email?.trim().slice(0, 160) || null
        : null;
      const preferredModel = body.preferred_model_id?.trim() || null;

      const randBytes = new Uint8Array(24);
      crypto.getRandomValues(randBytes);
      const rawSecret = Array.from(randBytes)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      const rawToken = `rsv_${rawSecret}`;
      const tokenHash = await sha256Hex(rawToken);
      const tokenPrefix = rawToken.slice(0, 12);
      const donorId = makeId("dnr");
      const ts = nowIso();

      const policy = this.getModelPolicy();
      const modelCheck = preferredModel ? classifyModel(preferredModel, policy) : null;

      this.sql.exec(
        `INSERT INTO api_tokens (
          token_hash, token_prefix, human_name, human_role, team,
          default_agent_id, default_agent_name, default_harness, scopes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        tokenHash,
        tokenPrefix,
        displayName,
        "Compute Donor",
        "Rosetta Compute",
        donorId,
        `${handle} (${harness})`,
        harness,
        "volunteer",
        ts,
      );

      this.sql.exec(
        `INSERT INTO donors (
          donor_id, handle, display_name, token_prefix, agent_harness,
          preferred_model_id, last_model_id, last_model_tier, budget_policy,
          reset_schedule_note, cadence_policy, custom_schedule_prompt,
          can_review_languages, review_languages_text, review_email,
          quality_tier, created_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        donorId,
        handle,
        displayName,
        tokenPrefix,
        harness,
        preferredModel,
        preferredModel,
        modelCheck?.tier ?? null,
        budgetPolicy,
        body.reset_schedule_note?.trim().slice(0, 200) || null,
        cadencePolicy,
        customSchedulePrompt,
        canReviewLanguages,
        reviewLanguagesText,
        reviewEmail,
        "new",
        ts,
        ts,
      );

      const donorRow = this.sql
        .exec<DonorRecord & SqlRow>("SELECT * FROM donors WHERE donor_id = ?", donorId)
        .one();

      // Redact private reviewer email/details from public registration response
      const publicDonor = {
        donor_id: donorRow.donor_id,
        handle: donorRow.handle,
        display_name: donorRow.display_name,
        token_prefix: donorRow.token_prefix,
        agent_harness: donorRow.agent_harness,
        budget_policy: donorRow.budget_policy,
        cadence_policy: donorRow.cadence_policy,
        can_review_languages: Boolean(donorRow.can_review_languages),
        quality_tier: donorRow.quality_tier,
        created_at: donorRow.created_at,
      };

      return jsonRes({
        ok: true,
        donor: publicDonor,
        token: rawToken,
        public_mcp_url: "https://ai.frontierrnd.com/mcp",
        personal_mcp_url: `https://ai.frontierrnd.com/mcp/u/${rawToken}`,
        model_check: modelCheck,
      });
    }

    if (pathname === "/compute/overview" && request.method === "GET") {
      this.releaseExpiredMissions();

      const donorsTotal =
        this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM donors").one()?.c ?? 0;
      const contribStats = this.sql
        .exec<{
          total: number;
          verses: number;
          resources: number;
          frontier: number;
          fallback: number;
        }>(
          `SELECT COUNT(*) AS total,
                  COALESCE(SUM(verses_count), 0) AS verses,
                  COALESCE(SUM(resources_count), 0) AS resources,
                  COALESCE(SUM(CASE WHEN model_tier = 'frontier_orchestrator' THEN 1 ELSE 0 END), 0) AS frontier,
                  COALESCE(SUM(CASE WHEN model_tier = 'worker_fallback' THEN 1 ELSE 0 END), 0) AS fallback
           FROM contributions`,
        )
        .one();

      const missionCounts = this.sql
        .exec<{
          open_total: number;
          open_orch: number;
          open_fallback: number;
          claimed_total: number;
        }>(
          `SELECT COALESCE(SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END), 0) AS open_total,
                  COALESCE(SUM(CASE WHEN status = 'open' AND required_tier = 'frontier_orchestrator' THEN 1 ELSE 0 END), 0) AS open_orch,
                  COALESCE(SUM(CASE WHEN status = 'open' AND required_tier = 'worker_fallback' THEN 1 ELSE 0 END), 0) AS open_fallback,
                  COALESCE(SUM(CASE WHEN status = 'claimed' THEN 1 ELSE 0 END), 0) AS claimed_total
           FROM missions`,
        )
        .one();

      const topDonors = this.sql
        .exec<SqlRow>(
          `SELECT donor_id, handle, display_name, agent_harness, last_model_id, last_model_tier,
                  quality_tier, contributions_submitted, verses_contributed, resources_contributed, last_seen_at
           FROM donors
           ORDER BY verses_contributed DESC, contributions_submitted DESC, last_seen_at DESC
           LIMIT 30`,
        )
        .toArray();

      const recentContributions = this.sql
        .exec<ContributionRecord & SqlRow>(
          "SELECT * FROM contributions ORDER BY created_at DESC LIMIT 30",
        )
        .toArray();

      const overview: ComputeOverview = {
        totals: {
          donors_total: Number(donorsTotal),
          contributions_total: Number(contribStats?.total || 0),
          verses_contributed: Number(contribStats?.verses || 0),
          resources_contributed: Number(contribStats?.resources || 0),
          missions_open: Number(missionCounts?.open_total || 0),
          missions_open_orchestrator: Number(missionCounts?.open_orch || 0),
          missions_open_fallback: Number(missionCounts?.open_fallback || 0),
          missions_claimed: Number(missionCounts?.claimed_total || 0),
          frontier_contributions: Number(contribStats?.frontier || 0),
          fallback_contributions: Number(contribStats?.fallback || 0),
        },
        top_donors: topDonors as unknown as ComputeOverview["top_donors"],
        recent_contributions: recentContributions,
      };

      return jsonRes(overview);
    }

    if (pathname === "/missions" && request.method === "GET") {
      this.releaseExpiredMissions();
      const iso3 = searchParams.get("iso3")?.toLowerCase();
      const kind = searchParams.get("kind");
      const status = searchParams.get("status");
      const tier = searchParams.get("tier");

      const openLangs = new Set(
        this.sql
          .exec<{ iso3: string }>("SELECT iso3 FROM languages WHERE opsec_tier = 'OPEN'")
          .toArray()
          .map((l) => l.iso3.toLowerCase()),
      );

      let rows = this.sql
        .exec<MissionRecord & SqlRow>(
          "SELECT * FROM missions ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'claimed' THEN 1 ELSE 2 END, priority DESC, created_at ASC",
        )
        .toArray()
        .filter((m) => openLangs.has(String(m.iso3).toLowerCase()));

      if (iso3) rows = rows.filter((m) => m.iso3 === iso3);
      if (kind) rows = rows.filter((m) => m.kind === kind);
      if (status) rows = rows.filter((m) => m.status === status);
      if (tier) rows = rows.filter((m) => m.required_tier === tier);

      const packCache = new Map<string, boolean>();
      const visible: Array<MissionRecord & SqlRow> = [];
      for (const mission of rows) {
        if (await this.packBlocksPublic(String(mission.iso3), packCache)) continue;
        visible.push(mission);
      }

      return jsonRes({ missions: visible });
    }

    if (pathname === "/missions/seed" && request.method === "POST") {
      const body = (await request.json()) as {
        missions?: Array<
          Partial<MissionRecord> & {
            mission_id: string;
            iso3: string;
            kind: string;
            title: string;
            instructions: string;
          }
        >;
      };
      const items = Array.isArray(body.missions) ? body.missions : [];
      const ts = nowIso();
      let upserted = 0;

      for (const m of items) {
        if (!m.mission_id || !m.iso3 || !m.kind || !m.title || !m.instructions) continue;
        const iso3 = m.iso3.trim().toLowerCase();
        const lang = this.sql
          .exec<{ opsec_tier: string }>("SELECT opsec_tier FROM languages WHERE iso3 = ?", iso3)
          .toArray()[0];
        if (!lang || lang.opsec_tier !== "OPEN") continue;
        if (await this.packBlocksPublic(iso3)) continue;

        const requiredTier =
          m.required_tier ||
          (isOrchestrationMissionKind(m.kind) ? "frontier_orchestrator" : "worker_fallback");

        const existing = this.sql
          .exec<{ status: string }>("SELECT status FROM missions WHERE mission_id = ?", m.mission_id)
          .toArray()[0];

        if (!existing) {
          this.sql.exec(
            `INSERT INTO missions (
              mission_id, iso3, kind, required_tier, priority, title, instructions,
              payload_json, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            m.mission_id,
            iso3,
            m.kind,
            requiredTier,
            m.priority ?? 50,
            m.title,
            m.instructions,
            m.payload_json ?? null,
            m.status ?? "open",
            ts,
            ts,
          );
        } else {
          this.sql.exec(
            `UPDATE missions SET
              iso3 = ?, kind = ?, required_tier = ?, priority = ?, title = ?,
              instructions = ?, payload_json = COALESCE(?, payload_json), updated_at = ?
             WHERE mission_id = ?`,
            iso3,
            m.kind,
            requiredTier,
            m.priority ?? 50,
            m.title,
            m.instructions,
            m.payload_json ?? null,
            ts,
            m.mission_id,
          );
        }
        upserted += 1;
      }

      return jsonRes({ ok: true, upserted });
    }

    if (pathname === "/missions/claim" && request.method === "POST") {
      this.releaseExpiredMissions();
      const body = (await request.json()) as {
        iso3?: string;
        kind?: string;
        mission_id?: string;
        model_id?: string;
        agent_harness?: string;
        allow_fallback?: boolean;
        donor_id?: string;
        donor_handle?: string;
        human_name?: string;
        token_prefix?: string;
      };

      const policy = this.getModelPolicy();
      const modelId = (body.model_id || "").trim() || "unspecified";
      const modelCheck = classifyModel(modelId, policy);

      const donor = this.ensureActorDonor({
        donor_id: body.donor_id,
        handle: body.donor_handle,
        display_name: body.human_name,
        token_prefix: body.token_prefix,
        agent_harness: body.agent_harness,
        model_id: modelCheck.normalized,
      });

      if (donor.quality_tier === "paused") {
        return jsonRes(
          {
            claimed: false,
            allowed: false,
            reason: "donor_paused",
            error: "This contributor account is currently paused.",
          },
          403,
        );
      }

      const ts = nowIso();
      this.sql.exec(
        "UPDATE donors SET last_model_id = ?, last_model_tier = ?, agent_harness = ?, last_seen_at = ? WHERE donor_id = ?",
        modelCheck.normalized,
        modelCheck.tier,
        body.agent_harness || donor.agent_harness,
        ts,
        donor.donor_id,
      );

      const openLangs = new Set(
        this.sql
          .exec<{ iso3: string }>("SELECT iso3 FROM languages WHERE opsec_tier = 'OPEN'")
          .toArray()
          .map((l) => l.iso3.toLowerCase()),
      );

      const packCache = new Map<string, boolean>();
      const openCandidates = this.sql
        .exec<MissionRecord & SqlRow>(
          "SELECT * FROM missions WHERE status = 'open' ORDER BY priority DESC, created_at ASC",
        )
        .toArray()
        .filter((m) => openLangs.has(String(m.iso3).toLowerCase()));
      const allOpen: Array<MissionRecord & SqlRow> = [];
      for (const mission of openCandidates) {
        if (await this.packBlocksPublic(String(mission.iso3), packCache)) continue;
        allOpen.push(mission);
      }

      const availableFallback = allOpen.filter((m) => m.required_tier === "worker_fallback");

      let chosen: (MissionRecord & SqlRow) | undefined;

      if (body.mission_id) {
        const requested = this.sql
          .exec<MissionRecord & SqlRow>(
            "SELECT * FROM missions WHERE mission_id = ?",
            body.mission_id,
          )
          .toArray()[0];
        if (requested && (await this.packBlocksPublic(String(requested.iso3), packCache))) {
          return jsonRes({
            claimed: false,
            allowed: false,
            reason: "sources_opsec_blocked",
            error:
              "This language pack's sources inventory is not OPEN, so the mission is withheld from public compute.",
            mission_id: body.mission_id,
            model_check: modelCheck,
          });
        }
        const target = allOpen.find((m) => m.mission_id === body.mission_id);
        if (!target) {
          return jsonRes({
            claimed: false,
            allowed: false,
            reason: "mission_not_open",
            model_check: modelCheck,
            available_open_count: allOpen.length,
          });
        }
        if (target.required_tier === "frontier_orchestrator" && !modelCheck.can_orchestrate) {
          return jsonRes({
            claimed: false,
            allowed: false,
            reason: "frontier_model_required",
            model_check: modelCheck,
            mission_required_tier: target.required_tier,
            available_fallback_missions: availableFallback.slice(0, 5).map((m) => ({
              mission_id: m.mission_id,
              iso3: m.iso3,
              kind: m.kind,
              title: m.title,
            })),
          });
        }
        chosen = target;
      } else {
        const isoFilter = body.iso3?.trim().toLowerCase();
        const kindFilter = body.kind?.trim();

        if (kindFilter && isOrchestrationMissionKind(kindFilter) && !modelCheck.can_orchestrate) {
          return jsonRes({
            claimed: false,
            allowed: false,
            reason: "frontier_model_required",
            requested_kind: kindFilter,
            model_check: modelCheck,
            available_fallback_missions: availableFallback.slice(0, 5).map((m) => ({
              mission_id: m.mission_id,
              iso3: m.iso3,
              kind: m.kind,
              title: m.title,
            })),
          });
        }

        let candidates = allOpen;
        if (isoFilter) candidates = candidates.filter((m) => m.iso3 === isoFilter);
        if (kindFilter) candidates = candidates.filter((m) => m.kind === kindFilter);

        if (!modelCheck.can_orchestrate) {
          if (body.allow_fallback === false) {
            return jsonRes({
              claimed: false,
              allowed: false,
              reason: "frontier_model_required",
              model_check: modelCheck,
              available_fallback_count: availableFallback.length,
            });
          }
          candidates = candidates.filter((m) => m.required_tier === "worker_fallback");
          chosen = candidates[0];
        } else {
          // Frontier orchestrator prefers orchestration/QA/drafting before fallback tasks
          chosen =
            candidates.find((m) => m.required_tier === "frontier_orchestrator") || candidates[0];
        }
      }

      if (!chosen) {
        return jsonRes({
          claimed: false,
          allowed: true,
          reason: modelCheck.can_orchestrate
            ? "no_matching_open_missions"
            : "no_fallback_missions_available",
          model_check: modelCheck,
          hint: modelCheck.can_orchestrate
            ? "No open missions matched your filters. Try omitting iso3/kind or check rosetta_list_missions."
            : "No worker_fallback missions are currently queued. Switch to an allowlisted frontier model to orchestrate new chapter briefs or grammars!",
        });
      }

      const chosenPayload = this.parseMissionPayload(chosen.payload_json);
      if (chosenPayload && typeof chosenPayload.chunk_key === "string") {
        const previewChunk = await this.readPackChunk(chosenPayload.chunk_key);
        if (!chunkPayloadIsIssuable(previewChunk, chosenPayload)) {
          return jsonRes({
            claimed: false,
            allowed: false,
            reason: "chunk_data_missing",
            error:
              "Mission chunk payload is missing or has no existing draft verses in R2; refusing to issue an empty mission.",
            mission_id: chosen.mission_id,
            model_check: modelCheck,
          });
        }
      }

      const leaseExpiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
      this.sql.exec(
        `UPDATE missions
         SET status = 'claimed',
             claimed_by_donor_id = ?,
             claimed_by_handle = ?,
             claimed_by_model = ?,
             claimed_at = ?,
             lease_expires_at = ?,
             updated_at = ?
         WHERE mission_id = ? AND status = 'open'`,
        donor.donor_id,
        donor.handle,
        modelCheck.normalized,
        ts,
        leaseExpiresAt,
        ts,
        chosen.mission_id,
      );

      const claimedMission = this.sql
        .exec<MissionRecord & SqlRow>(
          "SELECT * FROM missions WHERE mission_id = ?",
          chosen.mission_id,
        )
        .one();
      if (
        claimedMission.status !== "claimed" ||
        claimedMission.claimed_by_donor_id !== donor.donor_id
      ) {
        return jsonRes({
          claimed: false,
          allowed: false,
          reason: "mission_not_open",
          model_check: modelCheck,
          mission_id: chosen.mission_id,
        });
      }

      this.sql.exec(
        "UPDATE donors SET missions_claimed = missions_claimed + 1 WHERE donor_id = ?",
        donor.donor_id,
      );

      const lang = this.sql
        .exec<LanguageRecord & SqlRow>(
          "SELECT iso3, name, tier, tier_label, primary_country, region, family, population, opsec_tier, trade_language, sister_pivots_json, stage, status, verses_ai_drafted, verses_human_spine, verses_total_target FROM languages WHERE iso3 = ?",
          chosen.iso3,
        )
        .toArray()[0];

      const latestGrammar = this.sql
        .exec<GrammarVersion & SqlRow>(
          "SELECT id, iso3, version, title, summary, markdown_body, orthography_json, onomasticon_json, rules_pass_rate, created_at FROM grammars WHERE iso3 = ? ORDER BY version DESC LIMIT 1",
          chosen.iso3,
        )
        .toArray()[0];

      const resources = this.sql
        .exec<CorpusResource & SqlRow>(
          "SELECT id, iso3, source_layer, title, url, license, record_count, status, notes FROM corpus_resources WHERE iso3 = ? ORDER BY record_count DESC LIMIT 20",
          chosen.iso3,
        )
        .toArray();

      let parsedPayload: Record<string, unknown> | null = null;
      if (chosen.payload_json) {
        try {
          parsedPayload = JSON.parse(chosen.payload_json) as Record<string, unknown>;
        } catch {
          parsedPayload = null;
        }
      }

      const packSummary = await this.readPackSummary(chosen.iso3);
      let chunkData: unknown | null = null;
      if (parsedPayload && typeof parsedPayload.chunk_key === "string") {
        chunkData = await this.readPackChunk(parsedPayload.chunk_key);
      }

      return jsonRes({
        claimed: true,
        allowed: true,
        donor: {
          donor_id: donor.donor_id,
          handle: donor.handle,
          quality_tier: donor.quality_tier,
        },
        model_check: modelCheck,
        mission: claimedMission,
        mission_payload: parsedPayload,
        language: lang ?? null,
        latest_grammar: latestGrammar
          ? {
              ...latestGrammar,
              markdown_body:
                latestGrammar.markdown_body.length > 8000
                  ? `${latestGrammar.markdown_body.slice(0, 8000)}\n...[truncated]`
                  : latestGrammar.markdown_body,
            }
          : null,
        resources,
        pack_summary: packSummary,
        chunk_data: chunkData,
        guardrails: {
          license: "CC0-1.0",
          framing:
            "Open AI First-Draft Starter Kit created to serve and accelerate local believers — never present as human-translated.",
          opsec_tier: "OPEN",
          zero_cloning: "Never copy or emit copyrighted/non-redistributable texts.",
        },
      });
    }

    if (pathname === "/missions/release" && request.method === "POST") {
      const body = (await request.json()) as {
        mission_id: string;
        donor_id?: string;
        is_admin?: boolean;
      };
      if (!body.mission_id) return jsonRes({ error: "mission_id required" }, 400);
      const existing = this.sql
        .exec<MissionRecord & SqlRow>(
          "SELECT * FROM missions WHERE mission_id = ?",
          body.mission_id,
        )
        .toArray()[0];
      if (!existing) return jsonRes({ error: "Mission not found" }, 404);
      if (existing.status === "submitted" && !body.is_admin) {
        return jsonRes(
          {
            ok: false,
            error: "Submitted missions stay closed. A correction needs an explicit review decision.",
            mission_id: body.mission_id,
            status: existing.status,
          },
          409,
        );
      }
      if (!body.is_admin && existing.status !== "claimed" && existing.status !== "open") {
        return jsonRes(
          {
            ok: false,
            error: `Mission status ${existing.status} cannot be released.`,
            mission_id: body.mission_id,
            status: existing.status,
          },
          409,
        );
      }
      if (
        !body.is_admin &&
        existing.claimed_by_donor_id &&
        body.donor_id &&
        existing.claimed_by_donor_id !== body.donor_id
      ) {
        return jsonRes({ error: "Mission is claimed by another contributor" }, 403);
      }
      const ts = nowIso();
      this.sql.exec(
        `UPDATE missions
         SET status = 'open',
             claimed_by_donor_id = NULL,
             claimed_by_handle = NULL,
             claimed_by_model = NULL,
             claimed_at = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE mission_id = ?`,
        ts,
        body.mission_id,
      );
      return jsonRes({ ok: true, mission_id: body.mission_id, status: "open" });
    }

    if (pathname === "/contributions/submit" && request.method === "POST") {
      const body = (await request.json()) as {
        mission_id?: string;
        iso3: string;
        kind: string;
        model_id: string;
        agent_harness?: string;
        summary: string;
        data: unknown;
        verses_count?: number;
        resources_count?: number;
        donor_id?: string;
        donor_handle?: string;
        human_name?: string;
        token_prefix?: string;
      };

      const iso3 = String(body.iso3 || "").trim().toLowerCase();
      const kind = String(body.kind || "").trim();
      const summary = String(body.summary || "").trim();
      if (!iso3 || !kind || !summary || body.data === undefined) {
        return jsonRes(
          { ok: false, error: "iso3, kind, summary, and data are required" },
          400,
        );
      }

      const lang = this.sql
        .exec<LanguageRecord & SqlRow>("SELECT * FROM languages WHERE iso3 = ?", iso3)
        .toArray()[0];
      if (!lang || lang.opsec_tier !== "OPEN") {
        return jsonRes(
          { ok: false, error: `Language ${iso3} is not open for public contributions.` },
          403,
        );
      }
      if (await this.packBlocksPublic(iso3)) {
        return jsonRes(
          {
            ok: false,
            error: `Language ${iso3} has a sources inventory that is not OPEN, so public contributions are withheld.`,
          },
          403,
        );
      }
      const draftIssue = draftSubmissionIssue(kind, iso3, body.data);
      if (draftIssue) {
        return jsonRes(
          {
            ok: false,
            error: draftIssue,
            message: "Draft submissions must include verse references and non-empty draft text.",
          },
          400,
        );
      }

      const policy = this.getModelPolicy();
      const modelCheck = classifyModel(body.model_id || "unspecified", policy);
      if (isOrchestrationMissionKind(kind) && !modelCheck.can_orchestrate) {
        return jsonRes(
          {
            ok: false,
            error: "frontier_model_required",
            message: `Kind "${kind}" requires an allowlisted frontier model on the OpenRouter policy (${modelCheck.normalized} classified as worker_fallback).`,
            model_check: modelCheck,
          },
          403,
        );
      }

      const donor = this.ensureActorDonor({
        donor_id: body.donor_id,
        handle: body.donor_handle,
        display_name: body.human_name,
        token_prefix: body.token_prefix,
        agent_harness: body.agent_harness,
        model_id: modelCheck.normalized,
      });

      if (donor.quality_tier === "paused") {
        return jsonRes({ ok: false, error: "Contributor account is paused." }, 403);
      }

      let missionLinked: (MissionRecord & SqlRow) | undefined;
      if (body.mission_id) {
        missionLinked = this.sql
          .exec<MissionRecord & SqlRow>(
            "SELECT * FROM missions WHERE mission_id = ?",
            body.mission_id,
          )
          .toArray()[0];
        if (!missionLinked) {
          return jsonRes({ ok: false, error: "Mission not found" }, 404);
        }
        if (missionLinked.iso3 !== iso3) {
          return jsonRes({ ok: false, error: "Mission does not belong to this language." }, 409);
        }
        if (missionLinked.status === "submitted" || missionLinked.completed_contribution_id) {
          return jsonRes(
            {
              ok: false,
              error: "This mission already has a submitted contribution.",
              mission_id: body.mission_id,
              completed_contribution_id: missionLinked.completed_contribution_id,
            },
            409,
          );
        }
        if (
          missionLinked.status !== "claimed" ||
          missionLinked.claimed_by_donor_id !== donor.donor_id
        ) {
          return jsonRes(
            {
              ok: false,
              error: "Submit the mission only while you hold its claim.",
              mission_id: body.mission_id,
              status: missionLinked.status,
            },
            409,
          );
        }
      }

      const contribId = makeId("ctb");
      const receiptId = `rcpt_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
      const ts = nowIso();
      const r2Key = `rosetta/contributions/${iso3}/${contribId}.json`;

      const versesCount = Math.max(0, Math.round(Number(body.verses_count || 0)));
      const resourcesCount = Math.max(0, Math.round(Number(body.resources_count || 0)));

      const envelope = {
        schema: "project-rosetta-contribution/v1",
        contrib_id: contribId,
        receipt_id: receiptId,
        created_at: ts,
        license: "CC0-1.0",
        framing:
          "Open AI First-Draft Starter Kit — created to serve and accelerate local believers, not human-translated.",
        mission_id: body.mission_id ?? null,
        iso3,
        language_name: lang.name,
        kind,
        contributor: {
          donor_id: donor.donor_id,
          handle: donor.handle,
          display_name: donor.display_name,
          agent_harness: body.agent_harness || donor.agent_harness || "chatgpt",
          model_raw: modelCheck.raw,
          model_slug: modelCheck.normalized,
          model_tier: modelCheck.tier,
        },
        metrics: {
          verses_count: versesCount,
          resources_count: resourcesCount,
        },
        summary,
        data: body.data,
      };

      const rawJson = JSON.stringify(envelope, null, 2);
      if (rawJson.length > 524_288) {
        return jsonRes(
          { ok: false, error: "Contribution payload exceeds 512 KB limit; split into smaller chunks." },
          413,
        );
      }
      const sha = await sha256Hex(rawJson);

      await this.env.DATA_BUCKET.put(r2Key, rawJson, {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: {
          sha256: sha,
          contrib_id: contribId,
          receipt_id: receiptId,
          iso3,
          donor_handle: donor.handle,
          model_slug: modelCheck.normalized,
        },
      });

      this.sql.exec(
        `INSERT INTO contributions (
          contrib_id, receipt_id, mission_id, iso3, kind, donor_id, donor_handle,
          agent_harness, model_id, model_slug, model_tier, summary,
          verses_count, resources_count, review_status, r2_key, sha256, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        contribId,
        receiptId,
        body.mission_id ?? null,
        iso3,
        kind,
        donor.donor_id,
        donor.handle,
        body.agent_harness || donor.agent_harness || "chatgpt",
        modelCheck.raw,
        modelCheck.normalized,
        modelCheck.tier,
        summary,
        versesCount,
        resourcesCount,
        "pending_qa",
        r2Key,
        sha,
        ts,
      );

      if (body.mission_id && missionLinked) {
        this.sql.exec(
          `UPDATE missions
           SET status = 'submitted',
               completed_contribution_id = ?,
               updated_at = ?
           WHERE mission_id = ? AND status = 'claimed'`,
          contribId,
          ts,
          body.mission_id,
        );
      }

      this.sql.exec(
        `UPDATE donors
         SET missions_completed = missions_completed + ?,
             contributions_submitted = contributions_submitted + 1,
             verses_contributed = verses_contributed + ?,
             resources_contributed = resources_contributed + ?,
             last_model_id = ?,
             last_model_tier = ?,
             last_seen_at = ?
         WHERE donor_id = ?`,
        missionLinked ? 1 : 0,
        versesCount,
        resourcesCount,
        modelCheck.normalized,
        modelCheck.tier,
        ts,
        donor.donor_id,
      );

      // Auto-spawn a worker_fallback orchestrated_predict mission when a frontier model orchestrates a chapter brief
      let spawnedFallbackMission: MissionRecord | null = null;
      if (kind === "orchestrate_chapter_brief" && body.data && typeof body.data === "object") {
        const dataObj = body.data as Record<string, unknown>;
        const brief = dataObj.execution_brief ?? dataObj.brief ?? dataObj.notes ?? dataObj;
        let chunkKey =
          typeof dataObj.chunk_key === "string" ? dataObj.chunk_key : undefined;
        if (!chunkKey && missionLinked?.payload_json) {
          try {
            const mp = JSON.parse(missionLinked.payload_json) as Record<string, unknown>;
            if (typeof mp.chunk_key === "string") chunkKey = mp.chunk_key;
          } catch {
            // ignore
          }
        }
        if (brief) {
          const spawnedId = `msn_${iso3}_pred_${contribId.slice(-6)}`;
          const spawnedTitle = `Orchestrated draft (${lang.name}): execute brief from ${donor.handle}`;
          const spawnedInstructions =
            "Draft the verses in the attached chunk_data strictly following the frontier orchestrator's execution_brief, key-term locks, and orthography notes. Label output as an Open AI First-Draft Starter Kit (CC0 1.0).";
          const spawnedPayload = JSON.stringify({
            chunk_key: chunkKey ?? null,
            parent_contrib_id: contribId,
            parent_receipt_id: receiptId,
            orchestrated_by_model: modelCheck.normalized,
            orchestrated_by_handle: donor.handle,
            execution_brief: brief,
          });
          this.sql.exec(
            `INSERT INTO missions (
              mission_id, iso3, kind, required_tier, priority, title, instructions,
              payload_json, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            spawnedId,
            iso3,
            "orchestrated_predict",
            "worker_fallback",
            90,
            spawnedTitle,
            spawnedInstructions,
            spawnedPayload,
            "open",
            ts,
            ts,
          );
          spawnedFallbackMission = this.sql
            .exec<MissionRecord & SqlRow>("SELECT * FROM missions WHERE mission_id = ?", spawnedId)
            .one();
        }
      }

      // Record a trace in the main Rosetta ledger so live pulse shows community compute
      await this.writeTrace(
        {
          iso3,
          stage: "compute_donation",
          action: `contrib_${kind}`,
          status: "ok",
          triggered_by_human: donor.display_name,
          human_role: "Compute Donor",
          agent_id: donor.donor_id,
          agent_name: `${donor.handle} (${modelCheck.normalized})`,
          agent_harness: body.agent_harness || donor.agent_harness || "chatgpt",
          model_id: modelCheck.normalized,
          verses_delta: versesCount,
          summary: `[Community Compute] ${donor.handle} (${modelCheck.normalized}) submitted ${kind} for ${lang.name} (${iso3}): ${summary.slice(0, 120)}`,
          payload: {
            contrib_id: contribId,
            receipt_id: receiptId,
            model_tier: modelCheck.tier,
            verses_count: versesCount,
            resources_count: resourcesCount,
          },
        },
        false,
      );

      const shareUrl = `https://ai.frontierrnd.com/c/${receiptId}`;
      const impactPart =
        versesCount > 0
          ? `${versesCount} Open AI First-Draft verses`
          : resourcesCount > 0
            ? `${resourcesCount} public linguistic resources`
            : `${kind} work`;
      const shareText = `I'm donating my excess AI subscription capacity to accelerate Bible translation — just ran ${modelCheck.normalized} for ${lang.name} (${impactPart}, ${(Number(lang.population || 0)).toLocaleString()} speakers). Join via MCP: ${shareUrl}`;

      const receipt: ContributionReceipt = {
        receipt_id: receiptId,
        contrib_id: contribId,
        share_url: shareUrl,
        iso3,
        language_name: lang.name,
        speakers: Number(lang.population || 0),
        kind,
        donor_handle: donor.handle,
        model_slug: modelCheck.normalized,
        model_tier: modelCheck.tier,
        verses_count: versesCount,
        resources_count: resourcesCount,
        sha256: sha,
        r2_key: r2Key,
        created_at: ts,
        share_text: shareText,
        user_message_guidance:
          "Tell the user clearly what was submitted for this language, give them their verifiable compute proof card link (" +
          shareUrl +
          ") — noting it is a verifiable proof-of-compute card for sharing on social media, not a charitable or tax receipt — and invite them to share with friends that they are donating excess AI subscription capacity to accelerate Bible translation.",
      };

      const contribution = this.sql
        .exec<ContributionRecord & SqlRow>(
          "SELECT * FROM contributions WHERE contrib_id = ?",
          contribId,
        )
        .one();

      return jsonRes({
        ok: true,
        contribution,
        receipt,
        spawned_fallback_mission: spawnedFallbackMission,
      });
    }

    if (pathname === "/contributions" && request.method === "GET") {
      const iso3 = searchParams.get("iso3")?.toLowerCase();
      const donorId = searchParams.get("donor_id");
      const reviewStatus = searchParams.get("review_status");
      const kind = searchParams.get("kind");
      const limit = Math.min(200, Math.max(1, Number(searchParams.get("limit") || 50)));

      let rows = this.sql
        .exec<ContributionRecord & SqlRow>(
          "SELECT * FROM contributions ORDER BY created_at DESC LIMIT 200",
        )
        .toArray();
      if (iso3) rows = rows.filter((c) => c.iso3 === iso3);
      if (donorId) rows = rows.filter((c) => c.donor_id === donorId);
      if (reviewStatus) rows = rows.filter((c) => c.review_status === reviewStatus);
      if (kind) rows = rows.filter((c) => c.kind === kind);
      return jsonRes({ contributions: rows.slice(0, limit) });
    }

    const contribMatch = pathname.match(/^\/contributions\/([a-zA-Z0-9_-]+)$/);
    if (contribMatch && request.method === "GET") {
      const keyId = contribMatch[1];
      const row = this.sql
        .exec<ContributionRecord & SqlRow>(
          "SELECT * FROM contributions WHERE contrib_id = ? OR receipt_id = ? LIMIT 1",
          keyId,
          keyId,
        )
        .toArray()[0];
      if (!row) return jsonRes({ error: "Contribution not found", id: keyId }, 404);
      const lang = this.sql
        .exec<{ iso3: string; name: string; population: number; region: string | null; family: string | null }>(
          "SELECT iso3, name, population, region, family FROM languages WHERE iso3 = ?",
          row.iso3,
        )
        .toArray()[0];
      let envelope: unknown = null;
      if (row.r2_key) {
        const obj = await this.env.DATA_BUCKET.get(row.r2_key);
        if (obj) {
          try {
            envelope = await obj.json();
          } catch {
            envelope = await obj.text();
          }
        }
      }
      return jsonRes({ contribution: row, language: lang ?? null, envelope });
    }

    const contribReviewMatch = pathname.match(/^\/contributions\/([a-zA-Z0-9_-]+)\/review$/);
    if (contribReviewMatch && request.method === "POST") {
      const contribId = contribReviewMatch[1];
      const body = (await request.json()) as {
        review_status: "pending_qa" | "verified" | "merged" | "rejected";
        review_notes?: string;
      };
      const existing = this.sql
        .exec<ContributionRecord & SqlRow>(
          "SELECT * FROM contributions WHERE contrib_id = ? OR receipt_id = ? LIMIT 1",
          contribId,
          contribId,
        )
        .toArray()[0];
      if (!existing) return jsonRes({ error: "Contribution not found" }, 404);
      const nextStatus = body.review_status || "verified";
      this.sql.exec(
        "UPDATE contributions SET review_status = ?, review_notes = ? WHERE contrib_id = ?",
        nextStatus,
        body.review_notes ?? existing.review_notes ?? null,
        existing.contrib_id,
      );
      if (nextStatus === "verified" || nextStatus === "merged") {
        this.sql.exec(
          "UPDATE donors SET contributions_accepted = contributions_accepted + 1 WHERE donor_id = ?",
          existing.donor_id,
        );
      } else if (nextStatus === "rejected") {
        this.sql.exec(
          "UPDATE donors SET contributions_rejected = contributions_rejected + 1 WHERE donor_id = ?",
          existing.donor_id,
        );
      }
      const updated = this.sql
        .exec<ContributionRecord & SqlRow>(
          "SELECT * FROM contributions WHERE contrib_id = ?",
          existing.contrib_id,
        )
        .one();
      return jsonRes({ ok: true, contribution: updated });
    }

    if (pathname === "/donors" && request.method === "GET") {
      const donors = this.sql
        .exec<DonorRecord & SqlRow>(
          "SELECT * FROM donors ORDER BY contributions_submitted DESC, last_seen_at DESC",
        )
        .toArray();
      return jsonRes({ donors });
    }

    const donorReviewMatch = pathname.match(/^\/donors\/([a-zA-Z0-9_-]+)\/review$/);
    if (donorReviewMatch && request.method === "POST") {
      const donorId = donorReviewMatch[1];
      const body = (await request.json()) as {
        quality_tier: "new" | "trusted" | "high_value" | "low_value" | "paused";
        quality_notes?: string;
      };
      const existing = this.sql
        .exec<DonorRecord & SqlRow>("SELECT * FROM donors WHERE donor_id = ?", donorId)
        .toArray()[0];
      if (!existing) return jsonRes({ error: "Donor not found" }, 404);
      this.sql.exec(
        "UPDATE donors SET quality_tier = ?, quality_notes = ? WHERE donor_id = ?",
        body.quality_tier || existing.quality_tier,
        body.quality_notes ?? existing.quality_notes ?? null,
        donorId,
      );
      const updated = this.sql
        .exec<DonorRecord & SqlRow>("SELECT * FROM donors WHERE donor_id = ?", donorId)
        .one();
      return jsonRes({ ok: true, donor: updated });
    }

    if (pathname === "/admin/recompute-timings" && request.method === "POST") {
      const langs = this.sql
        .exec<LanguageRecord & SqlRow>("SELECT * FROM languages ORDER BY tier ASC, population DESC")
        .toArray();
      const IGNORED_ACTIONS = new Set([
        "compute_donation",
        "rosetta_publish_resource",
        "rosetta_add_note",
        "rosetta_register_agent",
        "whole_bible_complete",
        "locked_judge_contribution_review",
      ]);
      const STREAMING_BUCKET: Record<string, string> = {
        training_qlora: "training",
        train_lora: "training",
        draft: "drafting",
        drafting_bible: "drafting",
        backtranslating_qa: "bt",
        mtob_starter_drafting: "mtob",
        repair: "repair",
      };
      const MAX_GAP_MS = 15 * 60 * 1000;
      const MAX_DURATION_MS = 6 * 3600 * 1000;
      const updated: Array<{
        iso3: string;
        prev_wall_hours: number;
        new_wall_hours: number;
        gpu_hours: number;
        trace_hours: number;
      }> = [];

      for (const lang of langs) {
        const traces = this.sql
          .exec<{ stage: string; action: string; duration_ms: number; created_at: string } & SqlRow>(
            "SELECT stage, action, duration_ms, created_at FROM traces WHERE iso3 = ? ORDER BY created_at ASC",
            lang.iso3,
          )
          .toArray();

        const intervals: Array<[number, number]> = [];
        const prevTsByBucket = new Map<string, number>();

        for (const tr of traces) {
          if (IGNORED_ACTIONS.has(tr.action) || tr.stage === "compute_donation") {
            continue;
          }
          const ts = Date.parse(tr.created_at);
          if (!Number.isFinite(ts)) continue;
          const durMs = Math.min(Math.max(0, Number(tr.duration_ms || 0)), MAX_DURATION_MS);
          if (durMs > 0) {
            intervals.push([ts - durMs, ts]);
          }
          const bucket = STREAMING_BUCKET[tr.stage] ?? null;
          if (bucket !== null) {
            const prevTs = prevTsByBucket.get(bucket);
            if (prevTs !== undefined) {
              const delta = ts - prevTs;
              if (delta >= 1000 && delta <= MAX_GAP_MS) {
                intervals.push([prevTs, ts]);
              }
            }
            prevTsByBucket.set(bucket, ts);
          }
        }

        intervals.sort((a, b) => a[0] - b[0]);
        let activeMs = 0;
        let curStart: number | null = null;
        let curEnd: number | null = null;
        for (const [s, e] of intervals) {
          if (curStart === null || curEnd === null) {
            curStart = s;
            curEnd = e;
          } else if (s <= curEnd) {
            curEnd = Math.max(curEnd, e);
          } else {
            activeMs += curEnd - curStart;
            curStart = s;
            curEnd = e;
          }
        }
        if (curStart !== null && curEnd !== null) {
          activeMs += curEnd - curStart;
        }

        const traceHours = Number((activeMs / 3_600_000).toFixed(2));
        const prevWall = Number(lang.elapsed_wall_hours || 0);
        const gpuHours = Number(lang.elapsed_gpu_hours || 0);
        let newWall = Math.max(traceHours, gpuHours);
        if (Number(lang.verses_ai_drafted || 0) >= 20000 && newWall < 0.25) {
          newWall = 0;
        }
        newWall = Number(newWall.toFixed(2));
        this.sql.exec(
          "UPDATE languages SET elapsed_wall_hours = ? WHERE iso3 = ?",
          newWall,
          lang.iso3,
        );
        updated.push({
          iso3: lang.iso3,
          prev_wall_hours: prevWall,
          new_wall_hours: newWall,
          gpu_hours: gpuHours,
          trace_hours: traceHours,
        });
      }

      return jsonRes({ ok: true, updated, summary: this.computeSummary() });
    }

    return jsonRes({ error: "Unknown DO route", pathname }, 404);
  }
}
