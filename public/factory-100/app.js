const NT_BOOKS = [
  ["MAT", "Matthew"],
  ["MRK", "Mark"],
  ["LUK", "Luke"],
  ["JHN", "John"],
  ["ACT", "Acts"],
  ["ROM", "Romans"],
  ["1CO", "1 Corinthians"],
  ["2CO", "2 Corinthians"],
  ["GAL", "Galatians"],
  ["EPH", "Ephesians"],
  ["PHP", "Philippians"],
  ["COL", "Colossians"],
  ["1TH", "1 Thessalonians"],
  ["2TH", "2 Thessalonians"],
  ["1TI", "1 Timothy"],
  ["2TI", "2 Timothy"],
  ["TIT", "Titus"],
  ["PHM", "Philemon"],
  ["HEB", "Hebrews"],
  ["JAS", "James"],
  ["1PE", "1 Peter"],
  ["2PE", "2 Peter"],
  ["1JN", "1 John"],
  ["2JN", "2 John"],
  ["3JN", "3 John"],
  ["JUD", "Jude"],
  ["REV", "Revelation"],
];

const BOOK_NAMES = Object.fromEntries(NT_BOOKS);

const STRATUM_LABELS = {
  all_100: "All 100 Editions",
  classic_early_modern: "Classic Early Modern",
  victorian_scholarly: "Victorian Scholarly",
  modern_ultra_literal: "Modern Ultra-Literal",
  modern_formal_standard: "Modern Formal Standard",
  literary_idiomatic: "Literary Idiomatic",
  plain_simple_english: "Plain & Simple",
  expansive_and_messianic: "Expansive & Messianic",
  nineteenth_c_revised: "19th c. Revised",
  mid_20c_formal: "Mid-20c Formal",
  modern_literal: "Modern Literal",
  modern_mediating: "Modern Mediating",
  modern_idiomatic: "Modern Idiomatic",
  plain_easy: "Plain / Easy",
};

const ENGINE_LABELS = {
  claude_sonnet: "Claude Sonnet",
  claude_haiku: "Claude Haiku",
  gemma4_26b_a4b: "Gemma 4 26B",
  "qwen2.5_7b": "Qwen 2.5 7B",
  "llama3.1_8b": "Llama 3.1 8B",
  mistral_7b_v03: "Mistral 7B v0.3",
  ternary_bonsai_27b: "Bonsai 27B (1.58b)",
  bonsai25_27b: "Bonsai 27B (1.58b)",
  qwen3_4b_chantless: "Qwen 3 4B",
};

const REAL_LABELS = {
  "eng-eng_kjv": "KJV (Real)",
  "eng-engkjvcpb": "KJV CPB (Real)",
  "eng-engbsb": "BSB (Real)",
  "eng-engULB": "ULB (Real)",
  "eng-eng_web": "WEB (Real)",
  "eng-engBBE": "BBE (Real)",
  "eng-eng_asv": "ASV (Real)",
  "eng-engasvbt": "ASV-BT (Real)",
  "eng-eng_rv": "RV 1885 (Real)",
  "eng-engDBY": "Darby (Real)",
  "eng-engDRA": "Douay-Rheims (Real)",
  "eng-engylt": "Young's Literal (Real)",
  "eng-enggnv": "Geneva (Real)",
  "eng-englsv": "LSV (Real)",
  "eng-engtnt": "Tyndale (Real)",
  "eng-engfbv": "FBV (Real)",
  "eng-engoebus": "OEB US (Real)",
  "eng-engtcent": "TCENT (Real)",
  "eng-engnoy": "Noyes (Real)",
  "eng-engemtv": "EMTV (Real)",
  "eng-engf35": "F35 (Real)",
  "eng-eng_t4t": "T4T (Real)",
  "eng-engwyc2017": "Wycliffe 2017 (Real)",
  "eng-engwyc2018": "Wycliffe 2018 (Real)",
  "grc-grctr": "Greek TR (Source)",
  "grc-grctcgnt": "Greek TCGNT (Source)",
};

const state = {
  manifest: null,
  live: null,
  vrefs: null,
  vrefIndex: null, // book -> chapter -> [{ idx, verse, ref }]
  textCache: new Map(), // key -> string[] (7957 lines)
  activeBibleId: null,
  compareKey: "", // "" | "real:<id>" | "ai:<id>"
  book: "JHN",
  chapter: 1,
  searchQuery: "",
  sortCol: 0,
  sortDir: "ascending",
  lastLiveCompletedCount: null,
  // MBR Consensus Atlas state
  mbrIndex: null,
  mbrBookCache: new Map(), // "<type>/<book>" -> book json
  consensusMode: false, // true when viewing #consensus/<type>/<book>/<ch>
  consensusType: "modern_formal_standard",
  consensusBook: "JHN",
  consensusChapter: 1,
  consensusVisualMode: "gradient", // "gradient" | "unstable"
};

const collator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

// DOM references
const elLiveSection = document.getElementById("live-section");
const elLiveSummary = document.getElementById("live-summary");
const elLiveMeta = document.getElementById("live-meta");
const elLiveGrid = document.getElementById("live-grid");
const elClockDisplay = document.getElementById("factory-clock-display");
const elClockStatusPill = document.getElementById("clock-status-pill");
const elClockCaption = document.getElementById("clock-caption");
const elClockStats = document.getElementById("clock-stats");
const elUpdatedStamp = document.getElementById("updated-stamp");
const elKpiStrip = document.getElementById("kpi-strip");
const elViewCatalog = document.getElementById("view-catalog");
const elViewInspector = document.getElementById("view-inspector");
const elTable = document.getElementById("bibles-table");
const elTbody = document.getElementById("bibles-tbody");
const elSortStatus = document.getElementById("table-sort-status");
const elFilterSearch = document.getElementById("filter-search");
const elFilterStrategy = document.getElementById("filter-strategy");
const elFilterStratum = document.getElementById("filter-stratum");
const elFilterStatus = document.getElementById("filter-status");
const elSelectBible = document.getElementById("select-bible");
const elSelectCompare = document.getElementById("select-compare");
const elBtnDownload = document.getElementById("btn-download");
const elInspectorMeta = document.getElementById("inspector-meta");
const elDnaBody = document.getElementById("dna-body");
const elSelectBook = document.getElementById("select-book");
const elSelectChapter = document.getElementById("select-chapter");
const elReaderSearch = document.getElementById("reader-search");
const elReaderPane = document.getElementById("reader-pane");

function esc(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmtNum(n, digits = 0) {
  if (n == null || Number.isNaN(Number(n))) return "—";
  return Number(n).toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function fmtDuration(sec) {
  if (sec == null || !Number.isFinite(sec)) return "—";
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem ? `${m}m ${rem}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function fmtAgo(iso) {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return new Date(iso).toLocaleDateString();
}

function engineLabel(engine) {
  return ENGINE_LABELS[engine] ?? engine ?? "—";
}

function stratumLabel(stratum) {
  return STRATUM_LABELS[stratum] ?? stratum ?? "—";
}

function realLabel(id) {
  if (!id) return "—";
  return REAL_LABELS[id] ?? `${id.replace(/^eng-/, "")} (Real)`;
}

function getCompletedBibles() {
  if (!state.manifest?.bibles) return [];
  return state.manifest.bibles.filter((b) => b.status === "completed");
}

function getBibleById(id) {
  return state.manifest?.bibles?.find((b) => b.bible_id === id) ?? null;
}

// Fetch helpers
async function fetchJSON(url) {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

async function ensureVrefs() {
  if (state.vrefs) return;
  const vrefs = await fetchJSON("/api/vref.json");
  state.vrefs = vrefs;
  const idx = {};
  for (let i = 0; i < vrefs.length; i++) {
    const ref = vrefs[i];
    const [book, cv] = ref.split(" ");
    const [chStr, vStr] = (cv ?? "1:1").split(":");
    const ch = Number(chStr);
    if (!idx[book]) idx[book] = {};
    if (!idx[book][ch]) idx[book][ch] = [];
    idx[book][ch].push({ idx: i, verse: Number(vStr), ref });
  }
  state.vrefIndex = idx;
}

async function loadText(cacheKey, url) {
  if (state.textCache.has(cacheKey)) return state.textCache.get(cacheKey);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to load ${url} (${res.status})`);
  const txt = await res.text();
  const lines = txt.split("\n");
  state.textCache.set(cacheKey, lines);
  return lines;
}

// Hero Factory Clock (Temporal + Intl.DurationFormat, count-up on load -> live 1s tick)
const clockState = {
  startedAtIso: null,
  frozenElapsedSec: 0,
  isLive: false,
  hasAnimatedIn: false,
  rafId: null,
  tickTimer: null,
};

let digitalDurationFormatter = null;
try {
  if (typeof Intl !== "undefined" && typeof Intl.DurationFormat === "function") {
    digitalDurationFormatter = new Intl.DurationFormat("en-US", {
      style: "digital",
      hours: "2-digit",
      hoursDisplay: "always",
    });
  }
} catch {
  digitalDurationFormatter = null;
}

async function ensureTemporal() {
  if (typeof globalThis.Temporal !== "undefined") return;
  try {
    const mod = await import("https://esm.sh/temporal-polyfill");
    globalThis.Temporal = mod.Temporal;
  } catch {
    // Graceful fallback if offline or blocked
  }
}

function secondsToClockParts(totalSec) {
  const s = Math.max(0, Math.floor(totalSec));
  if (typeof globalThis.Temporal !== "undefined") {
    const dur = globalThis.Temporal.Duration.from({ seconds: s }).round({
      largestUnit: "hour",
    });
    const text = digitalDurationFormatter
      ? digitalDurationFormatter.format(dur)
      : `${String(dur.hours).padStart(2, "0")}:${String(dur.minutes).padStart(2, "0")}:${String(dur.seconds).padStart(2, "0")}`;
    return { text, iso: dur.toString() };
  }
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const seconds = s % 60;
  const text = digitalDurationFormatter
    ? digitalDurationFormatter.format({ hours, minutes, seconds })
    : `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return { text, iso: `PT${hours}H${minutes}M${seconds}S` };
}

function getCurrentTargetElapsedSec() {
  if (!clockState.startedAtIso) return clockState.frozenElapsedSec;
  if (!clockState.isLive) return clockState.frozenElapsedSec;
  if (typeof globalThis.Temporal !== "undefined") {
    const start = globalThis.Temporal.Instant.from(clockState.startedAtIso);
    const now = globalThis.Temporal.Now.instant();
    return Math.max(0, Math.floor(now.since(start).total("seconds")));
  }
  const startMs = Date.parse(clockState.startedAtIso);
  if (!Number.isFinite(startMs)) return clockState.frozenElapsedSec;
  return Math.max(0, Math.floor((Date.now() - startMs) / 1000));
}

function paintClock(seconds) {
  const { text, iso } = secondsToClockParts(seconds);
  elClockDisplay.textContent = text;
  elClockDisplay.dateTime = iso;
}

function stopClockTimers() {
  if (clockState.rafId != null) {
    cancelAnimationFrame(clockState.rafId);
    clockState.rafId = null;
  }
  if (clockState.tickTimer != null) {
    clearTimeout(clockState.tickTimer);
    clockState.tickTimer = null;
  }
}

function scheduleNextLiveTick() {
  if (!clockState.isLive) return;
  const nowSec = getCurrentTargetElapsedSec();
  paintClock(nowSec);
  // Align tick cleanly to the next whole-second boundary
  const startMs = clockState.startedAtIso ? Date.parse(clockState.startedAtIso) : Date.now();
  const msIntoSec = ((Date.now() - startMs) % 1000 + 1000) % 1000;
  const delay = Math.max(50, 1000 - msIntoSec + 15);
  clockState.tickTimer = setTimeout(scheduleNextLiveTick, delay);
}

function updateFactoryClock() {
  const timing = state.manifest?.timing;
  const summary = state.manifest?.summary;
  if (!timing || !summary || state.live === null) return;

  const isLive = Boolean(state.live?.active && (state.live?.active_jobs?.length ?? 0) > 0);
  const allDone = summary.completed_count >= summary.planned_count && summary.planned_count > 0;

  if (allDone) {
    elClockCaption.textContent =
      "Total wall-clock time to translate all 100 distinct English New Testaments — mostly using free local open-weight models on 2× RTX 4090s (with frontier orchestration & 15 frontier editions).";
  }

  clockState.startedAtIso = timing.started_at;
  clockState.frozenElapsedSec = Number(timing.wall_elapsed_sec ?? 0);
  const liveChanged = clockState.isLive !== isLive;
  clockState.isLive = isLive;

  // Status pill
  elClockStatusPill.hidden = false;
  if (isLive) {
    elClockStatusPill.className = "clock-pill clock-pill--live";
    elClockStatusPill.textContent = "Ticking live";
  } else if (allDone) {
    elClockStatusPill.className = "clock-pill clock-pill--done";
    elClockStatusPill.textContent = "All 100 complete";
  } else {
    elClockStatusPill.className = "clock-pill clock-pill--done";
    elClockStatusPill.textContent = "Paused";
  }

  // Right-side pace metrics
  const currentElapsedSec = getCurrentTargetElapsedSec();
  const avgWallMin =
    summary.completed_count > 0 ? currentElapsedSec / 60 / summary.completed_count : null;
  const computeHours = (Number(timing.total_compute_sec ?? 0) / 3600).toFixed(1);

  // Estimate remaining time if live
  let etaLabel = "Status";
  let etaVal = allDone ? "Complete" : "Idle";
  let etaSub = allDone ? "100 / 100 finished" : `${summary.planned_count - summary.completed_count} remaining`;
  if (isLive) {
    const jobs = state.live?.active_jobs ?? [];
    const totalVps = jobs.reduce((acc, j) => acc + (Number(j.verses_per_sec) || 0), 0);
    const inFlightRemVerses = jobs.reduce(
      (acc, j) => acc + Math.max(0, (j.total_verses || 7957) - (j.verses_done || 0)),
      0,
    );
    const queuedVerses = Number(state.live?.queue_remaining ?? 0) * 7957;
    const totalRemVerses = inFlightRemVerses + queuedVerses;
    etaLabel = "Est. Remaining";
    if (totalVps > 0.5 && totalRemVerses > 0) {
      etaVal = `~${fmtDuration(totalRemVerses / totalVps)}`;
      etaSub = `at ${totalVps.toFixed(1)} v/s across ${jobs.length} streams`;
    } else {
      etaVal = "Estimating…";
      etaSub = `${jobs.length} active stream${jobs.length === 1 ? "" : "s"}`;
    }
  }

  elClockStats.innerHTML = `
    <div class="clock-stat">
      <dt>Progress</dt>
      <dd>${summary.completed_count} / ${summary.planned_count}<span class="clock-stat-sub">${summary.local_count} local · ${summary.frontier_count} frontier</span></dd>
    </div>
    <div class="clock-stat">
      <dt>Wall Pace</dt>
      <dd>${avgWallMin != null ? `${avgWallMin.toFixed(1)} min` : "—"}<span class="clock-stat-sub">per New Testament</span></dd>
    </div>
    <div class="clock-stat">
      <dt>Model Compute</dt>
      <dd>${computeHours} hrs<span class="clock-stat-sub">cumulative generation</span></dd>
    </div>
    <div class="clock-stat">
      <dt>${esc(etaLabel)}</dt>
      <dd>${esc(etaVal)}<span class="clock-stat-sub">${esc(etaSub)}</span></dd>
    </div>
  `;

  if (!clockState.hasAnimatedIn) {
    clockState.hasAnimatedIn = true;
    stopClockTimers();
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduceMotion) {
      paintClock(getCurrentTargetElapsedSec());
      if (clockState.isLive) scheduleNextLiveTick();
      return;
    }

    const animDurationMs = 1500;
    const animStart = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - animStart) / animDurationMs);
      const eased = 1 - Math.pow(1 - t, 3); // cubic ease-out
      const target = getCurrentTargetElapsedSec();
      paintClock(Math.round(target * eased));
      if (t < 1) {
        clockState.rafId = requestAnimationFrame(step);
      } else {
        clockState.rafId = null;
        paintClock(getCurrentTargetElapsedSec());
        if (clockState.isLive) scheduleNextLiveTick();
      }
    };
    clockState.rafId = requestAnimationFrame(step);
  } else if (liveChanged) {
    stopClockTimers();
    paintClock(getCurrentTargetElapsedSec());
    if (clockState.isLive) scheduleNextLiveTick();
  } else if (!clockState.isLive && clockState.rafId == null) {
    paintClock(getCurrentTargetElapsedSec());
  }
}

// Live dashboard rendering (STRICTLY hidden when idle)
function renderLive(live) {
  state.live = live;
  const jobs = live?.active && Array.isArray(live.active_jobs) ? live.active_jobs : [];
  if (jobs.length === 0) {
    elLiveSection.hidden = true;
    elLiveGrid.innerHTML = "";
    return;
  }

  elLiveSection.hidden = false;
  const totalVps = jobs.reduce((acc, j) => acc + (Number(j.verses_per_sec) || 0), 0);
  const queued = Number(live.queue_remaining ?? 0);
  elLiveSummary.textContent = `${jobs.length} active stream${jobs.length === 1 ? "" : "s"} · ${totalVps.toFixed(1)} v/s${queued > 0 ? ` · ${queued} queued` : ""}`;

  const gpuBits = (live.gpus ?? []).map(
    (g) => `GPU${g.index}: ${g.util_pct}% (${g.mem_used_gb}/${g.mem_total_gb} GB)`,
  );
  if (live.updated_at) gpuBits.push(`updated ${fmtAgo(live.updated_at)}`);
  elLiveMeta.textContent = gpuBits.join(" · ");

  elLiveGrid.innerHTML = jobs
    .map((job) => {
      const pct = Math.min(100, Math.max(0, Number(job.pct ?? 0)));
      const latest = job.latest_verse;
      return `
        <article class="live-job">
          <div class="live-job-top">
            <span class="live-job-id">${esc(job.bible_id)}</span>
            <span class="live-job-speed">${job.verses_per_sec ? `${Number(job.verses_per_sec).toFixed(1)} v/s` : "warming…"}</span>
          </div>
          <div class="live-job-sub">
            ${esc(engineLabel(job.engine))} · ${esc(stratumLabel(job.stratum))} · ${esc(job.philosophy ?? "")}${job.pivot_lang ? ` · pivot: ${esc(job.pivot_lang)}` : ""}
          </div>
          <div class="progress-track" role="progressbar" aria-valuenow="${pct.toFixed(1)}" aria-valuemin="0" aria-valuemax="100" aria-label="${esc(job.bible_id)} translation progress">
            <div class="progress-fill" style="width:${pct.toFixed(1)}%"></div>
          </div>
          <div class="live-job-counts">
            <span>${fmtNum(job.verses_done)} / ${fmtNum(job.total_verses || 7957)} (${pct.toFixed(1)}%)</span>
            <span>${job.eta_sec != null ? `ETA ${fmtDuration(job.eta_sec)}` : ""}${job.queue_after ? ` · +${job.queue_after} next` : ""}</span>
          </div>
          ${
            latest?.text
              ? `<div class="live-verse-sample"><span class="live-verse-ref">${esc(latest.ref)}</span>${esc(latest.text)}</div>`
              : ""
          }
        </article>
      `;
    })
    .join("");
}

// KPI Summary strip
function renderKpis() {
  const s = state.manifest?.summary;
  if (!s) return;
  const kpis = [
    {
      label: "Completed",
      value: `${s.completed_count} / ${s.planned_count}`,
      sub: `${s.frontier_count} Frontier · ${s.local_count} Local`,
    },
    {
      label: "NT Verses Generated",
      value: fmtNum(s.total_verses_generated),
      sub: `${fmtNum(s.total_words_generated)} words total`,
    },
    {
      label: "Non-Cloning (vs. 34 Real)",
      value: s.max_nn_jaccard != null ? `max ${s.max_nn_jaccard.toFixed(3)}` : "—",
      sub:
        s.mean_nn_jaccard != null
          ? `mean ${s.mean_nn_jaccard.toFixed(3)} Jaccard · ${s.clone_count ?? 0} clones (>0.84)`
          : "Computed per completed Bible",
    },
    {
      label: "FastIso / TransIso",
      value:
        s.mean_fast_iso != null ? `${s.mean_fast_iso.toFixed(3)}` : "—",
      sub:
        s.real_fast_iso != null
          ? `Real baseline ${s.real_fast_iso.toFixed(3)} · TransIso ${s.mean_trans_iso?.toFixed(3) ?? "—"}`
          : "Relational geometry integrity",
    },
    {
      label: "Blind Turing Judge",
      value:
        s.judge_acc != null ? `${(s.judge_acc * 100).toFixed(1)}%` : "—",
      sub:
        s.judge_trials != null
          ? `${s.judge_correct}/${s.judge_trials} spotted (50% = coin flip)`
          : "Frontier LLM blind A/B",
    },
  ];
  elKpiStrip.innerHTML = kpis
    .map(
      (k) => `
      <div class="kpi-card">
        <div class="kpi-label">${esc(k.label)}</div>
        <div class="kpi-value">${esc(k.value)}</div>
        <div class="kpi-sub">${esc(k.sub)}</div>
      </div>`,
    )
    .join("");
}

function populateStratumFilter() {
  const existing = elFilterStratum.value;
  const strata = [...new Set((state.manifest?.bibles ?? []).map((b) => b.stratum).filter(Boolean))];
  elFilterStratum.innerHTML =
    '<option value="all">All strata</option>' +
    strata.map((s) => `<option value="${esc(s)}">${esc(stratumLabel(s))}</option>`).join("");
  if (strata.includes(existing)) elFilterStratum.value = existing;
}

function getActiveJobMap() {
  const map = new Map();
  for (const j of state.live?.active_jobs ?? []) {
    map.set(j.bible_id, j);
  }
  return map;
}

// Render table rows (preserving current sort order after filter)
function renderTable() {
  const all = state.manifest?.bibles ?? [];
  const q = elFilterSearch.value.trim().toLowerCase();
  const strat = elFilterStrategy.value;
  const stratum = elFilterStratum.value;
  const statusFilter = elFilterStatus.value;
  const activeMap = getActiveJobMap();

  const filtered = all.filter((b) => {
    if (statusFilter === "completed" && b.status !== "completed" && !activeMap.has(b.bible_id)) {
      return false;
    }
    if (strat !== "all" && b.strategy !== strat) return false;
    if (stratum !== "all" && b.stratum !== stratum) return false;
    if (q) {
      const hay = [
        b.bible_id,
        b.engine,
        engineLabel(b.engine),
        b.stratum,
        stratumLabel(b.stratum),
        b.philosophy,
        b.pivot_lang,
        b.greek_witness,
        b.nearest_real?.id,
        ...Object.values(b.lexicon ?? {}),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    elTbody.innerHTML = '<tr><td colspan="9" class="loading-cell">No Bibles match the current filters.</td></tr>';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const b of filtered) {
    const tr = document.createElement("tr");
    const liveJob = activeMap.get(b.bible_id);
    const isCompleted = b.status === "completed";
    const stats = b.stats ?? {};
    const nn = b.nearest_real;
    const nnJ = nn?.jaccard;
    const nnClass = nnJ != null ? (nnJ < 0.84 ? "badge-good" : "badge-warn") : "";

    let fidelityCell = "—";
    let fidelityVal = -999;
    if (stats.fiso_total_mean != null) {
      fidelityVal = stats.fiso_total_mean;
      fidelityCell = `FastIso ${stats.fiso_total_mean.toFixed(2)}<span class="subline">TransIso ${stats.trans_iso?.toFixed(2) ?? "—"} · Term ${stats.term_cons?.toFixed(2) ?? "—"}</span>`;
    } else if (b.repair_stats?.enabled) {
      fidelityVal = b.repair_stats.mean_after ?? -999;
      fidelityCell = `${b.repair_stats.n_improved}/${b.repair_stats.n_flagged} fixed<span class="subline">FastIso ${b.repair_stats.mean_before?.toFixed(1)} → ${b.repair_stats.mean_after?.toFixed(2)}</span>`;
    }

    const vps = b.verses_per_sec ?? liveJob?.verses_per_sec ?? null;
    const speedCell =
      vps != null
        ? `${Number(vps).toFixed(1)} v/s<span class="subline">${b.elapsed_sec ? fmtDuration(b.elapsed_sec) : liveJob ? "live" : ""}</span>`
        : "—";

    const versesCount = isCompleted
      ? b.filled_verses ?? 7957
      : liveJob
        ? liveJob.verses_done ?? 0
        : 0;

    const versesCell = isCompleted
      ? `${fmtNum(versesCount)}<span class="subline">${((versesCount / 7957) * 100).toFixed(1)}%</span>`
      : liveJob
        ? `<span class="badge badge-live">Live ${Number(liveJob.pct ?? 0).toFixed(0)}%</span><span class="subline">${fmtNum(versesCount)} / 7,957</span>`
        : `<span class="badge badge-queued">Queued</span>`;

    const stratBadge =
      b.strategy === "frontier_agent"
        ? '<span class="badge badge-frontier">Frontier</span>'
        : '<span class="badge badge-local">Local</span>';

    const styleSub = [
      b.philosophy,
      b.greek_witness?.toUpperCase(),
      b.pivot_lang ? `pivot:${b.pivot_lang}` : null,
      b.orthography?.toUpperCase(),
    ]
      .filter(Boolean)
      .join(" · ");

    const wordsVal = stats.v_words_mean ?? -1;
    const wordsCell =
      stats.v_words_mean != null
        ? `${stats.v_words_mean.toFixed(1)}<span class="subline">${fmtNum(stats.total_words)} w · ${stats.archaic_rate?.toFixed(1) ?? "0"} arch/k</span>`
        : "—";

    const nnCell =
      nn && nnJ != null
        ? `<span class="badge ${nnClass}">${nnJ.toFixed(3)}</span><span class="subline">${esc(nn.id.replace(/^eng-/, ""))}</span>`
        : "—";

    const judgeBadge =
      b.judge && b.judge.n > 0
        ? `<span class="subline">Judge: ${b.judge.fooled}/${b.judge.n} fooled</span>`
        : "";

    const effectiveEngine = isCompleted ? b.engine : liveJob?.engine ?? b.engine;

    tr.innerHTML = `
      <th scope="row" data-value="${esc(b.bible_id)}">
        ${
          isCompleted
            ? `<a class="bible-id-link" href="#read/${encodeURIComponent(b.bible_id)}/${state.book}/${state.chapter}">${esc(b.bible_id)}</a>`
            : `<span class="bible-id-link">${esc(b.bible_id)}</span>`
        }
        ${judgeBadge}
      </th>
      <td data-value="${esc(engineLabel(effectiveEngine))}">
        ${stratBadge}
        <span class="subline">${esc(engineLabel(effectiveEngine))}</span>
      </td>
      <td data-value="${esc(stratumLabel(b.stratum) + " " + (b.philosophy ?? ""))}">
        ${esc(stratumLabel(b.stratum))}
        <span class="subline">${esc(styleSub)}</span>
      </td>
      <td data-value="${versesCount}">${versesCell}</td>
      <td data-value="${wordsVal}">${wordsCell}</td>
      <td data-value="${nnJ ?? 9}">${nnCell}</td>
      <td data-value="${fidelityVal}">${fidelityCell}</td>
      <td data-value="${vps ?? -1}">${speedCell}</td>
      <td>
        ${
          isCompleted
            ? `<a class="btn btn-subtle" href="#read/${encodeURIComponent(b.bible_id)}/${state.book}/${state.chapter}">Read →</a>`
            : `<span class="subline">—</span>`
        }
      </td>
    `;
    frag.appendChild(tr);
  }

  elTbody.replaceChildren(frag);
  applyCurrentSort(false);
}

// Sortable table (per modern-web-guidance: move existing TRs via moveBefore/appendChild)
function moveRows(orderedRows) {
  for (const row of orderedRows) {
    if (typeof elTbody.moveBefore === "function") {
      elTbody.moveBefore(row, null);
    } else {
      elTbody.appendChild(row);
    }
  }
}

function applyCurrentSort(animate = true) {
  const rows = [...elTbody.rows];
  if (rows.length <= 1 || rows[0].cells.length < 2) return;
  const th = elTable.tHead.rows[0].cells[state.sortCol];
  if (!th) return;
  const type = th.dataset.type ?? "text";
  const factor = state.sortDir === "ascending" ? 1 : -1;

  const keyed = rows.map((row) => {
    const cell = row.cells[state.sortCol];
    const raw = cell?.dataset.value ?? cell?.textContent.trim() ?? "";
    return { row, val: type === "number" ? Number(raw) : raw };
  });

  keyed.sort((a, b) =>
    factor * (type === "number" ? a.val - b.val : collator.compare(a.val, b.val)),
  );
  const ordered = keyed.map((k) => k.row);

  moveRows(ordered);
}

function sortByHeaderButton(button) {
  const th = button.closest("th");
  if (!th) return;
  const isSame = th.cellIndex === state.sortCol;
  const direction =
    isSame && th.getAttribute("aria-sort") === "ascending"
      ? "descending"
      : "ascending";

  for (const header of elTable.tHead.rows[0].cells) {
    header.removeAttribute("aria-sort");
  }
  th.setAttribute("aria-sort", direction);
  state.sortCol = th.cellIndex;
  state.sortDir = direction;
  applyCurrentSort(true);
  elSortStatus.textContent = `Sorted by ${button.textContent.trim()}, ${direction}, ${elTbody.rows.length} rows`;
}

// Wire invoker commands + feature-detected click fallback (avoids double-sort)
elTable.addEventListener("command", (event) => {
  if (event.command === "--sort" && event.source) {
    sortByHeaderButton(event.source);
  }
});

if (!("commandForElement" in HTMLButtonElement.prototype)) {
  for (const btn of elTable.tHead.querySelectorAll('button[command="--sort"]')) {
    btn.addEventListener("click", () => sortByHeaderButton(btn));
  }
}

// Inspector View
function populateInspectorPickers(bible) {
  const completed = getCompletedBibles();
  elSelectBible.innerHTML = completed
    .map(
      (b) =>
        `<option value="${esc(b.bible_id)}">${esc(b.bible_id)} · ${esc(stratumLabel(b.stratum))} (${esc(engineLabel(b.engine))})</option>`,
    )
    .join("");
  elSelectBible.value = bible.bible_id;

  const realIds = state.manifest?.available_real_bibles ?? [];
  const nearestId = bible.nearest_real?.id;
  const opts = ['<option value="">Single column (no comparison)</option>'];

  if (nearestId && realIds.includes(nearestId)) {
    opts.push(
      `<optgroup label="Nearest Real Neighbor"><option value="real:${esc(nearestId)}">★ ${esc(realLabel(nearestId))} (Jaccard ${bible.nearest_real.jaccard?.toFixed(3) ?? ""})</option></optgroup>`,
    );
  }

  const featuredReals = [
    "eng-eng_kjv",
    "eng-engbsb",
    "eng-engULB",
    "eng-eng_web",
    "eng-engBBE",
    "eng-eng_asv",
    "eng-engylt",
    "eng-engDRA",
    "grc-grctr",
    "grc-grctcgnt",
  ].filter((id) => realIds.includes(id));

  const otherReals = realIds.filter(
    (id) => !featuredReals.includes(id) && id !== nearestId,
  );

  if (featuredReals.length) {
    opts.push(
      `<optgroup label="Reference Real Bibles &amp; Greek">${featuredReals
        .map((id) => `<option value="real:${esc(id)}">${esc(realLabel(id))}</option>`)
        .join("")}</optgroup>`,
    );
  }
  if (otherReals.length) {
    opts.push(
      `<optgroup label="All Real Human Editions">${otherReals
        .map((id) => `<option value="real:${esc(id)}">${esc(realLabel(id))}</option>`)
        .join("")}</optgroup>`,
    );
  }

  const otherAi = completed.filter((b) => b.bible_id !== bible.bible_id);
  if (otherAi.length) {
    opts.push(
      `<optgroup label="Compare with another AI Bible">${otherAi
        .map(
          (b) =>
            `<option value="ai:${esc(b.bible_id)}">${esc(b.bible_id)} · ${esc(stratumLabel(b.stratum))}</option>`,
        )
        .join("")}</optgroup>`,
    );
  }

  elSelectCompare.innerHTML = opts.join("");
  if (
    state.compareKey &&
    [...elSelectCompare.options].some((o) => o.value === state.compareKey)
  ) {
    elSelectCompare.value = state.compareKey;
  } else {
    state.compareKey = "";
    elSelectCompare.value = "";
  }

  elBtnDownload.href = `/api/bibles/${encodeURIComponent(bible.bible_id)}.txt?download=1`;
  elBtnDownload.download = `${bible.bible_id}.txt`;
}

function renderInspectorMeta(bible) {
  const s = bible.stats ?? {};
  const rm = state.manifest?.real_manifold ?? {};
  const nn = bible.nearest_real;

  const rangeNote = (key, digits = 1) => {
    const r = rm[key];
    if (!r) return "";
    return `Real p10–p90: ${r.p10.toFixed(digits)}–${r.p90.toFixed(digits)}`;
  };

  const statBoxes = [
    {
      label: "Coverage",
      val: `${fmtNum(bible.filled_verses)} / 7,957`,
      note: `${(((bible.filled_verses ?? 0) / 7957) * 100).toFixed(2)}% NT`,
    },
    {
      label: "Words / Verse",
      val: s.v_words_mean != null ? s.v_words_mean.toFixed(1) : "—",
      note: rangeNote("v_words_mean", 1) || `${fmtNum(s.total_words)} total words`,
    },
    {
      label: "Archaic / 1k w",
      val: s.archaic_rate != null ? s.archaic_rate.toFixed(1) : "—",
      note: rangeNote("archaic_rate", 1),
    },
    {
      label: "Nearest Real Bible",
      val: nn?.jaccard != null ? nn.jaccard.toFixed(3) : "—",
      note: nn?.id ? realLabel(nn.id) : "—",
    },
    {
      label: "FastIso / TransIso",
      val:
        s.fiso_total_mean != null
          ? `${s.fiso_total_mean.toFixed(3)}`
          : bible.repair_stats?.enabled
            ? `${bible.repair_stats.mean_before?.toFixed(1)} → ${bible.repair_stats.mean_after?.toFixed(2)}`
            : "—",
      note:
        s.trans_iso != null
          ? `TransIso ${s.trans_iso.toFixed(3)} · TermCons ${s.term_cons?.toFixed(3) ?? "—"}`
          : bible.repair_stats?.enabled
            ? `${bible.repair_stats.n_improved}/${bible.repair_stats.n_flagged} verses repaired`
            : "Not audited yet",
    },
    {
      label: "Generation",
      val: bible.verses_per_sec ? `${bible.verses_per_sec.toFixed(1)} v/s` : "—",
      note: bible.elapsed_sec ? fmtDuration(bible.elapsed_sec) : "—",
    },
  ];

  elInspectorMeta.innerHTML = `
    <div class="inspector-head">
      <h2 class="inspector-title">${esc(bible.bible_id)}</h2>
      <div class="inspector-badges">
        <span class="badge ${bible.strategy === "frontier_agent" ? "badge-frontier" : "badge-local"}">${bible.strategy === "frontier_agent" ? "Frontier" : "Local"} · ${esc(engineLabel(bible.engine))}</span>
        <span class="badge badge-local">${esc(stratumLabel(bible.stratum))}</span>
        <span class="badge badge-local">${esc(bible.philosophy ?? "")}</span>
        <span class="badge badge-local">Greek: ${esc((bible.greek_witness ?? "").toUpperCase())}</span>
        ${bible.pivot_lang ? `<span class="badge badge-local">Pivot: ${esc(bible.pivot_lang)}</span>` : ""}
        <span class="badge badge-local">${esc((bible.orthography ?? "us").toUpperCase())} · quotes: ${esc(bible.quote_style ?? "none")}</span>
      </div>
    </div>
    ${bible.register_desc ? `<p class="inspector-desc">${esc(bible.register_desc)}</p>` : ""}
    <div class="stat-grid">
      ${statBoxes
        .map(
          (b) => `
          <div class="stat-box">
            <div class="stat-box-label">${esc(b.label)}</div>
            <div class="stat-box-val">${esc(b.val)}</div>
            <div class="stat-box-note">${esc(b.note)}</div>
          </div>`,
        )
        .join("")}
    </div>
  `;

  // Full DNA card & stylometry details
  const lexEntries = Object.entries(bible.lexicon ?? {});
  const judgeTrials = bible.judge?.trials ?? [];
  const styloRows = [
    ["Total words", fmtNum(s.total_words), ""],
    ["Avg words / verse", s.v_words_mean?.toFixed(2), rangeNote("v_words_mean", 1)],
    ["Starts with 'And'", s.start_and != null ? `${(s.start_and * 100).toFixed(1)}%` : "—", rm.start_and ? `Real p10–p90: ${(rm.start_and.p10 * 100).toFixed(0)}–${(rm.start_and.p90 * 100).toFixed(0)}%` : ""],
    ["Quoted verses", s.p_dquote_vrate != null ? `${(s.p_dquote_vrate * 100).toFixed(1)}%` : "—", ""],
    ["Semicolons / 1k w", s.p_semi?.toFixed(1), rangeNote("p_semi", 1)],
    ["Colons / 1k w", s.p_colon?.toFixed(1), rangeNote("p_colon", 1)],
    ["Em-dashes / 1k w", s.p_emdash?.toFixed(2), rangeNote("p_emdash", 2)],
    ["UK / US markers (per 1k)", `${s.brit_rate?.toFixed(2) ?? "0"} / ${s.us_rate?.toFixed(2) ?? "0"}`, ""],
  ];

  elDnaBody.innerHTML = `
    <div class="dna-cols">
      <div class="dna-block">
        <h3>Voice &amp; Translation Rules</h3>
        ${bible.pronoun_rule ? `<p><strong>Pronouns &amp; verbs:</strong> ${esc(bible.pronoun_rule)}</p>` : ""}
        ${bible.punct_rule ? `<p><strong>Punctuation:</strong> ${esc(bible.punct_rule)}</p>` : ""}
        ${bible.committee?.note ? `<p><strong>Committee:</strong> ${esc(bible.committee.note)}</p>` : ""}
        ${
          bible.syntax_habits?.length
            ? `<ul>${bible.syntax_habits.map((h) => `<li>${esc(h)}</li>`).join("")}</ul>`
            : ""
        }
      </div>
      <div class="dna-block">
        <h3>Stylometry Breakdown</h3>
        <ul>
          ${styloRows
            .filter(([, v]) => v != null && v !== "—")
            .map(
              ([k, v, note]) =>
                `<li><strong>${esc(k)}:</strong> ${esc(v)}${note ? ` <span class="subline" style="display:inline">(${esc(note)})</span>` : ""}</li>`,
            )
            .join("")}
        </ul>
      </div>
    </div>
    ${
      lexEntries.length
        ? `<div class="dna-block">
            <h3>Key Theological Lexicon (${lexEntries.length} terms)</h3>
            <div class="lexicon-grid">
              ${lexEntries.map(([k, v]) => `<span class="lex-pill"><em>${esc(k)}</em> → ${esc(v)}</span>`).join("")}
            </div>
          </div>`
        : ""
    }
    ${
      judgeTrials.length
        ? `<div class="dna-block">
            <h3>Blind Frontier LLM Judge Trials (${bible.judge.fooled}/${bible.judge.n} fooled judge)</h3>
            <div class="judge-list">
              ${judgeTrials
                .map(
                  (t) => `
                  <div class="judge-item">
                    <span class="badge ${t.correct ? "badge-warn" : "badge-good"}">${t.correct ? "Spotted AI" : "Fooled Judge"}</span>
                    <strong>${esc(t.ref_span)}</strong> vs. ${esc(realLabel(t.real_bible))} (conf ${(Number(t.confidence ?? 0) * 100).toFixed(0)}%)
                    <div style="margin-top:0.25rem;color:var(--muted)">${esc(t.reason)}</div>
                  </div>`,
                )
                .join("")}
            </div>
          </div>`
        : ""
    }
  `;
}

function populateBookAndChapterPickers() {
  elSelectBook.innerHTML = NT_BOOKS.map(
    ([code, name]) => `<option value="${code}">${name}</option>`,
  ).join("");
  elSelectBook.value = state.book;
  updateChapterOptions();
}

function updateChapterOptions() {
  const chapters = Object.keys(state.vrefIndex?.[state.book] ?? {})
    .map(Number)
    .sort((a, b) => a - b);
  elSelectChapter.innerHTML = chapters
    .map((c) => `<option value="${c}">${c}</option>`)
    .join("");
  if (!chapters.includes(state.chapter)) state.chapter = chapters[0] ?? 1;
  elSelectChapter.value = String(state.chapter);
}

function highlightMatch(text, query) {
  const safe = esc(text);
  if (!query) return safe;
  const escapedQ = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return safe.replace(new RegExp(`(${escapedQ})`, "gi"), "<mark>$1</mark>");
}

async function renderReader() {
  const bibleId = state.activeBibleId;
  if (!bibleId) return;
  elReaderPane.innerHTML = '<div class="loading-cell">Loading text…</div>';

  try {
    await ensureVrefs();
    populateBookAndChapterPickers();

    const primaryLines = await loadText(
      `ai:${bibleId}`,
      `/api/bibles/${encodeURIComponent(bibleId)}.txt`,
    );

    let compareLines = null;
    let compareTitle = "";
    if (state.compareKey) {
      const [kind, cid] = state.compareKey.split(":");
      if (kind === "real") {
        compareTitle = realLabel(cid);
        compareLines = await loadText(
          state.compareKey,
          `/api/real/${encodeURIComponent(cid)}.txt`,
        );
      } else if (kind === "ai") {
        compareTitle = cid;
        compareLines = await loadText(
          state.compareKey,
          `/api/bibles/${encodeURIComponent(cid)}.txt`,
        );
      }
    }

    const q = state.searchQuery.trim();
    if (q.length >= 2) {
      const ql = q.toLowerCase();
      const hits = [];
      for (let i = 0; i < state.vrefs.length; i++) {
        const line = primaryLines[i] ?? "";
        if (line.toLowerCase().includes(ql)) {
          hits.push({ idx: i, ref: state.vrefs[i], text: line });
          if (hits.length >= 120) break;
        }
      }
      elReaderPane.innerHTML = `
        <div class="chapter-heading">
          <h2>Search: "${esc(q)}"</h2>
          <span class="chapter-sub">${hits.length}${hits.length >= 120 ? "+" : ""} matching verses</span>
        </div>
        ${
          hits.length === 0
            ? '<div class="loading-cell">No matching verses found in this Bible.</div>'
            : `<div class="search-results-list">${hits
                .map((h) => {
                  const [bk, cv] = h.ref.split(" ");
                  const ch = cv.split(":")[0];
                  const cmp = compareLines ? compareLines[h.idx] ?? "" : null;
                  return `
                    <div class="search-hit" data-book="${esc(bk)}" data-ch="${esc(ch)}">
                      <span class="vref-full">${esc(h.ref)}</span>
                      <div class="search-hit-text">${highlightMatch(h.text, q)}</div>
                      ${cmp != null ? `<div class="subline" style="margin-top:0.25rem"><strong>${esc(compareTitle)}:</strong> ${esc(cmp)}</div>` : ""}
                    </div>`;
                })
                .join("")}</div>`
        }
      `;
      for (const hit of elReaderPane.querySelectorAll(".search-hit")) {
        hit.addEventListener("click", () => {
          state.book = hit.dataset.book;
          state.chapter = Number(hit.dataset.ch);
          state.searchQuery = "";
          elReaderSearch.value = "";
          syncHash();
          renderReader();
        });
      }
      return;
    }

    const verses = state.vrefIndex?.[state.book]?.[state.chapter] ?? [];
    const bookName = BOOK_NAMES[state.book] ?? state.book;

    if (!compareLines) {
      elReaderPane.innerHTML = `
        <div class="chapter-heading">
          <h2>${esc(bookName)} ${state.chapter}</h2>
          <span class="chapter-sub">${esc(bibleId)} · ${verses.length} verses</span>
        </div>
        <div class="verses-single">
          ${verses
            .map((v) => {
              const txt = (primaryLines[v.idx] ?? "").trim();
              return `
                <div class="verse-row-single">
                  <span class="vnum">${v.verse}</span>
                  <span>${txt ? esc(txt) : '<span class="verse-empty">[empty verse]</span>'}</span>
                </div>`;
            })
            .join("")}
        </div>
      `;
    } else {
      elReaderPane.innerHTML = `
        <div class="chapter-heading">
          <h2>${esc(bookName)} ${state.chapter}</h2>
          <span class="chapter-sub">${esc(bibleId)} vs. ${esc(compareTitle)} · ${verses.length} verses</span>
        </div>
        <div class="verses-compare">
          <div class="compare-header">
            <span>V</span>
            <span>${esc(bibleId)}</span>
            <span>${esc(compareTitle)}</span>
          </div>
          ${verses
            .map((v) => {
              const left = (primaryLines[v.idx] ?? "").trim();
              const right = (compareLines[v.idx] ?? "").trim();
              return `
                <div class="verse-row-compare">
                  <span class="vnum">${v.verse}</span>
                  <div>
                    <span class="compare-col-label">${esc(bibleId)}</span>
                    ${left ? esc(left) : '<span class="verse-empty">[empty]</span>'}
                  </div>
                  <div>
                    <span class="compare-col-label">${esc(compareTitle)}</span>
                    ${right ? esc(right) : '<span class="verse-empty">[empty]</span>'}
                  </div>
                </div>`;
            })
            .join("")}
        </div>
      `;
    }
  } catch (err) {
    elReaderPane.innerHTML = `<div class="loading-cell">Could not load Bible text: ${esc(err.message)}</div>`;
  }
}

function stepChapter(delta) {
  if (!state.vrefIndex) return;
  const chapters = Object.keys(state.vrefIndex[state.book] ?? {})
    .map(Number)
    .sort((a, b) => a - b);
  const pos = chapters.indexOf(state.chapter);
  if (pos + delta >= 0 && pos + delta < chapters.length) {
    state.chapter = chapters[pos + delta];
  } else {
    const bookIdx = NT_BOOKS.findIndex(([c]) => c === state.book);
    const nextBookIdx = bookIdx + delta;
    if (nextBookIdx >= 0 && nextBookIdx < NT_BOOKS.length) {
      state.book = NT_BOOKS[nextBookIdx][0];
      const nextChs = Object.keys(state.vrefIndex[state.book] ?? {})
        .map(Number)
        .sort((a, b) => a - b);
      state.chapter = delta > 0 ? nextChs[0] : nextChs[nextChs.length - 1];
    }
  }
  syncHash();
  renderReader();
}

// Routing via URL hash (#catalog, #read/<bible_id>/<book>/<ch>, #consensus/<type>/<book>/<ch>)
function syncHash() {
  if (state.consensusMode) {
    const target = `#consensus/${encodeURIComponent(state.consensusType)}/${state.consensusBook}/${state.consensusChapter}`;
    if (location.hash !== target) history.replaceState(null, "", target);
  } else if (state.activeBibleId) {
    const target = `#read/${encodeURIComponent(state.activeBibleId)}/${state.book}/${state.chapter}`;
    if (location.hash !== target) history.replaceState(null, "", target);
  } else if (location.hash && location.hash !== "#catalog" && location.hash !== "#consensus-atlas-section") {
    history.replaceState(null, "", "#catalog");
  }
}

async function openBible(bibleId, book, chapter) {
  const bible = getBibleById(bibleId);
  if (!bible || bible.status !== "completed") {
    showCatalog();
    return;
  }
  closeRadialBurst(true);
  state.consensusMode = false;
  state.activeBibleId = bibleId;
  if (book && BOOK_NAMES[book]) state.book = book;
  if (chapter && Number.isFinite(Number(chapter))) state.chapter = Number(chapter);

  // Default compare to nearest real Bible if none chosen yet
  if (!state.compareKey && bible.nearest_real?.id) {
    const realIds = state.manifest?.available_real_bibles ?? [];
    if (realIds.includes(bible.nearest_real.id)) {
      state.compareKey = `real:${bible.nearest_real.id}`;
    }
  }

  elViewCatalog.hidden = true;
  elViewConsensus.hidden = true;
  elViewInspector.hidden = false;
  populateInspectorPickers(bible);
  renderInspectorMeta(bible);
  syncHash();
  await renderReader();
}

function showCatalog() {
  closeRadialBurst(true);
  state.activeBibleId = null;
  state.consensusMode = false;
  elViewInspector.hidden = true;
  elViewConsensus.hidden = true;
  elViewCatalog.hidden = false;
  syncHash();
}

function handleHashChange() {
  const hash = location.hash || "#catalog";
  const cm = hash.match(/^#consensus\/([a-z0-9_]+)(?:\/([A-Z0-9]+)(?:\/(\d+))?)?$/i);
  if (cm && state.mbrIndex) {
    openConsensus(
      cm[1],
      cm[2]?.toUpperCase() || state.consensusBook,
      cm[3] ? Number(cm[3]) : 1,
    );
    return;
  }
  const m = hash.match(/^#read\/([^/]+)(?:\/([A-Z0-9]+)(?:\/(\d+))?)?$/i);
  if (m && state.manifest) {
    openBible(decodeURIComponent(m[1]), m[2]?.toUpperCase(), m[3] ? Number(m[3]) : undefined);
    return;
  }
  if (hash === "#consensus-atlas-section") {
    showCatalog();
    document.getElementById("consensus-atlas-section")?.scrollIntoView({ behavior: "smooth" });
    return;
  }
  showCatalog();
}

// ==========================================================================
// MBR CONSENSUS ATLAS (27 BOOKS), TYPOGRAPHIC HEATMAP & MULTIDIRECTIONAL BURST
// ==========================================================================

const elAtlasTypeTabs = document.getElementById("atlas-type-tabs");
const elAtlasTypeMeta = document.getElementById("atlas-type-meta");
const elAtlasSubtitle = document.getElementById("atlas-subtitle");
const elAtlasBooksGrid = document.getElementById("atlas-books-grid");
const elViewConsensus = document.getElementById("view-consensus");
const elConsensusTypeSelect = document.getElementById("consensus-type-select");
const elConsensusBookSelect = document.getElementById("consensus-book-select");
const elConsensusChSelect = document.getElementById("consensus-ch-select");
const elConsensusDownload = document.getElementById("btn-consensus-download");
const elConsensusMeta = document.getElementById("consensus-meta");
const elConsensusReaderPane = document.getElementById("consensus-reader-pane");
const elRadialBurst = document.getElementById("radial-burst");
const elBurstWeb = document.getElementById("burst-web");
const elBurstNodes = document.getElementById("burst-nodes");
const elVerseDialog = document.getElementById("verse-compare-dialog");
const elVerseDialogEyebrow = document.getElementById("verse-dialog-eyebrow");
const elVerseDialogTitle = document.getElementById("verse-dialog-title");
const elVerseDialogBody = document.getElementById("verse-dialog-body");

// Conditional Popover API polyfill (only when native support is missing, per modern-web-guidance)
if (!Object.hasOwn(HTMLElement.prototype, "popover")) {
  import("https://unpkg.com/@oddbird/popover-polyfill@latest/dist/popover.min.js").catch(() => {});
}

// Safari <dialog closedby="any"> fallback (pointerdown + pointerup outside bounding rect)
if (!("closedBy" in HTMLDialogElement.prototype) && elVerseDialog) {
  const isOutsideDialog = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  elVerseDialog.addEventListener("pointerdown", (e) => {
    pressedOutside = isOutsideDialog(e, elVerseDialog);
  });
  elVerseDialog.addEventListener("pointerup", (e) => {
    if (pressedOutside && isOutsideDialog(e, elVerseDialog)) {
      closeTopLayerDialog(elVerseDialog);
    }
  });
}

// Reliable discrete display transition detection + Firefox/Safari top-layer exit fallback
let supportsDisplayTransitionCached;
function canTransitionDisplay() {
  if (supportsDisplayTransitionCached !== undefined) return supportsDisplayTransitionCached;
  if (!window.CSS?.supports?.("transition-behavior", "allow-discrete") || !document.body) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = "none";
  supportsDisplayTransitionCached = getComputedStyle(probe).display === "block";
  probe.remove();
  return supportsDisplayTransitionCached;
}

function supportsTopLayerExit() {
  return Boolean(window.CSS?.supports?.("overlay", "auto") && canTransitionDisplay());
}

async function closeTopLayerDialog(dialog) {
  if (!dialog?.open) return;
  if (!supportsTopLayerExit()) {
    dialog.setAttribute("data-closing", "");
    const anims = dialog.getAnimations({ subtree: true });
    if (anims.length > 0) {
      await Promise.race([
        Promise.allSettled(anims.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 400)),
      ]);
    }
    if (!dialog.hasAttribute("data-closing")) return;
    dialog.removeAttribute("data-closing");
  }
  dialog.close();
}

elVerseDialog?.addEventListener("cancel", (e) => {
  if (!supportsTopLayerExit()) {
    e.preventDefault();
    closeTopLayerDialog(elVerseDialog);
  }
});

elVerseDialog?.addEventListener("close", () => {
  // Always reset returnValue so stale values never leak on Esc / close
  elVerseDialog.returnValue = "";
});

function getMbrTypeObj(typeId) {
  return state.mbrIndex?.types?.find((t) => t.type_id === typeId) ?? state.mbrIndex?.types?.[0] ?? null;
}

function stabilityClass(s) {
  if (s >= 0.85) return "cw-s3";
  if (s >= 0.68) return "cw-s2";
  if (s >= 0.52) return "cw-s1";
  return "cw-s0";
}

function stabilityBgCss(s) {
  if (s >= 0.85) return "var(--cool-3)";
  if (s >= 0.68) return "var(--cool-2)";
  if (s >= 0.52) return "var(--cool-1)";
  return "transparent";
}

/**
 * Render a sculptural, data-driven SVG miniature manuscript of a single NT book.
 * Each chapter becomes a subtle horizontal typographic line whose cool tint reflects
 * its true MBR stability (cool slate-teal = stable, transparent/dashed hairline = unstable).
 */
function renderBookManuscriptSvg(bookSummary) {
  const chStabs = bookSummary.chapter_stabilities ?? [];
  const n = Math.max(1, chStabs.length);
  const W = 112;
  const H = 44;

  // For 1-3 chapter epistles, render 4-6 proportional manuscript lines repeating the chapter value subtly
  const bars =
    n <= 3
      ? Array.from({ length: Math.max(4, n * 2) }, (_, idx) => chStabs[Math.min(n - 1, Math.floor(idx / 2))])
      : chStabs;

  const count = bars.length;
  const gap = count > 18 ? 0.65 : count > 10 ? 1.0 : 1.8;
  const barH = Math.max(1.1, (H - gap * (count - 1)) / count);
  const seed = bookSummary.code.split("").reduce((acc, c) => acc * 31 + c.charCodeAt(0), 7);

  const rects = bars
    .map((stab, idx) => {
      const y = idx * (barH + gap);
      // Organic paragraph line-length cadence (last line shorter, slight natural rhythm)
      const jitter = ((seed + idx * 17) % 19) / 100;
      const isLast = idx === count - 1;
      const widthFrac = isLast ? 0.56 + jitter * 0.4 : 0.78 + jitter;
      const w = Math.min(W, Math.max(36, W * widthFrac));

      // Map stability (0.48..0.90) -> cool fill opacity (0 = transparent/dashed outline, 1 = rich cool tint)
      const norm = Math.max(0, Math.min(1, (stab - 0.52) / 0.34));
      if (norm < 0.18) {
        // Hot / unstable chapter: transparent fill with subtle dotted hairline frame
        return `<rect x="0" y="${y.toFixed(2)}" width="${w.toFixed(1)}" height="${barH.toFixed(2)}" rx="1" fill="none" stroke="var(--unstable-rule)" stroke-width="0.75" stroke-dasharray="2 1.8" />`;
      }
      const alpha = (0.14 + norm * 0.62).toFixed(2);
      return `<rect x="0" y="${y.toFixed(2)}" width="${w.toFixed(1)}" height="${barH.toFixed(2)}" rx="1" fill="var(--cool-ink)" fill-opacity="${alpha}" />`;
    })
    .join("");

  return `<svg class="book-card-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">${rects}</svg>`;
}

function renderConsensusAtlas() {
  if (!state.mbrIndex || !elAtlasTypeTabs || !elAtlasBooksGrid) return;
  const types = state.mbrIndex.types ?? [];
  const activeType = getMbrTypeObj(state.consensusType);
  if (!activeType) return;
  state.consensusType = activeType.type_id;

  elAtlasTypeTabs.innerHTML = types
    .map(
      (t) => `
      <button
        type="button"
        role="tab"
        class="type-tab"
        aria-selected="${t.type_id === activeType.type_id ? "true" : "false"}"
        data-type-id="${esc(t.type_id)}"
      >
        <span>${esc(t.label)}</span>
        <span class="type-tab-count">${t.member_count}</span>
      </button>`,
    )
    .join("");

  elAtlasSubtitle.textContent = `${activeType.description} Cool wash marks stable wording; open paper marks divergent phrases. Click any book to read & hover wordings.`;
  elAtlasTypeMeta.textContent = `${activeType.member_count} editions · ${(activeType.mean_mbr_stability * 100).toFixed(1)}% verse MBR · ${(activeType.mean_token_agreement * 100).toFixed(1)}% word agreement`;

  for (const btn of elAtlasTypeTabs.querySelectorAll(".type-tab")) {
    btn.addEventListener("click", () => {
      state.consensusType = btn.dataset.typeId;
      renderConsensusAtlas();
    });
  }

  const booksOrder = state.mbrIndex.books_order ?? [];
  elAtlasBooksGrid.innerHTML = booksOrder
    .map((b) => {
      const sum = activeType.books?.[b.code];
      if (!sum) return "";
      const pct = (sum.mean_stability * 100).toFixed(0);
      const displayName = b.name.replace(/^([1-3])\s+/, "$1\u00A0");
      return `
        <button
          type="button"
          class="book-card"
          data-book="${esc(b.code)}"
          aria-label="Open ${esc(b.name)} MBR consensus heatmap (${pct}% stability, ${sum.chapters} chapters)"
        >
          <div class="book-card-top">
            <span class="book-card-code">${esc(b.code)}</span>
            <span class="book-card-pct">${pct}%</span>
          </div>
          ${renderBookManuscriptSvg(sum)}
          <div class="book-card-name">${esc(displayName)}</div>
          <div class="book-card-meta">
            <span>${sum.chapters}ch · ${fmtNum(sum.verses)}v</span>
            <span class="book-card-open" aria-hidden="true">Open →</span>
          </div>
        </button>`;
    })
    .join("");

  for (const card of elAtlasBooksGrid.querySelectorAll(".book-card")) {
    card.addEventListener("click", () => {
      const bk = card.dataset.book;
      location.hash = `#consensus/${encodeURIComponent(state.consensusType)}/${bk}/1`;
    });
  }
}

async function loadMbrIndex() {
  try {
    const idx = await fetchJSON("/api/mbr/index.json");
    state.mbrIndex = idx;
    renderConsensusAtlas();
  } catch (err) {
    if (elAtlasBooksGrid) {
      elAtlasBooksGrid.innerHTML = `<div class="loading-cell">MBR Consensus Atlas unavailable (${esc(err.message)}).</div>`;
    }
  }
}

async function loadMbrBook(typeId, bookCode) {
  const key = `${typeId}/${bookCode}`;
  if (state.mbrBookCache.has(key)) return state.mbrBookCache.get(key);
  const data = await fetchJSON(`/api/mbr/${encodeURIComponent(typeId)}/${encodeURIComponent(bookCode)}.json`);
  state.mbrBookCache.set(key, data);
  return data;
}

// Track active rendered chapter verses for hover burst + click breakdown
let activeConsensusBookData = null;
let activeConsensusVerses = [];

function populateConsensusPickers(bookData) {
  const types = state.mbrIndex?.types ?? [];
  elConsensusTypeSelect.innerHTML = types
    .map(
      (t) =>
        `<option value="${esc(t.type_id)}" ${t.type_id === state.consensusType ? "selected" : ""}>${esc(t.label)} (${t.member_count})</option>`,
    )
    .join("");

  elConsensusBookSelect.innerHTML = NT_BOOKS.map(
    ([code, name]) =>
      `<option value="${esc(code)}" ${code === state.consensusBook ? "selected" : ""}>${esc(name)}</option>`,
  ).join("");

  const chNums = Object.keys(bookData.chapters ?? {})
    .map(Number)
    .sort((a, b) => a - b);
  if (!chNums.includes(state.consensusChapter)) {
    state.consensusChapter = chNums[0] ?? 1;
  }
  elConsensusChSelect.innerHTML = chNums
    .map(
      (c) => `<option value="${c}" ${c === state.consensusChapter ? "selected" : ""}>${c}</option>`,
    )
    .join("");

  elConsensusDownload.href = `/api/mbr/${encodeURIComponent(state.consensusType)}.txt?download=1`;
  elConsensusDownload.download = `mbr-${state.consensusType}.txt`;
}

function renderConsensusBanner(bookData) {
  const typeObj = getMbrTypeObj(state.consensusType);
  const chStabs = bookData.chapter_stabilities ?? [];
  const chIdx = Math.max(0, state.consensusChapter - 1);
  const chStab = chStabs[chIdx] ?? bookData.mean_stability;

  elConsensusMeta.innerHTML = `
    <div class="consensus-banner-head">
      <h2 class="consensus-banner-title">${esc(bookData.book_name)} ${state.consensusChapter} · ${esc(typeObj?.label ?? state.consensusType)}</h2>
      <div class="consensus-banner-stats">
        <span><strong>${bookData.member_count}</strong> editions</span>
        <span>Chapter stability <strong>${(chStab * 100).toFixed(1)}%</strong></span>
        <span>Book mean <strong>${(bookData.mean_stability * 100).toFixed(1)}%</strong></span>
      </div>
    </div>
    <p class="consensus-banner-desc">${esc(typeObj?.description ?? "")}</p>
    <div class="ch-strip" role="navigation" aria-label="Chapters in ${esc(bookData.book_name)}">
      <span class="ch-strip-label">Chapters:</span>
      ${chStabs
        .map((s, i) => {
          const ch = i + 1;
          const isCur = ch === state.consensusChapter;
          return `<button type="button" class="ch-pill${isCur ? " is-current" : ""}" data-ch="${ch}" style="background:${stabilityBgCss(s)}" title="Chapter ${ch}: ${(s * 100).toFixed(1)}% consensus stability">${ch}</button>`;
        })
        .join("")}
    </div>
  `;

  for (const pill of elConsensusMeta.querySelectorAll(".ch-pill")) {
    pill.addEventListener("click", () => {
      state.consensusChapter = Number(pill.dataset.ch);
      syncHash();
      renderConsensusChapter();
    });
  }
}

function renderConsensusChapter() {
  if (!activeConsensusBookData) return;
  closeRadialBurst(true);
  populateConsensusPickers(activeConsensusBookData);
  renderConsensusBanner(activeConsensusBookData);

  const verses = activeConsensusBookData.chapters?.[String(state.consensusChapter)] ?? [];
  activeConsensusVerses = verses;
  elConsensusReaderPane.dataset.mode = state.consensusVisualMode;

  elConsensusReaderPane.innerHTML = `
    <div class="chapter-heading">
      <h2>${esc(activeConsensusBookData.book_name)} ${state.consensusChapter}</h2>
      <p class="consensus-hint">Hover any wording to explode competing translations · Click to pin · Click a verse % for full editions</p>
    </div>
    <div class="consensus-verses">
      ${verses
        .map((vObj, vi) => {
          const spansHtml = (vObj.sp ?? [])
            .map((sp, si) => {
              const [text, stab, alts] = sp;
              const cls = stabilityClass(stab);
              const hasAlts = Array.isArray(alts) && alts.length > 0;
              const interactive = hasAlts || stab < 0.96;
              return `<span class="cw ${cls}"${interactive ? ` tabindex="0" data-has-alts="1" data-vi="${vi}" data-si="${si}"` : ""}>${esc(text)}</span>`;
            })
            .join(" ");
          const vPct = Math.round((vObj.s ?? 0) * 100);
          return `
            <div class="cv-row">
              <span class="vnum">${vObj.v}</span>
              <span class="cv-text">${spansHtml}</span>
              <button type="button" class="cv-stab-btn" data-vi="${vi}" title="Compare full MBR candidate verses for ${esc(activeConsensusBookData.book_name)} ${state.consensusChapter}:${vObj.v}">${vPct}%</button>
            </div>`;
        })
        .join("")}
    </div>
  `;

  // Bind hover (with calm intent debounce), focus, and click-to-pin on wording spans
  for (const spEl of elConsensusReaderPane.querySelectorAll('.cw[data-has-alts="1"]')) {
    spEl.addEventListener("pointerenter", () => {
      if (burstState.dismissedEl === spEl) return;
      if (burstState.pinned && burstState.triggerEl !== spEl) return;
      clearTimeout(burstState.closeTimer);
      if (burstState.open && burstState.triggerEl === spEl) return;
      scheduleOpenRadialBurst(spEl, burstState.open ? 120 : 190);
    });
    spEl.addEventListener("pointerleave", () => {
      if (burstState.dismissedEl === spEl) burstState.dismissedEl = null;
      if (burstState.pendingEl === spEl) {
        clearTimeout(burstState.openTimer);
        burstState.pendingEl = null;
      }
      if (burstState.pinned) return;
      scheduleCloseRadialBurst();
    });
    spEl.addEventListener("focus", () => {
      if (burstState.dismissedEl === spEl) return;
      if (burstState.pinned && burstState.triggerEl !== spEl) return;
      clearTimeout(burstState.closeTimer);
      if (burstState.open && burstState.triggerEl === spEl) return;
      scheduleOpenRadialBurst(spEl, 120);
    });
    spEl.addEventListener("blur", () => {
      if (burstState.dismissedEl === spEl) burstState.dismissedEl = null;
      if (burstState.pendingEl === spEl) {
        clearTimeout(burstState.openTimer);
        burstState.pendingEl = null;
      }
      if (burstState.pinned) return;
      scheduleCloseRadialBurst();
    });
    spEl.addEventListener("click", (e) => {
      e.stopPropagation();
      clearTimeout(burstState.openTimer);
      burstState.pendingEl = null;
      burstState.dismissedEl = null;
      if (burstState.pinned && burstState.triggerEl === spEl) {
        closeRadialBurst(true);
      } else {
        openRadialBurst(spEl, true);
      }
    });
    spEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        clearTimeout(burstState.openTimer);
        burstState.pendingEl = null;
        burstState.dismissedEl = null;
        if (burstState.pinned && burstState.triggerEl === spEl) {
          closeRadialBurst(true);
        } else {
          openRadialBurst(spEl, true);
        }
      }
    });
  }

  // Bind native modal dialog on verse % buttons
  for (const btn of elConsensusReaderPane.querySelectorAll(".cv-stab-btn")) {
    btn.addEventListener("click", () => {
      closeRadialBurst(true);
      const vi = Number(btn.dataset.vi);
      const vObj = activeConsensusVerses[vi];
      if (vObj) openVerseBreakdownDialog(vObj);
    });
  }
}

async function openConsensus(typeId, bookCode, chapter) {
  closeRadialBurst(true);
  state.activeBibleId = null;
  state.consensusMode = true;
  if (typeId && getMbrTypeObj(typeId)) state.consensusType = typeId;
  if (bookCode && BOOK_NAMES[bookCode]) state.consensusBook = bookCode;
  state.consensusChapter = Number.isFinite(Number(chapter)) && Number(chapter) >= 1 ? Number(chapter) : 1;

  elViewCatalog.hidden = true;
  elViewInspector.hidden = true;
  elViewConsensus.hidden = false;
  syncHash();

  elConsensusReaderPane.innerHTML = '<div class="loading-cell">Loading MBR consensus heatmap…</div>';
  try {
    activeConsensusBookData = await loadMbrBook(state.consensusType, state.consensusBook);
    renderConsensusChapter();
  } catch (err) {
    elConsensusReaderPane.innerHTML = `<div class="loading-cell">Could not load MBR consensus data: ${esc(err.message)}</div>`;
  }
}

function stepConsensusChapter(delta) {
  if (!activeConsensusBookData) return;
  const chNums = Object.keys(activeConsensusBookData.chapters ?? {})
    .map(Number)
    .sort((a, b) => a - b);
  const pos = chNums.indexOf(state.consensusChapter);
  if (pos + delta >= 0 && pos + delta < chNums.length) {
    state.consensusChapter = chNums[pos + delta];
    syncHash();
    renderConsensusChapter();
  } else {
    const bkIdx = NT_BOOKS.findIndex(([c]) => c === state.consensusBook);
    const nextBkIdx = bkIdx + delta;
    if (nextBkIdx >= 0 && nextBkIdx < NT_BOOKS.length) {
      const nextBook = NT_BOOKS[nextBkIdx][0];
      const typeObj = getMbrTypeObj(state.consensusType);
      const nextChCount = typeObj?.books?.[nextBook]?.chapters ?? 1;
      const nextCh = delta > 0 ? 1 : nextChCount;
      openConsensus(state.consensusType, nextBook, nextCh);
    }
  }
}

// ==========================================================================
// MULTIDIRECTIONAL RADIAL TOOLTIP CONSTELLATION ENGINE
// ==========================================================================

const burstState = {
  open: false,
  pinned: false,
  triggerEl: null,
  pendingEl: null,
  dismissedEl: null,
  openTimer: null,
  closeTimer: null,
};

function scheduleOpenRadialBurst(spEl, delayMs) {
  clearTimeout(burstState.openTimer);
  burstState.pendingEl = spEl;
  burstState.openTimer = setTimeout(() => {
    burstState.pendingEl = null;
    if (burstState.pinned && burstState.triggerEl !== spEl) return;
    openRadialBurst(spEl, false);
  }, delayMs);
}

function scheduleCloseRadialBurst() {
  clearTimeout(burstState.closeTimer);
  burstState.closeTimer = setTimeout(() => {
    if (!burstState.pinned) closeRadialBurst(false);
  }, 280);
}

function closeRadialBurst(force = false, markDismissed = false) {
  if (burstState.pinned && !force) return;
  clearTimeout(burstState.openTimer);
  clearTimeout(burstState.closeTimer);
  burstState.pendingEl = null;
  const prevEl = burstState.triggerEl;
  if (prevEl) {
    prevEl.classList.remove("is-burst-active", "is-burst-pinned");
    prevEl.removeAttribute("aria-describedby");
    burstState.triggerEl = null;
  }
  if (markDismissed && prevEl) {
    burstState.dismissedEl = prevEl;
  }
  burstState.open = false;
  burstState.pinned = false;
  if (elRadialBurst) {
    elRadialBurst.setAttribute("aria-hidden", "true");
    try {
      if (elRadialBurst.matches(":popover-open")) elRadialBurst.hidePopover();
    } catch {
      // Fallback for non-native popover polyfill
    }
    elRadialBurst.classList.remove(":popover-open");
  }
  if (elBurstWeb) elBurstWeb.innerHTML = "";
  if (elBurstNodes) elBurstNodes.innerHTML = "";
}

// Balanced multidirectional radial angles (in degrees; -90 = straight up, +90 = straight down)
function getRadialAngles(count) {
  const presets = {
    1: [-90],
    2: [-126, -54],
    3: [-136, -90, -44],
    4: [-138, -42, 138, 42],
    5: [-138, -90, -42, 132, 48],
    6: [-142, -90, -38, 142, 90, 38],
    7: [-145, -95, -45, 145, 90, 38, 180],
    8: [-142, -90, -38, 0, 38, 90, 142, 180],
  };
  return presets[Math.min(8, Math.max(1, count))];
}

function openRadialBurst(spEl, pin) {
  const wantPin = Boolean(pin);
  // Idempotent guard: never tear down & re-animate the burst already open for this exact span
  if (burstState.open && burstState.triggerEl === spEl && burstState.pinned === wantPin) {
    clearTimeout(burstState.closeTimer);
    return;
  }
  const vi = Number(spEl.dataset.vi);
  const si = Number(spEl.dataset.si);
  const vObj = activeConsensusVerses[vi];
  const sp = vObj?.sp?.[si];
  if (!vObj || !sp || !activeConsensusBookData) return;

  if (burstState.triggerEl && burstState.triggerEl !== spEl) {
    burstState.triggerEl.classList.remove("is-burst-active", "is-burst-pinned");
    burstState.triggerEl.removeAttribute("aria-describedby");
  }

  const [consensusText, stab, rawAlts] = sp;
  const alts = Array.isArray(rawAlts) ? rawAlts.slice(0, 8) : [];
  const m = activeConsensusBookData.member_count || 1;
  const agreeCount = Math.round(stab * m);
  const agreePct = Math.round(stab * 100);

  const rect = spEl.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const compact = vw < 720;

  // Center consensus badge positioned cleanly above (or below if near top) the hovered wording
  const centerTop = rect.top > 60 ? rect.top - 12 : rect.bottom + 32;
  const centerLeft = Math.max(120, Math.min(vw - 120, cx));
  const pillHalfW = Math.min(185, Math.max(115, (consensusText.length + 26) * 3.9));
  const pillCy = centerTop - 13;
  const pillHalfH = 18;

  // Compute radial chip target coordinates with viewport clamping & collision separation
  const angles = alts.length > 0 ? getRadialAngles(alts.length) : [];
  const rx = compact ? Math.min(148, vw * 0.36) : Math.min(265, Math.max(205, vw * 0.21));
  const ry = compact ? 108 : 138;
  const chipW = compact ? 162 : 206;
  const chipH = 82;
  const padX = chipW / 2 + 14;
  const padY = chipH / 2 + 14;

  const placed = alts.map((alt, i) => {
    const deg = angles[i];
    const rad = (deg * Math.PI) / 180;
    // Flip vertically if trigger is near top/bottom edge and there are few items
    let dx = Math.cos(rad) * rx;
    let dy = Math.sin(rad) * ry;
    if (cy < 165 && dy < 0 && alts.length <= 3) dy = Math.abs(dy);
    if (vh - cy < 165 && dy > 0 && alts.length <= 3) dy = -Math.abs(dy);

    let x = Math.max(padX, Math.min(vw - padX, cx + dx));
    let y = Math.max(padY, Math.min(vh - padY, cy + dy));
    return { alt, x, y, i };
  });

  // 5 repulsion iterations so no satellite overlaps the hovered text, the center pill, or another satellite
  const textHalfW = rect.width / 2 + 10;
  const textHalfH = rect.height / 2 + 10;
  for (let iter = 0; iter < 5; iter++) {
    for (let a = 0; a < placed.length; a++) {
      const p = placed[a];
      // Repel from hovered phrase rect
      const hitTextX = textHalfW + chipW / 2 - Math.abs(p.x - cx);
      const hitTextY = textHalfH + chipH / 2 - Math.abs(p.y - cy);
      if (hitTextX > 0 && hitTextY > 0) {
        const signY = p.y <= cy ? -1 : 1;
        p.y = Math.max(padY, Math.min(vh - padY, cy + signY * (textHalfH + chipH / 2 + 12)));
      }
      // Repel from dark center consensus pill rect
      const hitPillX = pillHalfW + chipW / 2 + 10 - Math.abs(p.x - centerLeft);
      const hitPillY = pillHalfH + chipH / 2 + 10 - Math.abs(p.y - pillCy);
      if (hitPillX > 0 && hitPillY > 0) {
        if (hitPillY <= hitPillX) {
          const signY = p.y <= pillCy ? -1 : 1;
          p.y = Math.max(padY, Math.min(vh - padY, pillCy + signY * (pillHalfH + chipH / 2 + 14)));
        } else {
          const signX = p.x <= centerLeft ? -1 : 1;
          p.x = Math.max(padX, Math.min(vw - padX, centerLeft + signX * (pillHalfW + chipW / 2 + 14)));
        }
      }
      // Repel from sibling satellite cards
      for (let b = a + 1; b < placed.length; b++) {
        const q = placed[b];
        const ox = chipW + 12 - Math.abs(p.x - q.x);
        const oy = chipH + 10 - Math.abs(p.y - q.y);
        if (ox > 0 && oy > 0) {
          if (ox < oy) {
            const dir = p.x <= q.x ? -1 : 1;
            p.x = Math.max(padX, Math.min(vw - padX, p.x + (dir * ox) / 2));
            q.x = Math.max(padX, Math.min(vw - padX, q.x - (dir * ox) / 2));
          } else {
            const dir = p.y <= q.y ? -1 : 1;
            p.y = Math.max(padY, Math.min(vh - padY, p.y + (dir * oy) / 2));
            q.y = Math.max(padY, Math.min(vh - padY, q.y - (dir * oy) / 2));
          }
        }
      }
    }
  }

  // Render SVG curved hairline web connecting hovered wording -> each radial satellite
  const webPaths = placed
    .map((p, idx) => {
      const mx = (cx + p.x) / 2;
      const my = cy + (p.y - cy) * 0.28;
      return `<path class="burst-thread${idx === 0 ? " burst-thread--top" : ""}" d="M ${cx.toFixed(1)} ${cy.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${p.x.toFixed(1)} ${p.y.toFixed(1)}" />`;
    })
    .join("");
  elBurstWeb.innerHTML = webPaths;

  // Render center consensus pill + multidirectional satellite option cards
  const chipsHtml = placed
    .map((p) => {
      const [altText, cnt, sampleIds] = p.alt;
      const pct = Math.round((cnt / m) * 100);
      const isOmit = altText.startsWith("∅");
      // Subtle local settle drift (~16% of vector, clamped to +-22px) so chips NEVER fly across the cursor
      const fromDx = Math.max(-22, Math.min(22, Math.round((cx - p.x) * 0.16)));
      const fromDy = Math.max(-18, Math.min(18, Math.round((cy - p.y) * 0.16)));
      const idsHtml = (sampleIds ?? [])
        .map(
          (id) =>
            `<a class="burst-ed-link" href="#read/${encodeURIComponent(id)}/${state.consensusBook}/${state.consensusChapter}" title="Read ${esc(id)}">${esc(id.replace(/^ai_/, ""))}</a>`,
        )
        .join("");
      return `
        <div
          class="burst-chip${p.i === 0 ? " burst-chip--lead" : ""}"
          style="--bx:${p.x.toFixed(1)}px;--by:${p.y.toFixed(1)}px;--from-dx:${fromDx}px;--from-dy:${fromDy}px;--bi:${p.i}"
        >
          <div class="burst-chip-word${isOmit ? " burst-chip-word--omit" : ""}">${esc(altText)}</div>
          <div class="burst-chip-bar"><div class="burst-chip-bar-fill" style="width:${Math.max(6, pct)}%"></div></div>
          <div class="burst-chip-meta">
            <span>${cnt}/${m} editions</span>
            <span>${pct}%</span>
          </div>
          ${idsHtml ? `<div class="burst-chip-ids">${idsHtml}</div>` : ""}
        </div>`;
    })
    .join("");

  const noAltsNote =
    alts.length === 0
      ? ` · unanimous or minor punctuation variant`
      : ` · ${alts.length} alt${alts.length === 1 ? "" : "s"}`;

  elBurstNodes.innerHTML = `
    <div class="burst-center-pill" style="left:${centerLeft.toFixed(1)}px;top:${centerTop.toFixed(1)}px">
      <span>“${esc(consensusText)}” · ${agreeCount}/${m} (${agreePct}%)${noAltsNote}</span>
      ${pin ? '<span class="burst-pin-tag">Pinned · Esc</span>' : ""}
    </div>
    ${chipsHtml}
  `;

  // Keep burst alive while hovering over satellite chips so user can click edition links
  for (const node of elBurstNodes.querySelectorAll(".burst-chip")) {
    node.addEventListener("pointerenter", () => {
      clearTimeout(burstState.closeTimer);
      clearTimeout(burstState.openTimer);
      burstState.pendingEl = null;
    });
    node.addEventListener("pointerleave", () => {
      if (!burstState.pinned) scheduleCloseRadialBurst();
    });
  }

  burstState.triggerEl = spEl;
  burstState.open = true;
  burstState.pinned = Boolean(pin);
  spEl.classList.add("is-burst-active");
  if (pin) spEl.classList.add("is-burst-pinned");
  spEl.setAttribute("aria-describedby", "radial-burst");
  elRadialBurst.setAttribute("aria-hidden", "false");

  try {
    if (!elRadialBurst.matches(":popover-open")) elRadialBurst.showPopover();
  } catch {
    elRadialBurst.classList.add(":popover-open");
  }
}

function openVerseBreakdownDialog(vObj) {
  if (!elVerseDialog || !activeConsensusBookData) return;
  const typeObj = getMbrTypeObj(state.consensusType);
  const refLabel = `${activeConsensusBookData.book_name} ${state.consensusChapter}:${vObj.v}`;
  elVerseDialogEyebrow.textContent = `${typeObj?.label ?? state.consensusType} · ${activeConsensusBookData.member_count} Editions · MBR ${(vObj.s * 100).toFixed(1)}%`;
  elVerseDialogTitle.textContent = refLabel;

  const list = vObj.av ?? [];
  elVerseDialogBody.innerHTML = list
    .map(([bid, eng, score, txt], idx) => {
      const isWinner = idx === 0;
      return `
        <article class="vdl-item${isWinner ? " vdl-item--winner" : ""}">
          <div class="vdl-item-head">
            <span>
              ${isWinner ? '<span class="badge badge-good">MBR Consensus Winner</span> ' : ""}
              <a class="bible-id-link" href="#read/${encodeURIComponent(bid)}/${state.consensusBook}/${state.consensusChapter}">${esc(bid)}</a>
              · ${esc(engineLabel(eng))}
            </span>
            <span>MBR ${(score * 100).toFixed(1)}%</span>
          </div>
          <div class="vdl-item-text">${esc(txt)}</div>
        </article>`;
    })
    .join("");

  // Close dialog cleanly if user clicks an edition link inside it
  for (const a of elVerseDialogBody.querySelectorAll("a")) {
    a.addEventListener("click", () => closeTopLayerDialog(elVerseDialog));
  }

  elVerseDialog.showModal();
}

// Consensus Reader Event Bindings
document.getElementById("btn-consensus-back")?.addEventListener("click", () => {
  location.hash = "#catalog";
});

elConsensusTypeSelect?.addEventListener("change", () => {
  openConsensus(elConsensusTypeSelect.value, state.consensusBook, state.consensusChapter);
});

elConsensusBookSelect?.addEventListener("change", () => {
  openConsensus(state.consensusType, elConsensusBookSelect.value, 1);
});

elConsensusChSelect?.addEventListener("change", () => {
  state.consensusChapter = Number(elConsensusChSelect.value);
  syncHash();
  renderConsensusChapter();
});

document.getElementById("btn-consensus-prev")?.addEventListener("click", () => stepConsensusChapter(-1));
document.getElementById("btn-consensus-next")?.addEventListener("click", () => stepConsensusChapter(1));

for (const pill of document.querySelectorAll(".consensus-mode-group .mode-pill")) {
  pill.addEventListener("click", () => {
    state.consensusVisualMode = pill.dataset.mode;
    for (const p of document.querySelectorAll(".consensus-mode-group .mode-pill")) {
      p.classList.toggle("is-active", p === pill);
    }
    if (elConsensusReaderPane) elConsensusReaderPane.dataset.mode = state.consensusVisualMode;
  });
}

window.addEventListener(
  "keydown",
  (e) => {
    if (e.key === "Escape" && burstState.open) {
      e.preventDefault();
      closeRadialBurst(true, true);
    }
  },
  true,
);

document.addEventListener("click", (e) => {
  if (burstState.pinned && !e.target.closest(".burst-chip, .burst-center-pill, .cw")) {
    closeRadialBurst(true);
  }
});

window.addEventListener("scroll", () => {
  if (burstState.open) closeRadialBurst(true);
}, { passive: true });

window.addEventListener("resize", () => {
  if (burstState.open) closeRadialBurst(true);
}, { passive: true });

// Data loading & auto-refresh
async function loadManifest() {
  const manifest = await fetchJSON("/api/manifest.json");
  state.manifest = manifest;
  if (manifest.generated_at) {
    elUpdatedStamp.textContent = `Updated ${fmtAgo(manifest.generated_at)}`;
    elUpdatedStamp.title = manifest.generated_at;
  }
  renderKpis();
  populateStratumFilter();
  renderTable();
  updateFactoryClock();

  if (state.activeBibleId) {
    const b = getBibleById(state.activeBibleId);
    if (b) {
      populateInspectorPickers(b);
      renderInspectorMeta(b);
    }
  }
}

async function pollLive() {
  try {
    const live = await fetchJSON("/api/live.json");
    renderLive(live);
    updateFactoryClock();

    // If a new Bible just completed while we're watching, auto-refresh manifest!
    const liveCompleted = live?.completed_count;
    const manifestCompleted = state.manifest?.summary?.completed_count;
    if (
      liveCompleted != null &&
      manifestCompleted != null &&
      liveCompleted !== manifestCompleted &&
      liveCompleted !== state.lastLiveCompletedCount
    ) {
      state.lastLiveCompletedCount = liveCompleted;
      await loadManifest();
    } else if (state.manifest && !elViewCatalog.hidden) {
      // Refresh live progress badges in table if showing all 100
      if (elFilterStatus.value === "all" || (live?.active_jobs?.length ?? 0) > 0) {
        renderTable();
      }
    }
  } catch {
    // Keep last state silently on transient network hiccup
  }
}

// Event bindings
document.getElementById("btn-refresh").addEventListener("click", async () => {
  await Promise.all([loadManifest(), pollLive(), loadMbrIndex()]);
});
document.getElementById("btn-jump-atlas")?.addEventListener("click", (e) => {
  e.preventDefault();
  if (state.consensusMode || state.activeBibleId) {
    showCatalog();
  }
  document.getElementById("consensus-atlas-section")?.scrollIntoView({ behavior: "smooth" });
});
document.getElementById("btn-back").addEventListener("click", () => {
  location.hash = "#catalog";
});
document.getElementById("brand-home").addEventListener("click", (e) => {
  e.preventDefault();
  location.hash = "#catalog";
});

for (const el of [elFilterSearch, elFilterStrategy, elFilterStratum, elFilterStatus]) {
  el.addEventListener("input", renderTable);
  el.addEventListener("change", renderTable);
}

elSelectBible.addEventListener("change", () => {
  state.compareKey = ""; // pick the new Bible's nearest real by default
  openBible(elSelectBible.value, state.book, state.chapter);
});

elSelectCompare.addEventListener("change", () => {
  state.compareKey = elSelectCompare.value;
  renderReader();
});

elSelectBook.addEventListener("change", () => {
  state.book = elSelectBook.value;
  state.chapter = 1;
  state.searchQuery = "";
  elReaderSearch.value = "";
  syncHash();
  renderReader();
});

elSelectChapter.addEventListener("change", () => {
  state.chapter = Number(elSelectChapter.value);
  state.searchQuery = "";
  elReaderSearch.value = "";
  syncHash();
  renderReader();
});

document.getElementById("btn-prev-ch").addEventListener("click", () => stepChapter(-1));
document.getElementById("btn-next-ch").addEventListener("click", () => stepChapter(1));

let searchTimer = null;
elReaderSearch.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.searchQuery = elReaderSearch.value;
    renderReader();
  }, 150);
});

for (const chip of document.querySelectorAll("#sample-chips .chip")) {
  chip.addEventListener("click", () => {
    state.book = chip.dataset.book;
    state.chapter = Number(chip.dataset.ch);
    state.searchQuery = "";
    elReaderSearch.value = "";
    syncHash();
    renderReader();
  });
}

window.addEventListener("hashchange", handleHashChange);

// Hero Secret Sauce Cinema Video Controls + prefers-reduced-motion respect
function initHeroVideo() {
  const video = document.getElementById("hero-video");
  const btnPlay = document.getElementById("hv-btn-play");
  const btnMute = document.getElementById("hv-btn-mute");
  const btnRestart = document.getElementById("hv-btn-restart");
  const btnFull = document.getElementById("hv-btn-full");
  const progFill = document.getElementById("hero-video-progress-fill");
  const progTrack = progFill?.parentElement;
  if (!video) return;

  const syncButtons = () => {
    if (btnPlay) {
      const playing = !video.paused && !video.ended;
      btnPlay.textContent = playing ? "Pause" : "Play";
      btnPlay.setAttribute("aria-label", playing ? "Pause video" : "Play video");
    }
    if (btnMute) {
      const unmuted = !video.muted;
      btnMute.textContent = unmuted ? "Sound on" : "Unmute";
      btnMute.classList.toggle("is-unmuted", unmuted);
      btnMute.setAttribute("aria-label", unmuted ? "Mute documentary score" : "Unmute documentary score");
    }
  };

  // Respect prefers-reduced-motion before autoplaying motion media (per modern-web-guidance)
  const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  const syncReducedMotion = (prefersReduced) => {
    if (prefersReduced) {
      video.removeAttribute("autoplay");
      video.pause();
    }
    syncButtons();
  };
  syncReducedMotion(reducedMotionQuery.matches);
  reducedMotionQuery.addEventListener("change", (ev) => syncReducedMotion(ev.matches));

  const togglePlay = () => {
    if (video.paused || video.ended) {
      video.play().catch(() => {});
    } else {
      video.pause();
    }
  };

  btnPlay?.addEventListener("click", togglePlay);
  video.addEventListener("click", togglePlay);

  btnMute?.addEventListener("click", () => {
    video.muted = !video.muted;
    if (!video.muted && video.paused) {
      video.play().catch(() => {});
    }
    syncButtons();
  });

  btnRestart?.addEventListener("click", () => {
    video.currentTime = 0;
    video.play().catch(() => {});
    syncButtons();
  });

  btnFull?.addEventListener("click", () => {
    if (video.requestFullscreen) {
      video.requestFullscreen().catch(() => {});
    } else if (video.webkitEnterFullscreen) {
      video.webkitEnterFullscreen();
    }
  });

  progTrack?.addEventListener("click", (e) => {
    if (!video.duration) return;
    const r = progTrack.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    video.currentTime = frac * video.duration;
  });

  video.addEventListener("play", syncButtons);
  video.addEventListener("pause", syncButtons);
  video.addEventListener("volumechange", syncButtons);
  video.addEventListener("timeupdate", () => {
    if (progFill && video.duration > 0) {
      progFill.style.width = `${Math.min(100, (video.currentTime / video.duration) * 100).toFixed(2)}%`;
    }
  });
  syncButtons();
}

// Boot
async function init() {
  initHeroVideo();
  try {
    await ensureTemporal();
    await Promise.all([loadManifest(), pollLive(), loadMbrIndex()]);
    handleHashChange();
  } catch (err) {
    elTbody.innerHTML = `<tr><td colspan="9" class="loading-cell">Failed to load dashboard data (${esc(err.message)}). Waiting for initial sync…</td></tr>`;
  }

  // Poll live status every 12s while visible; refresh manifest every 60s
  setInterval(() => {
    if (document.visibilityState === "visible") pollLive();
  }, 12_000);
  setInterval(() => {
    if (document.visibilityState === "visible") loadManifest().catch(() => {});
  }, 60_000);
}

init();
