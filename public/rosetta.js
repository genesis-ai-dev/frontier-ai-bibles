const state = {
  overview: null,
  resources: [],
  notes: [],
  grammars: [],
  traces: [],
  r2Objects: [],
  selectedIso: "mgh",
  selectedDossier: null,
  chartMode: "verses",
  cabinetFilter: "all",
  cabinetQuery: "",
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function esc(v) {
  return String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function fmtNum(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return "—";
  return Number(n).toLocaleString("en-US");
}

function fmtPop(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${Math.round(v / 1_000)}k`;
  return String(v);
}

function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function parseJsonSafe(raw, fallback = null) {
  if (!raw) return fallback;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function safeHttpUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function isPrivateReferenceResource(r) {
  return Boolean(
    (typeof r.r2_key === "string" && r.r2_key.startsWith("rosetta/reference/")) ||
      r.status === "reference_only",
  );
}

function statusBadgeClass(status) {
  if (["aquilla_live", "verified", "ok", "complete"].includes(status)) return "badge--green";
  if (
    [
      "drafted",
      "qa_repair",
      "dmm_validating",
      "active",
      "in_progress",
      "reference_synthesized",
    ].includes(status)
  ) {
    return "badge--blue";
  }
  if (["reference_only"].includes(status)) return "badge--amber";
  if (["quarantined", "warn", "fail"].includes(status)) return "badge--red";
  return "badge--muted";
}

/* ---------- Accessible Stacked Notebooks Tablist ---------- */
function setupNotebooks() {
  const tabs = $$('[role="tab"]');
  const panels = $$('[role="tabpanel"]');

  function activateTab(tab, focusTab = false) {
    for (const t of tabs) {
      const selected = t === tab;
      t.setAttribute("aria-selected", selected ? "true" : "false");
      t.tabIndex = selected ? 0 : -1;
    }
    const targetId = tab.id.replace(/^tab-/, "panel-");
    for (const p of panels) {
      if (p.id === targetId) {
        p.hidden = false;
        p.setAttribute("tabindex", "0");
      } else {
        p.hidden = "until-found";
        p.removeAttribute("tabindex");
      }
    }
    if (focusTab) tab.focus();
  }

  for (const tab of tabs) {
    tab.addEventListener("click", () => activateTab(tab, false));
    tab.addEventListener("keydown", (e) => {
      const idx = tabs.indexOf(tab);
      let next = null;
      if (e.key === "ArrowRight") next = tabs[(idx + 1) % tabs.length];
      else if (e.key === "ArrowLeft") next = tabs[(idx - 1 + tabs.length) % tabs.length];
      else if (e.key === "Home") next = tabs[0];
      else if (e.key === "End") next = tabs[tabs.length - 1];
      if (next) {
        e.preventDefault();
        activateTab(next, true);
      }
    });
  }

  // Sync hidden="until-found" find-in-page match back to active notebook tab
  for (const panel of panels) {
    panel.addEventListener("beforematch", () => {
      const tabId = panel.id.replace(/^panel-/, "tab-");
      const matchingTab = document.getElementById(tabId);
      if (matchingTab) activateTab(matchingTab, false);
    });
  }

  window.rosettaOpenTab = (tabId) => {
    const t = document.getElementById(tabId);
    if (t) {
      activateTab(t, false);
      t.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  };
}

/* ---------- Modal Dialog Inspector ---------- */
async function openTraceDialog(traceId) {
  const dlg = $("#rosetta-dialog");
  $("#dialog-eyebrow").textContent = "Immutable R2 + SQLite Trace Envelope";
  $("#dialog-title").textContent = traceId;
  $("#dialog-meta").innerHTML = `<span class="badge badge--muted">Loading from R2…</span>`;
  $("#dialog-body").textContent = "Fetching full JSON envelope…";
  dlg.showModal();

  try {
    const res = await fetch(`/api/rosetta/traces/${encodeURIComponent(traceId)}`);
    const data = await res.json();
    const t = data.trace || {};
    $("#dialog-meta").innerHTML = [
      `<span class="badge ${statusBadgeClass(t.status)}">${esc(t.status || "ok")}</span>`,
      `<span class="agency-chip">Human: <strong>${esc(t.triggered_by_human)}</strong></span>`,
      `<span class="agency-chip">Agent: <strong>${esc(t.agent_name || t.agent_id)}</strong></span>`,
      t.r2_key ? `<span class="agency-chip">R2: <code>${esc(t.r2_key)}</code></span>` : "",
      t.sha256 ? `<span class="agency-chip">SHA256: <code>${esc(t.sha256.slice(0, 14))}…</code></span>` : "",
    ].join("");
    $("#dialog-body").textContent = JSON.stringify(data.envelope || data.trace || data, null, 2);
  } catch (err) {
    $("#dialog-body").textContent = `Error loading trace: ${err.message}`;
  }
}

async function openBlobDialog(r2Key) {
  const dlg = $("#rosetta-dialog");
  const blobPath = String(r2Key || "")
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  $("#dialog-eyebrow").textContent = "R2 Public Archive Object";
  $("#dialog-title").textContent = r2Key;
  $("#dialog-meta").innerHTML = `<a class="btn btn-subtle btn-sm" href="/api/rosetta/blob/${blobPath}" target="_blank" rel="noopener">Open Raw URL ↗</a>`;
  $("#dialog-body").textContent = "Fetching object from R2…";
  dlg.showModal();

  try {
    const res = await fetch(`/api/rosetta/blob/${blobPath}`);
    const text = await res.text();
    $("#dialog-body").textContent = text.slice(0, 60000);
  } catch (err) {
    $("#dialog-body").textContent = `Error fetching R2 object: ${err.message}`;
  }
}

/* ---------- Notebook I: Live Pulse & Velocity ---------- */
function renderHeaderAndKpis(summary) {
  const daysLeft = Math.max(0, Math.round((Date.parse("2033-12-31T00:00:00Z") - Date.now()) / 86400000));
  $("#hdr-live-label").textContent = `${summary.languages_in_progress} of ${summary.languages_total} languages in progress`;
  $("#hdr-start-date").textContent = `Started ${new Date(summary.start_date).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`;
  $("#hdr-2033-countdown").textContent = `ETEN 2033 (${fmtNum(daysLeft)}d left)`;
  $("#pulse-updated-stamp").textContent = `Updated ${fmtDate(summary.updated_at)}`;

  $("#hero-hours").textContent = summary.avg_hours_per_bible ?? "—";
  $("#hero-meta").innerHTML = [
    [fmtNum(summary.total_verses_drafted), "AI verses drafted"],
    [`${summary.green_pct_weighted}%`, "verified green"],
    [fmtNum(daysLeft), "days to 2033"],
  ]
    .map(([v, k]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`)
    .join("");

  const kpis = [
    {
      label: "Languages in Progress",
      value: `${summary.languages_in_progress} / ${summary.languages_total}`,
      sub: `${summary.languages_drafted} full-Bible drafted · ${fmtPop(summary.total_speakers)} total speakers`,
    },
    {
      label: "AI Bible Verses Drafted",
      value: fmtNum(summary.total_verses_drafted),
      sub: `+ ${fmtNum(summary.total_verses_human_spine)} open human spine = ${fmtNum(summary.total_verses_whole_bible)} total`,
    },
    {
      label: "Time per Full Bible",
      value: `${summary.avg_hours_per_bible} hrs`,
      sub: `Measured wall-clock (vs 15+ yrs traditional)`,
    },
    {
      label: "Current Velocity",
      value: `${fmtNum(summary.current_verses_per_hour)} v/hr`,
      sub: `7-layer QA + dual back-translation verified`,
    },
    {
      label: "Whole-Bible GREEN",
      value: `${summary.green_pct_weighted}%`,
      sub: `${fmtNum(summary.total_verses_verified_green)} verses verified GREEN`,
    },
    {
      label: "Open Ledger",
      value: `${fmtNum(summary.total_traces)} traces`,
      sub: `${summary.total_resources} corpus sources · ${summary.total_grammars} grammars · ${summary.active_agents} agents`,
    },
  ];

  $("#pulse-kpis").innerHTML = kpis
    .map(
      (k) => `
      <div class="kpi-card">
        <div class="kpi-label">${esc(k.label)}</div>
        <div class="kpi-value">${esc(k.value)}</div>
        <div class="kpi-sub">${esc(k.sub)}</div>
      </div>
    `,
    )
    .join("");
}

function renderHeroRegister(languages, summary) {
  $("#hero-register-caption").textContent =
    `Portfolio register · ${languages.length} languages · ${fmtPop(summary.total_speakers)} speakers`;
  $("#hero-register").innerHTML = languages
    .map((l) => {
      const total = Number(l.verses_human_spine || 0) + Number(l.verses_ai_drafted || 0);
      const pct = Math.min(100, Math.round((total / Number(l.verses_total_target || 31102)) * 100));
      const status = l.status === "queued" ? "queued" : l.status === "aquilla_live" ? "live" : "active";
      return `
        <button type="button" class="register-cell" data-iso="${esc(l.iso3)}" data-open-cabinet="1" data-status="${status}"
          aria-label="${esc(l.name)}: ${esc(l.status.replaceAll("_", " "))}, ${pct}% of the Bible in hand. Open dossier.">
          <span class="register-cell__iso">${esc(l.iso3)}</span>
          <span class="register-cell__name">${esc(l.name)}</span>
          <span class="register-cell__pop">${fmtPop(l.population)} · ${pct}%</span>
          <span class="register-cell__bar" aria-hidden="true"><span style="width:${pct}%"></span></span>
        </button>`;
    })
    .join("");
}

function renderVelocityChart(points) {
  const stage = $("#velocity-chart-stage");
  if (!points || points.length === 0) {
    stage.innerHTML = `<div class="loading-box">No velocity checkpoints logged yet.</div>`;
    return;
  }

  const mode = state.chartMode;
  const field =
    mode === "verses"
      ? "cumulative_verses_drafted"
      : mode === "rate"
        ? "verses_per_hour"
        : "estimated_hours_per_bible";
  const unit = mode === "verses" ? "verses" : mode === "rate" ? "v/hr" : "hrs/Bible";

  const w = 880;
  const h = 300;
  const padL = 56;
  const padR = 24;
  const padT = 22;
  const padB = 38;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const vals = points.map((p) => Number(p[field] || 0));
  const maxV = Math.max(...vals, 1) * 1.12;
  const minV = 0;

  const coords = points.map((p, i) => {
    const x = padL + (points.length === 1 ? plotW / 2 : (i / (points.length - 1)) * plotW);
    const y = padT + plotH - ((Number(p[field] || 0) - minV) / (maxV - minV)) * plotH;
    return { x, y, p };
  });

  const linePath = coords.map((c, i) => `${i === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
  const areaPath = `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${coords[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`;

  const gridTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => {
    const y = padT + plotH * (1 - t);
    const v = Math.round(minV + (maxV - minV) * t);
    return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${w - padR}" y2="${y.toFixed(1)}" stroke="var(--border)" />
            <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="10" font-family="var(--font-mono)">${fmtNum(v)}</text>`;
  });

  const dayOf = (p) => new Date(p.recorded_at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const dots = coords
    .map(
      (c, i) => `
      <g class="chart-node" data-idx="${i}" tabindex="0" role="button" aria-label="${esc(c.p.label || c.p.recorded_at)}: ${fmtNum(c.p[field])} ${unit}">
        <circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="10" fill="transparent" />
        <circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="4.5" class="chart-dot" fill="var(--bg)" stroke="var(--accent)" stroke-width="2" />
        <text x="${c.x.toFixed(1)}" y="${h - 14}" text-anchor="middle" fill="var(--muted)" font-size="9.5" font-family="var(--font-mono)">${i > 0 && dayOf(coords[i - 1].p) === dayOf(c.p) ? "" : esc(dayOf(c.p))}</text>
      </g>`,
    )
    .join("");

  stage.innerHTML = `
    <svg class="velocity-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="Velocity chart showing ${esc(unit)} over time">
      <defs>
        <linearGradient id="velArea" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.16" />
          <stop offset="100%" stop-color="var(--accent)" stop-opacity="0" />
        </linearGradient>
      </defs>
      ${gridTicks.join("")}
      <path d="${areaPath}" fill="url(#velArea)" />
      <path class="chart-line" pathLength="1" d="${linePath}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
      ${dots}
    </svg>
    <div class="chart-tooltip" id="velocity-tooltip">
      <span>Latest checkpoint: <strong>${esc(points[points.length - 1].label)}</strong> (${esc(fmtDate(points[points.length - 1].recorded_at))})</span>
      <span>${fmtNum(points[points.length - 1][field])} ${esc(unit)}</span>
    </div>
  `;

  for (const node of $$(".chart-node", stage)) {
    const show = () => {
      const pt = points[Number(node.dataset.idx)];
      $("#velocity-tooltip").innerHTML = `
        <span><strong>${esc(pt.label)}</strong> · ${esc(fmtDate(pt.recorded_at))} · ${esc(pt.notes || "")}</span>
        <span><strong>${fmtNum(pt[field])} ${esc(unit)}</strong></span>
      `;
    };
    node.addEventListener("mouseenter", show);
    node.addEventListener("focus", show);
  }

  $("#velocity-table-wrap").innerHTML = `
    <div class="table-scroll">
      <table class="data-table">
        <thead>
          <tr><th>Timestamp</th><th>Checkpoint</th><th>Lang</th><th>AI Verses</th><th>GREEN Verses</th><th>Rate (v/hr)</th><th>Est. Hrs/Bible</th></tr>
        </thead>
        <tbody>
          ${points
            .map(
              (p) => `<tr>
                <td>${esc(fmtDate(p.recorded_at))}</td>
                <td>${esc(p.label)}</td>
                <td><code>${esc(p.iso3 || "all")}</code></td>
                <td>${fmtNum(p.cumulative_verses_drafted)}</td>
                <td>${fmtNum(p.cumulative_verses_green)}</td>
                <td>${fmtNum(p.verses_per_hour)}</td>
                <td>${esc(p.estimated_hours_per_bible)}h</td>
              </tr>`,
            )
            .join("")}
        </tbody>
      </table>
    </div>
  `;
}

function renderTraceFeed(traces) {
  const el = $("#pulse-trace-feed");
  if (!traces?.length) {
    el.innerHTML = `<div class="loading-box">No traces recorded yet.</div>`;
    return;
  }
  el.innerHTML = traces
    .slice(0, 7)
    .map(
      (t) => `
      <div class="trace-item">
        <div class="trace-item__top">
          <div style="display:flex;gap:0.4rem;align-items:center;flex-wrap:wrap">
            <span class="badge ${statusBadgeClass(t.status)}">${esc(t.stage)}</span>
            ${t.iso3 ? `<span class="badge badge--amber">${esc(t.iso3)}</span>` : ""}
            <span class="agency-chip">By <strong>${esc(t.triggered_by_human)}</strong> → <code>${esc(t.agent_name)}</code></span>
          </div>
          <span class="folder-meta">${esc(fmtDate(t.created_at))}</span>
        </div>
        <div>${esc(t.summary)}</div>
        <div class="trace-item__top">
          <span class="folder-meta">${t.verses_delta ? `+${fmtNum(t.verses_delta)} verses · ` : ""}${t.r2_key ? `R2: ${esc(t.r2_key)}` : ""}</span>
          <button type="button" class="btn btn-subtle btn-sm" data-inspect-trace="${esc(t.trace_id)}">Inspect Trace</button>
        </div>
      </div>
    `,
    )
    .join("");
}

function renderAgencyList(agents, targetSel) {
  const el = $(targetSel);
  if (!agents?.length) {
    el.innerHTML = `<div class="loading-box">No agents registered yet.</div>`;
    return;
  }
  el.innerHTML = agents
    .map(
      (a) => `
      <div class="agent-card">
        <div class="trace-item__top">
          <strong>${esc(a.agent_name)}</strong>
          <span class="badge ${statusBadgeClass(a.status)}">${esc(a.status)}</span>
        </div>
        <div class="folder-meta">Sponsor: <strong>${esc(a.human_name)}</strong> (${esc(a.human_role || "Team")})</div>
        <div class="folder-meta">Harness: <code>${esc(a.agent_harness)}</code>${a.model_id ? ` · Model: <code>${esc(a.model_id)}</code>` : ""}</div>
        <div class="folder-meta">${fmtNum(a.total_traces)} traces · ${fmtNum(a.total_verses_logged)} verses logged</div>
        ${a.current_task ? `<div style="font-size:0.8rem">${esc(a.current_task)}</div>` : ""}
      </div>
    `,
    )
    .join("");
}

/* ---------- Notebook II: Language Filing Cabinet ---------- */
function filterLanguages() {
  const langs = state.overview?.languages || [];
  const q = state.cabinetQuery.trim().toLowerCase();
  return langs.filter((l) => {
    if (state.cabinetFilter === "active" && l.status === "queued") return false;
    if (state.cabinetFilter === "tier1" && Number(l.tier) !== 1) return false;
    if (state.cabinetFilter === "tier2" && Number(l.tier) !== 2) return false;
    if (state.cabinetFilter === "tier3" && Number(l.tier) !== 3) return false;
    if (!q) return true;
    const hay = `${l.iso3} ${l.name} ${l.primary_country || ""} ${l.family || ""} ${l.region || ""}`.toLowerCase();
    return hay.includes(q);
  });
}

function renderCabinetDrawers() {
  const filtered = filterLanguages();
  const tiers = [
    { tier: 1, title: "Drawer 1 · Tier 1: 500k+ OT Gaps (NT Exists)" },
    { tier: 2, title: "Drawer 2 · Tier 2: Portions-Only Gaps" },
    { tier: 3, title: "Drawer 3 · Tier 3: Zero-Scripture Frontier" },
  ];

  const html = tiers
    .map((d) => {
      const items = filtered.filter((l) => Number(l.tier) === d.tier);
      if (items.length === 0) return "";
      return `
        <section class="drawer-unit" aria-label="${esc(d.title)}">
          <div class="drawer-front">
            <span>${esc(d.title)}</span>
            <span class="drawer-handle" aria-hidden="true"></span>
          </div>
          <div class="drawer-folders">
            ${items
              .map((l) => {
                const selected = l.iso3 === state.selectedIso;
                const total = Number(l.verses_human_spine || 0) + Number(l.verses_ai_drafted || 0);
                const pct = Math.min(100, Math.round((total / Number(l.verses_total_target || 31102)) * 100));
                return `
                  <button
                    type="button"
                    class="manila-folder"
                    data-iso="${esc(l.iso3)}"
                    data-tab-label="${esc(l.iso3.toUpperCase())} · ${esc(l.status.replaceAll("_", " "))}"
                    aria-pressed="${selected ? "true" : "false"}"
                  >
                    <div class="folder-row">
                      <span class="folder-name">${esc(l.name)}</span>
                      <span class="folder-meta">${fmtPop(l.population)}</span>
                    </div>
                    <div class="folder-row folder-meta">
                      <span>${esc(l.primary_country || "")} · ${esc(l.stage)}</span>
                      <span>${l.green_pct != null ? `${l.green_pct}% GREEN` : `${fmtNum(total)} v`}</span>
                    </div>
                    <div class="mini-progress" aria-hidden="true">
                      <span style="width:${pct}%"></span>
                    </div>
                  </button>
                `;
              })
              .join("")}
          </div>
        </section>
      `;
    })
    .join("");

  $("#cabinet-drawers").innerHTML =
    html || `<div class="loading-box">No language folders match that filter.</div>`;
}

async function selectLanguageFolder(iso3) {
  state.selectedIso = iso3;
  renderCabinetDrawers();
  const desk = $("#folder-desk");
  desk.innerHTML = `<div class="loading-box">Pulling ${esc(iso3.toUpperCase())} dossier from SQLite + R2…</div>`;

  try {
    const res = await fetch(`/api/rosetta/languages/${encodeURIComponent(iso3)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.selectedDossier = data;
    renderFolderDesk(data);
  } catch (err) {
    desk.innerHTML = `<div class="loading-box">Failed to load dossier: ${esc(err.message)}</div>`;
  }
}

function renderFolderDesk(dossier) {
  const l = dossier.language;
  if (!l) return;
  const qa = parseJsonSafe(l.qa_summary_json, null);
  const cap = parseJsonSafe(l.captcha_report_json, null);
  const samples = parseJsonSafe(l.sample_verses_json, []);
  const onomasticon = parseJsonSafe(l.onomasticon_json, null);
  const pivots = parseJsonSafe(l.sister_pivots_json, []);
  const resources = dossier.resources || [];
  const grammars = dossier.grammars || [];
  const notes = dossier.notes || [];
  const traces = dossier.traces || [];

  const combinedVerses = Number(l.verses_human_spine || 0) + Number(l.verses_ai_drafted || 0);
  const greenW = l.green_pct ?? 0;
  const amberW = l.amber_pct ?? 0;
  const redW = l.red_pct ?? 0;

  $("#folder-desk").innerHTML = `
    <!-- Layer 1: Folder Cover -->
    <div class="sheet-head" style="padding-bottom:0.75rem">
      <div>
        <div style="display:flex;gap:0.45rem;flex-wrap:wrap;margin-bottom:0.3rem">
          <span class="badge ${statusBadgeClass(l.status)}">${esc(l.status.replaceAll("_", " "))}</span>
          <span class="badge badge--blue">${esc(l.tier_label || `Tier ${l.tier}`)}</span>
          <span class="badge badge--muted">OPSEC: ${esc(l.opsec_tier)}</span>
          <span class="badge badge--muted">AAG: ${esc(l.aag_required || "Full Bible")}</span>
        </div>
        <h3 class="sheet-title">${esc(l.name)} <span class="sheet-title__ids">${esc(l.iso3)} · ${esc(l.glottocode || "no glottocode")}</span></h3>
        <p class="panel-card__sub">
          ${esc(l.primary_country)} · ${esc(l.region)} · ${esc(l.family)} · <strong>${fmtNum(l.population)} speakers</strong> · Pivots: <code>${esc(pivots.join(", ") || "pending")}</code>
        </p>
      </div>
      ${
        l.aquilla_url
          ? `<a class="btn btn-primary btn-sm" href="${esc(l.aquilla_url)}" target="_blank" rel="noopener noreferrer">Open in Aquilla ↗</a>`
          : `<span class="sheet-stamp">DMM: ${esc(l.dmm_status)}</span>`
      }
    </div>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Whole-Bible Progress</div>
        <div class="kpi-value">${fmtNum(combinedVerses)} / ${fmtNum(l.verses_total_target)}</div>
        <div class="kpi-sub">${fmtNum(l.verses_human_spine)} human spine + ${fmtNum(l.verses_ai_drafted)} AI drafted</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">7-Layer QA GREEN</div>
        <div class="kpi-value">${l.green_pct != null ? `${l.green_pct}%` : "Pending"}</div>
        <div class="kpi-sub">${l.heldout_chrf != null ? `Held-out ${l.heldout_chrf} chrF++ (37 unseen ch)` : esc(l.pilot_role || "")}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Anti-Cheat CAPTCHA</div>
        <div class="kpi-value">${l.captcha_reject_pct != null ? `${l.captcha_reject_pct}%` : "Pending"}</div>
        <div class="kpi-sub">${l.captcha_pass_pct != null ? `Sabotage rejection · ${l.captcha_pass_pct}% GREEN blind pass` : "4-way blind adversarial suite queued"}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Wall-Clock &amp; Rate</div>
        <div class="kpi-value">${l.elapsed_wall_hours ? `${l.elapsed_wall_hours} hrs` : "Queued"}</div>
        <div class="kpi-sub">${l.verses_per_hour ? `${fmtNum(l.verses_per_hour)} verses/hr` : `Trade: ${esc(l.trade_language || "—")}`}</div>
      </div>
    </div>

    <!-- Layer 2: QA & Anti-Cheat Proof -->
    <details class="revelation-box" open>
      <summary>Layer 2 · Autonomous QA Breakdown &amp; Adversarial CAPTCHA Proof</summary>
      <div class="revelation-body">
        ${
          l.green_pct != null
            ? `
            <p><strong>Whole-Bible 7-Layer Verdict (${fmtNum(combinedVerses)} verses):</strong> GREEN ${greenW}% · AMBER ${amberW}% · RED ${redW}%</p>
            <div class="qa-stack-bar" role="img" aria-label="GREEN ${greenW}%, AMBER ${amberW}%, RED ${redW}%">
              <div class="qa-seg-green" style="width:${greenW}%"></div>
              <div class="qa-seg-amber" style="width:${amberW}%"></div>
              <div class="qa-seg-red" style="width:${redW}%"></div>
            </div>
          `
            : `<p>Pipeline stage: <strong>${esc(l.stage)}</strong>. ${esc(l.pilot_role || "Ready for Phase 1 seed harvest and LoRA training.")}</p>`
        }
        ${
          qa?.v1_vs_v2
            ? `<p style="margin-top:0.75rem"><strong>Closed-Loop Monotonic Repair (v1 → v2):</strong> ${esc(qa.v1_vs_v2)}</p>`
            : ""
        }
        ${
          cap?.ai_ot_v2_green_only
            ? `<p><strong>Adversarial Blind CAPTCHA Results:</strong> Human spine 3-CAPTCHA pass <code>${cap.human_spine?.all_3_captchas_pass_pct}%</code> · AI OT GREEN pass <code>${cap.ai_ot_v2_green_only.all_3_captchas_pass_pct}%</code> · 50% clause-omission sabotage rejection <code>${cap.anti_cheat_proof?.captcha2_rejection_rate_pct}%</code>.</p>`
            : ""
        }
      </div>
    </details>

    <!-- Layer 3a: Verse Samples & OT Parallels -->
    <details class="revelation-box">
      <summary>Layer 3A · Concrete Verse Receipts &amp; Before/After Repair (${samples.length} excerpts)</summary>
      <div class="revelation-body">
        ${
          samples.length
            ? samples
                .map(
                  (s) => `
                  <div class="verse-receipt">
                    <div class="trace-item__top">
                      <strong>${esc(s.vref)}</strong>
                      <span class="badge ${statusBadgeClass(s.badge === "GREEN" ? "ok" : "warn")}">${esc(s.badge)}</span>
                    </div>
                    <div><strong>EN:</strong> ${esc(s.en)}</div>
                    <blockquote>${esc(s.target)}</blockquote>
                    <div class="folder-meta"><strong>Blind / Stat BT:</strong> ${esc(s.bt)}</div>
                    ${s.note ? `<div class="folder-meta">${esc(s.note)}</div>` : ""}
                  </div>
                `,
                )
                .join("")
            : `<p>No sample verse receipts published yet for ${esc(l.iso3)}.</p>`
        }
      </div>
    </details>

    <!-- Layer 3b: Corpus & Living Grammar + Onomasticon -->
    <details class="revelation-box">
      <summary>Layer 3B · Harvested Public Corpus (${resources.length}), Living Grammar (${grammars.length}) &amp; Onomasticon</summary>
      <div class="revelation-body">
        ${
          onomasticon?.system_ranking
            ? `
            <p><strong>Biblical Proper-Noun Convention Classifier (${fmtNum(onomasticon.anchors_matched)} anchors):</strong> Primary <code>${esc(onomasticon.primary_convention)}</code>, Secondary <code>${esc(onomasticon.secondary_convention)}</code>.</p>
            ${onomasticon.system_ranking
              .map(
                (r) => `
                <div class="bar-row">
                  <code>${esc(r.system)}</code>
                  <div class="bar-track"><div class="bar-fill" style="width:${Math.round(r.mean_similarity * 100)}%"></div></div>
                  <span>${(r.mean_similarity * 100).toFixed(1)}%</span>
                </div>
              `,
              )
              .join("")}
          `
            : ""
        }
        ${
          grammars[0]
            ? `<details class="revelation-box" style="margin-top:0.75rem"><summary>Read Living Grammar v${grammars[0].version}: ${esc(grammars[0].title)}</summary><div class="revelation-body"><pre class="code-block">${esc(grammars[0].markdown_body)}</pre></div></details>`
            : ""
        }
        ${
          resources.length
            ? `<ul style="margin-top:0.75rem">${resources
                .map((r) => {
                  const srcUrl = safeHttpUrl(r.url);
                  const isPrivateRef = isPrivateReferenceResource(r);
                  return `<li><strong>[${esc(r.status)}]</strong> ${esc(r.title)} (<code>${esc(r.source_layer)}</code> · ${fmtNum(r.record_count)} records · by ${esc(r.added_by_human)})${srcUrl ? ` · <a href="${esc(srcUrl)}" target="_blank" rel="noopener noreferrer">Original Source ↗</a>` : ""}${isPrivateRef ? ` · <em>Team-only vault (not redistributed)</em>` : r.r2_key ? ` · <button type="button" class="btn btn-subtle btn-sm" data-inspect-blob="${esc(r.r2_key)}">Inspect R2</button>` : ""}</li>`;
                })
                .join("")}</ul>`
            : `<p>No harvested resources registered yet for ${esc(l.iso3)}.</p>`
        }
        ${
          notes.length
            ? `<div style="margin-top:0.75rem"><strong>Field Notes:</strong><ul>${notes.map((n) => `<li><strong>${esc(n.title)}:</strong> ${esc(n.body)} <em>(${esc(n.authored_by_human)})</em></li>`).join("")}</ul></div>`
            : ""
        }
      </div>
    </details>

    <!-- Layer 4: Language Audit Traces -->
    <details class="revelation-box">
      <summary>Layer 4 · Auditable Execution Traces &amp; R2 Receipts (${traces.length})</summary>
      <div class="revelation-body">
        ${
          traces.length
            ? traces
                .map(
                  (t) => `
                  <div class="trace-item" style="margin-top:0.5rem">
                    <div class="trace-item__top">
                      <span><span class="badge ${statusBadgeClass(t.status)}">${esc(t.stage)}</span> <strong>${esc(t.action)}</strong></span>
                      <button type="button" class="btn btn-subtle btn-sm" data-inspect-trace="${esc(t.trace_id)}">Inspect JSON</button>
                    </div>
                    <div>${esc(t.summary)}</div>
                    <div class="folder-meta">Human: ${esc(t.triggered_by_human)} · Agent: ${esc(t.agent_name)} · ${esc(fmtDate(t.created_at))}</div>
                  </div>
                `,
                )
                .join("")
            : `<p>No traces logged yet for ${esc(l.iso3)}.</p>`
        }
      </div>
    </details>
  `;
}

/* ---------- Notebook III: Public Corpus & Living Grammars ---------- */
function renderCorpusAndGrammars() {
  const isoFilter = $("#corpus-lang-filter").value;
  const statusFilter = $("#corpus-status-filter").value;

  const filteredRes = state.resources.filter((r) => {
    if (isoFilter && r.iso3 !== isoFilter) return false;
    if (statusFilter && r.status !== statusFilter) return false;
    return true;
  });

  $("#corpus-resources-list").innerHTML =
    filteredRes
      .map((r) => {
        const srcUrl = safeHttpUrl(r.url);
        const isPrivateRef = isPrivateReferenceResource(r);
        const isTransformative = r.status === "reference_synthesized";
        const inspectBtn =
          !isPrivateRef && r.r2_key
            ? `<button type="button" class="btn btn-subtle btn-sm" data-inspect-blob="${esc(r.r2_key)}">${isTransformative ? "Inspect Transformative Notes" : "Inspect R2 Artifact"}</button>`
            : "";
        const sourceLink = srcUrl
          ? `<a class="btn btn-subtle btn-sm" href="${esc(srcUrl)}" target="_blank" rel="noopener noreferrer">Original Source ↗</a>`
          : "";
        const vaultBadge = isPrivateRef
          ? `<span class="badge badge--amber" title="All Rights Reserved / reference-only source; raw text is restricted to authenticated team agents via MCP.">Team Vault Only · Not Redistributed</span>`
          : "";
        return `
        <div class="resource-item">
          <div class="resource-item__top">
            <div style="display:flex;gap:0.4rem;flex-wrap:wrap;align-items:center">
              <span class="badge ${statusBadgeClass(r.status)}">${esc(r.status)}</span>
              <span class="badge badge--amber">${esc(r.iso3)}</span>
              <strong>${esc(r.title)}</strong>
            </div>
            <span class="folder-meta">${fmtNum(r.record_count)} records</span>
          </div>
          <div class="folder-meta">Layer: <code>${esc(r.source_layer)}</code> · License: ${esc(r.license || "Open/Research")} · Added by ${esc(r.added_by_human)} via <code>${esc(r.added_by_agent)}</code></div>
          ${r.notes ? `<div style="font-size:0.84rem">${esc(r.notes)}</div>` : ""}
          ${
            inspectBtn || sourceLink || vaultBadge
              ? `<div style="display:flex;gap:0.45rem;flex-wrap:wrap;align-items:center;margin-top:0.25rem">${inspectBtn}${sourceLink}${vaultBadge}</div>`
              : ""
          }
        </div>
      `;
      })
      .join("") || `<div class="loading-box">No corpus resources match this filter.</div>`;

  const filteredNotes = state.notes.filter((n) => !isoFilter || n.iso3 === isoFilter);
  $("#corpus-notes-list").innerHTML =
    filteredNotes
      .map(
        (n) => `
        <div class="note-item">
          <div class="trace-item__top">
            <span class="badge ${n.note_type === "contamination" ? "badge--red" : "badge--blue"}">${esc(n.note_type)}</span>
            ${n.iso3 ? `<span class="badge badge--amber">${esc(n.iso3)}</span>` : ""}
          </div>
          <strong>${esc(n.title)}</strong>
          <div style="font-size:0.84rem">${esc(n.body)}</div>
          <div class="folder-meta">By ${esc(n.authored_by_human)} · <code>${esc(n.authored_by_agent)}</code> · ${esc(fmtDate(n.created_at))}</div>
        </div>
      `,
      )
      .join("") || `<div class="loading-box">No field notes match this filter.</div>`;

  const filteredGrammars = state.grammars.filter((g) => !isoFilter || g.iso3 === isoFilter);
  $("#grammars-list").innerHTML =
    filteredGrammars
      .map(
        (g) => `
        <details class="revelation-box" ${g.iso3 === "mgh" ? "open" : ""}>
          <summary><code>${esc(g.iso3)}</code> · v${g.version} — ${esc(g.title)} (by ${esc(g.authored_by_human)})</summary>
          <div class="revelation-body">
            ${g.summary ? `<p>${esc(g.summary)}</p>` : ""}
            <div class="folder-meta" style="margin-bottom:0.5rem">R2: <code>${esc(g.r2_key || "")}</code> · SHA256: <code>${esc((g.sha256 || "").slice(0, 14))}…</code></div>
            <pre class="code-block">${esc(g.markdown_body)}</pre>
          </div>
        </details>
      `,
      )
      .join("") || `<div class="loading-box">No living grammars published yet.</div>`;
}

/* ---------- Notebook V: Observability, Traces & MCP ---------- */
function renderObservability() {
  const isoFilter = $("#obs-trace-iso").value;
  const humanFilter = $("#obs-trace-human").value;
  const stageFilter = $("#obs-trace-stage").value;

  const filtered = state.traces.filter((t) => {
    if (isoFilter && t.iso3 !== isoFilter) return false;
    if (humanFilter && t.triggered_by_human !== humanFilter) return false;
    if (stageFilter && t.stage !== stageFilter) return false;
    return true;
  });

  $("#obs-traces-table").innerHTML = `
    <table class="data-table">
      <thead>
        <tr>
          <th>When</th>
          <th>Human Agency</th>
          <th>Agent / Model</th>
          <th>Lang</th>
          <th>Stage</th>
          <th>Summary</th>
          <th>R2 Receipt</th>
        </tr>
      </thead>
      <tbody>
        ${filtered
          .map(
            (t) => `
            <tr>
              <td>${esc(fmtDate(t.created_at))}</td>
              <td><strong>${esc(t.triggered_by_human)}</strong><br><span class="folder-meta">${esc(t.human_role || "")}</span></td>
              <td><code>${esc(t.agent_name)}</code><br><span class="folder-meta">${esc(t.model_id || t.agent_harness || "")}</span></td>
              <td><code>${esc(t.iso3 || "global")}</code></td>
              <td><span class="badge ${statusBadgeClass(t.status)}">${esc(t.stage)}</span></td>
              <td>${esc(t.summary)}</td>
              <td><button type="button" class="btn btn-subtle btn-sm" data-inspect-trace="${esc(t.trace_id)}">Inspect</button></td>
            </tr>
          `,
          )
          .join("")}
      </tbody>
    </table>
  `;

  $("#obs-r2-list").innerHTML =
    state.r2Objects
      .map(
        (o) => `
        <div class="r2-item">
          <div class="trace-item__top">
            <code>${esc(o.key)}</code>
            <div style="display:flex;gap:0.5rem;align-items:center">
              <span class="folder-meta">${fmtNum(o.size)} bytes · ${esc(fmtDate(o.uploaded))}</span>
              <button type="button" class="btn btn-subtle btn-sm" data-inspect-blob="${esc(o.key)}">Open</button>
            </div>
          </div>
        </div>
      `,
      )
      .join("") || `<div class="loading-box">No R2 objects listed under rosetta/ yet.</div>`;
}

function populateFilterOptions() {
  const langs = state.overview?.languages || [];
  const isoOpts = langs
    .map((l) => `<option value="${esc(l.iso3)}">${esc(l.iso3)} — ${esc(l.name)}</option>`)
    .join("");
  $("#corpus-lang-filter").innerHTML = `<option value="">All languages</option>${isoOpts}`;
  $("#obs-trace-iso").innerHTML = `<option value="">All languages</option>${isoOpts}`;

  const humans = Array.from(new Set(state.traces.map((t) => t.triggered_by_human).filter(Boolean)));
  $("#obs-trace-human").innerHTML = `<option value="">All humans</option>${humans.map((h) => `<option value="${esc(h)}">${esc(h)}</option>`).join("")}`;

  const stages = Array.from(new Set(state.traces.map((t) => t.stage).filter(Boolean)));
  $("#obs-trace-stage").innerHTML = `<option value="">All stages</option>${stages.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join("")}`;
}

async function probeLiveMcp() {
  const out = $("#mcp-probe-result");
  out.hidden = false;
  out.innerHTML = `<div class="loading-box">Calling POST /mcp (tools/list)…</div>`;
  try {
    const res = await fetch("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const data = await res.json();
    const tools = data?.result?.tools || [];
    out.innerHTML = `
      <div class="badge badge--green" style="margin-bottom:0.5rem">Live MCP OK · ${tools.length} tools advertised</div>
      <div class="table-scroll">
        <table class="data-table">
          <thead><tr><th>Tool</th><th>Description</th></tr></thead>
          <tbody>
            ${tools.map((t) => `<tr><td><code>${esc(t.name)}</code></td><td>${esc(t.description)}</td></tr>`).join("")}
          </tbody>
        </table>
      </div>
    `;
  } catch (err) {
    out.innerHTML = `<div class="badge badge--red">MCP Probe Failed: ${esc(err.message)}</div>`;
  }
}

/* ---------- Data Loading ---------- */
async function fetchJsonSafe(url, fallback) {
  try {
    const res = await fetch(url);
    if (!res.ok) {
      console.warn(`[rosetta] ${url} returned HTTP ${res.status}`);
      return fallback;
    }
    return await res.json();
  } catch (err) {
    console.warn(`[rosetta] ${url} failed:`, err);
    return fallback;
  }
}

async function loadAllData() {
  let ov;
  try {
    const ovRes = await fetch("/api/rosetta/overview");
    if (!ovRes.ok) throw new Error(`HTTP ${ovRes.status}`);
    ov = await ovRes.json();
  } catch (err) {
    const msg = `<div class="loading-box">Failed to load Project Rosetta overview (${esc(err.message)}). Click Refresh to retry.</div>`;
    const hero = $("#hero-register");
    if (hero) hero.innerHTML = msg;
    const drawers = $("#cabinet-drawers");
    if (drawers) drawers.innerHTML = msg;
    return;
  }

  const [resData, gramData, trData, r2Data] = await Promise.all([
    fetchJsonSafe("/api/rosetta/resources", { resources: [], notes: [] }),
    fetchJsonSafe("/api/rosetta/grammars", { grammars: [] }),
    fetchJsonSafe("/api/rosetta/traces?limit=120", { traces: [] }),
    fetchJsonSafe("/api/rosetta/r2-index", { objects: [] }),
  ]);

  state.overview = ov;
  state.resources = resData.resources || [];
  state.notes = resData.notes || [];
  state.grammars = gramData.grammars || [];
  state.traces = trData.traces || [];
  state.r2Objects = r2Data.objects || [];

  renderHeaderAndKpis(ov.summary);
  renderHeroRegister(ov.languages || [], ov.summary);
  renderVelocityChart(ov.velocity || []);
  renderTraceFeed(ov.recent_traces || []);
  renderAgencyList(ov.agents || [], "#pulse-agency-list");
  renderAgencyList(ov.agents || [], "#obs-agents-grid");
  populateFilterOptions();
  renderCabinetDrawers();
  renderCorpusAndGrammars();
  renderObservability();

  if (!state.selectedDossier && (ov.languages || []).length > 0) {
    const firstActive =
      ov.languages.find((l) => l.status !== "queued")?.iso3 || ov.languages[0].iso3;
    selectLanguageFolder(firstActive);
  }
}

function bindEvents() {
  $("#btn-refresh").addEventListener("click", loadAllData);
  $("#btn-jump-cabinet").addEventListener("click", () => window.rosettaOpenTab("tab-cabinet"));
  $("#btn-jump-mcp").addEventListener("click", () => window.rosettaOpenTab("tab-obs"));
  $("#btn-all-traces").addEventListener("click", () => window.rosettaOpenTab("tab-obs"));
  $("#btn-probe-mcp").addEventListener("click", probeLiveMcp);

  for (const btn of $$("[data-chart-mode]")) {
    btn.addEventListener("click", () => {
      for (const b of $$("[data-chart-mode]")) b.classList.remove("is-active");
      btn.classList.add("is-active");
      state.chartMode = btn.dataset.chartMode;
      renderVelocityChart(state.overview?.velocity || []);
    });
  }

  $("#cabinet-search").addEventListener("input", (e) => {
    state.cabinetQuery = e.target.value;
    renderCabinetDrawers();
  });

  for (const pill of $$("#cabinet-filters .pill")) {
    pill.addEventListener("click", () => {
      for (const p of $$("#cabinet-filters .pill")) p.classList.remove("is-active");
      pill.classList.add("is-active");
      state.cabinetFilter = pill.dataset.filter;
      renderCabinetDrawers();
    });
  }

  $("#corpus-lang-filter").addEventListener("change", renderCorpusAndGrammars);
  $("#corpus-status-filter").addEventListener("change", renderCorpusAndGrammars);
  $("#obs-trace-iso").addEventListener("change", renderObservability);
  $("#obs-trace-human").addEventListener("change", renderObservability);
  $("#obs-trace-stage").addEventListener("change", renderObservability);

  $("#btn-toggle-method-details").addEventListener("click", (e) => {
    const boxes = $$("#method-stages > details");
    const allOpen = boxes.every((d) => d.open);
    for (const d of boxes) d.open = !allOpen;
    e.currentTarget.setAttribute("aria-expanded", String(!allOpen));
    e.currentTarget.textContent = allOpen
      ? "Expand All Technical Receipts"
      : "Collapse Technical Receipts";
  });

  document.addEventListener("click", (e) => {
    const folder = e.target.closest("[data-iso]");
    if (folder) {
      if (folder.dataset.openCabinet) window.rosettaOpenTab("tab-cabinet");
      selectLanguageFolder(folder.dataset.iso);
      return;
    }
    const trBtn = e.target.closest("[data-inspect-trace]");
    if (trBtn) {
      openTraceDialog(trBtn.dataset.inspectTrace);
      return;
    }
    const blobBtn = e.target.closest("[data-inspect-blob]");
    if (blobBtn) {
      openBlobDialog(blobBtn.dataset.inspectBlob);
    }
  });
}

setupNotebooks();
bindEvents();
loadAllData();
