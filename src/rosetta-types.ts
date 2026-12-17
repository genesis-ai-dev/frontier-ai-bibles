export interface Env {
  ASSETS: Fetcher;
  DATA_BUCKET: R2Bucket;
  ROSETTA_LEDGER: DurableObjectNamespace;
  PUBLISH_TOKEN?: string;
  ROSETTA_ADMIN_TOKEN?: string;
}

export interface ActorIdentity {
  human_name: string;
  human_role: string;
  team: string;
  agent_id: string;
  agent_name: string;
  agent_harness: string;
  model_id: string;
  auth_mode: "admin" | "token" | "volunteer" | "anonymous";
  token_prefix?: string;
  scopes?: string[];
  donor_id?: string;
}

export interface DonorRecord {
  donor_id: string;
  handle: string;
  display_name: string;
  token_prefix: string;
  agent_harness: string;
  preferred_model_id: string | null;
  last_model_id: string | null;
  last_model_tier: string | null;
  budget_policy: string;
  reset_schedule_note: string | null;
  cadence_policy?: string | null;
  custom_schedule_prompt?: string | null;
  can_review_languages?: number;
  review_languages_text?: string | null;
  review_email?: string | null;
  quality_tier: string;
  quality_notes: string | null;
  missions_claimed: number;
  missions_completed: number;
  contributions_submitted: number;
  contributions_accepted: number;
  contributions_rejected: number;
  verses_contributed: number;
  resources_contributed: number;
  created_at: string;
  last_seen_at: string;
}

export interface MissionRecord {
  mission_id: string;
  iso3: string;
  kind: string;
  required_tier: string;
  priority: number;
  title: string;
  instructions: string;
  payload_json: string | null;
  status: string;
  claimed_by_donor_id: string | null;
  claimed_by_handle: string | null;
  claimed_by_model: string | null;
  claimed_at: string | null;
  lease_expires_at: string | null;
  completed_contribution_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ContributionRecord {
  contrib_id: string;
  receipt_id: string;
  mission_id: string | null;
  iso3: string;
  kind: string;
  donor_id: string;
  donor_handle: string;
  agent_harness: string | null;
  model_id: string;
  model_slug: string;
  model_tier: string;
  summary: string;
  verses_count: number;
  resources_count: number;
  review_status: string;
  review_notes: string | null;
  r2_key: string;
  sha256: string;
  created_at: string;
}

export interface ContributionReceipt {
  receipt_id: string;
  contrib_id: string;
  share_url: string;
  iso3: string;
  language_name: string;
  speakers: number;
  kind: string;
  donor_handle: string;
  model_slug: string;
  model_tier: string;
  verses_count: number;
  resources_count: number;
  sha256: string;
  r2_key: string;
  created_at: string;
  share_text: string;
  user_message_guidance: string;
}

export interface ComputeOverview {
  totals: {
    donors_total: number;
    contributions_total: number;
    verses_contributed: number;
    resources_contributed: number;
    missions_open: number;
    missions_open_orchestrator: number;
    missions_open_fallback: number;
    missions_claimed: number;
    frontier_contributions: number;
    fallback_contributions: number;
  };
  top_donors: Array<{
    donor_id: string;
    handle: string;
    display_name: string;
    agent_harness: string;
    last_model_id: string | null;
    last_model_tier: string | null;
    quality_tier: string;
    contributions_submitted: number;
    verses_contributed: number;
    resources_contributed: number;
    last_seen_at: string;
  }>;
  recent_contributions: ContributionRecord[];
}

export interface LanguageRecord {
  iso3: string;
  name: string;
  glottocode: string | null;
  tier: number;
  tier_label: string | null;
  aag_required: string | null;
  primary_country: string | null;
  region: string | null;
  family: string | null;
  population: number;
  opsec_tier: string;
  trade_language: string | null;
  sister_pivots_json: string | null;
  stage: string;
  status: string;
  progress_pct: number;
  verses_human_spine: number;
  verses_ai_drafted: number;
  verses_total_target: number;
  green_pct: number | null;
  amber_pct: number | null;
  red_pct: number | null;
  heldout_chrf: number | null;
  captcha_pass_pct: number | null;
  captcha_reject_pct: number | null;
  elapsed_wall_hours: number;
  elapsed_gpu_hours: number;
  verses_per_hour: number;
  aquilla_url: string | null;
  dmm_status: string;
  pilot_role: string | null;
  qa_summary_json: string | null;
  captcha_report_json: string | null;
  sample_verses_json: string | null;
  onomasticon_json: string | null;
  started_at: string | null;
  updated_at: string;
}

export interface VelocityPoint {
  id?: number;
  recorded_at: string;
  iso3: string | null;
  label: string | null;
  cumulative_verses_drafted: number;
  cumulative_verses_green: number;
  languages_active: number;
  languages_drafted: number;
  verses_per_hour: number;
  estimated_hours_per_bible: number;
  notes: string | null;
  /** 'auto' when the ledger recorded the checkpoint itself; null for seeded rows. */
  source?: string | null;
  /** Pipeline stage the language was in when an automatic checkpoint was recorded. */
  stage?: string | null;
}

export interface CorpusResource {
  id: string;
  iso3: string;
  source_layer: string;
  title: string;
  url: string | null;
  license: string | null;
  record_count: number;
  status: string;
  sha256: string | null;
  r2_key: string | null;
  notes: string | null;
  added_by_human: string;
  added_by_agent: string;
  created_at: string;
}

export interface GrammarVersion {
  id: string;
  iso3: string;
  version: number;
  title: string;
  summary: string | null;
  markdown_body: string;
  orthography_json: string | null;
  onomasticon_json: string | null;
  rules_pass_rate: number | null;
  r2_key: string | null;
  sha256: string | null;
  authored_by_human: string;
  authored_by_agent: string;
  created_at: string;
}

export interface FieldNote {
  id: string;
  iso3: string | null;
  resource_id: string | null;
  grammar_id: string | null;
  note_type: string;
  title: string;
  body: string;
  authored_by_human: string;
  authored_by_agent: string;
  created_at: string;
}

export interface AgentRecord {
  agent_id: string;
  agent_name: string;
  agent_harness: string;
  model_id: string | null;
  human_name: string;
  human_role: string | null;
  team: string;
  status: string;
  current_task: string | null;
  current_iso3: string | null;
  total_traces: number;
  total_verses_logged: number;
  last_seen_at: string;
  created_at: string;
}

export interface TraceRecord {
  trace_id: string;
  iso3: string | null;
  stage: string;
  action: string;
  status: string;
  triggered_by_human: string;
  human_role: string | null;
  agent_id: string;
  agent_name: string;
  agent_harness: string | null;
  model_id: string | null;
  session_id: string | null;
  verses_delta: number;
  duration_ms: number;
  cost_usd: number;
  summary: string;
  r2_key: string | null;
  sha256: string | null;
  created_at: string;
}

export interface RosettaSummary {
  project: string;
  north_star: string;
  start_date: string;
  target_year: number;
  languages_total: number;
  languages_in_progress: number;
  languages_drafted: number;
  languages_queued: number;
  total_speakers: number;
  total_verses_drafted: number;
  total_verses_human_spine: number;
  total_verses_whole_bible: number;
  total_verses_verified_green: number;
  green_pct_weighted: number;
  avg_hours_per_bible: number;
  current_verses_per_hour: number;
  total_traces: number;
  total_resources: number;
  total_grammars: number;
  active_agents: number;
  registered_humans: number;
  updated_at: string;
}

export interface RosettaSeedPayload {
  meta?: Record<string, string>;
  languages?: Partial<LanguageRecord>[];
  velocity_points?: VelocityPoint[];
  corpus_resources?: Partial<CorpusResource>[];
  grammars?: Partial<GrammarVersion>[];
  field_notes?: Partial<FieldNote>[];
  agents?: Partial<AgentRecord>[];
  traces?: (Partial<TraceRecord> & { payload?: unknown })[];
}
