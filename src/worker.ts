import {
  constantTimeEqual,
  getLedgerStub,
  hasTeamWriteAccess,
  isAdminAuthorized,
  resolveActorIdentity,
} from "./rosetta-auth";
import {
  contentTypeForKey,
  isBlockedLeakageKey,
  isReferenceVaultKey,
  isValidRosettaBlobKey,
} from "./rosetta-blob-guard";
import {
  packIso3FromBlobKey,
  sourcesInventoryBlocksPublic,
} from "./rosetta-mission-guards";
import { RosettaLedgerDO } from "./rosetta-ledger-do";
import { handleMcpRequest } from "./rosetta-mcp";
import type { Env } from "./rosetta-types";

export { RosettaLedgerDO };

const LIVE_STALE_MS = 180_000; // 3 minutes without heartbeat -> treat as idle

const ALLOWED_PUBLISH_KEY =
  /^(manifest\.json|live\.json|vref\.json|(bibles|real)\/[a-zA-Z0-9_-]+\.txt|mbr\/index\.json|mbr\/[a-z0-9_]+\.txt|mbr\/[a-z0-9_]+\/[A-Z0-9]{3}\.json|media\/[a-zA-Z0-9_-]+\.(mp4|webm|webp|png|jpg))$/;

const ROSETTA_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, X-Content-SHA256, X-Rosetta-Human, X-Rosetta-Agent, X-Rosetta-Model, X-Rosetta-Harness",
};

function isAuthorized(request: Request, env: Env): boolean {
  const secret = env.PUBLISH_TOKEN;
  if (!secret) return false;
  const auth = request.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  return constantTimeEqual(auth.slice(7).trim(), secret);
}

function jsonResponse(
  body: unknown,
  status = 200,
  cacheControl = "no-store",
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

async function serveR2Object(
  request: Request,
  bucket: R2Bucket,
  key: string,
  contentType: string,
  cacheControl: string,
  downloadFilename?: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const ifNoneMatch = request.headers.get("If-None-Match");
  const obj = await bucket.get(key);
  if (!obj) {
    return jsonResponse({ error: "Not found", key }, 404, "no-store", extraHeaders);
  }
  const etag = obj.httpEtag;
  if (ifNoneMatch && etag && ifNoneMatch === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Cache-Control": cacheControl,
        ...extraHeaders,
      },
    });
  }
  const headers = new Headers({
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  if (etag) headers.set("ETag", etag);
  if (downloadFilename) {
    headers.set(
      "Content-Disposition",
      `attachment; filename="${downloadFilename}"`,
    );
  }
  return new Response(obj.body, { status: 200, headers });
}

async function serveR2Media(
  request: Request,
  bucket: R2Bucket,
  key: string,
  contentType: string,
  cacheControl: string,
): Promise<Response> {
  const rangeHeader = request.headers.get("Range");
  if (rangeHeader) {
    const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
    if (m) {
      const head = await bucket.head(key);
      if (!head) return jsonResponse({ error: "Not found", key }, 404);
      const total = head.size;
      let start = m[1] ? Number(m[1]) : 0;
      let end = m[2] ? Number(m[2]) : total - 1;
      if (!m[1] && m[2]) {
        const suffix = Number(m[2]);
        start = Math.max(0, total - suffix);
        end = total - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= total || start > end) {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${total}` },
        });
      }
      end = Math.min(end, total - 1);
      const length = end - start + 1;
      const obj = await bucket.get(key, { range: { offset: start, length } });
      if (!obj) return jsonResponse({ error: "Not found", key }, 404);
      const headers = new Headers({
        "Content-Type": contentType,
        "Cache-Control": cacheControl,
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Content-Length": String(length),
        "X-Content-Type-Options": "nosniff",
      });
      if (obj.httpEtag) headers.set("ETag", obj.httpEtag);
      return new Response(request.method === "HEAD" ? null : obj.body, {
        status: 206,
        headers,
      });
    }
  }

  const obj = await bucket.get(key);
  if (!obj) return jsonResponse({ error: "Not found", key }, 404);
  const headers = new Headers({
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
    "Accept-Ranges": "bytes",
    "Content-Length": String(obj.size),
    "X-Content-Type-Options": "nosniff",
  });
  if (obj.httpEtag) headers.set("ETag", obj.httpEtag);
  return new Response(request.method === "HEAD" ? null : obj.body, {
    status: 200,
    headers,
  });
}

function escapeHtml(s: string): string {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function handleShareCardRequest(
  receiptId: string,
  env: Env,
): Promise<Response> {
  const stub = getLedgerStub(env);
  const resp = await stub.fetch(
    `https://rosetta.internal/contributions/${encodeURIComponent(receiptId)}`,
  );
  if (!resp.ok) {
    return new Response(
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Compute Proof Not Found — Project Rosetta</title><link rel="stylesheet" href="/rosetta.css"></head><body><main class="container" style="padding:4rem 1.25rem;max-width:720px;"><h1>Compute proof not found</h1><p>No verifiable compute proof matches <code>${escapeHtml(receiptId)}</code>.</p><p><a class="btn btn-primary" href="/contribute">Donate Compute for Bible Translation</a> <a class="btn btn-subtle" href="/">Back to Observatory</a></p></main></body></html>`,
      { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  }
  const data = (await resp.json()) as {
    contribution: {
      contrib_id: string;
      receipt_id: string;
      iso3: string;
      kind: string;
      donor_handle: string;
      agent_harness: string | null;
      model_slug: string;
      model_tier: string;
      summary: string;
      verses_count: number;
      resources_count: number;
      sha256: string;
      r2_key: string;
      created_at: string;
      review_status: string;
    };
    language: {
      iso3: string;
      name: string;
      population: number;
      region: string | null;
      family: string | null;
    } | null;
  };
  const c = data.contribution;
  const langName = data.language?.name || c.iso3.toUpperCase();
  const speakers = Number(data.language?.population || 0);
  const impactLabel =
    c.verses_count > 0
      ? `${c.verses_count} Open AI First-Draft verses`
      : c.resources_count > 0
        ? `${c.resources_count} public linguistic resources`
        : `${c.kind.replace(/_/g, " ")} contribution`;
  const shareUrl = `https://ai.frontierrnd.com/c/${encodeURIComponent(c.receipt_id)}`;
  const shareText = `I'm donating my excess AI subscription capacity to accelerate Bible translation — just ran ${c.model_slug} for ${langName} (${impactLabel}, ${speakers.toLocaleString()} speakers). Join via MCP: ${shareUrl}`;
  const ogTitle = `${c.donor_handle} is donating excess AI capacity to Bible translation — ${langName}`;
  const ogDesc = `Verifiable compute proof using ${c.model_slug} (${c.model_tier}) on Project Rosetta: ${impactLabel} for ${langName} (${speakers.toLocaleString()} speakers).`;

  const html = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(ogTitle)} — Project Rosetta</title>
    <meta name="description" content="${escapeHtml(ogDesc)}" />
    <meta property="og:type" content="article" />
    <meta property="og:title" content="${escapeHtml(ogTitle)}" />
    <meta property="og:description" content="${escapeHtml(ogDesc)}" />
    <meta property="og:url" content="${escapeHtml(shareUrl)}" />
    <meta name="twitter:card" content="summary" />
    <meta name="twitter:title" content="${escapeHtml(ogTitle)}" />
    <meta name="twitter:description" content="${escapeHtml(ogDesc)}" />
    <meta name="color-scheme" content="light dark" />
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist+Mono:wght@400;500&family=Nova+Square&display=swap" />
    <link rel="stylesheet" href="/rosetta.css" />
  </head>
  <body>
    <header class="site-header">
      <div class="container header-inner">
        <a class="brand" href="/">
          <picture class="frontier-logo-pic">
            <source media="(prefers-color-scheme: dark)" srcset="/brand/frontier-rnd-wordmark-dark.svg" />
            <img class="frontier-wordmark" src="/brand/frontier-rnd-wordmark.svg" alt="Frontier R&amp;D" width="1600" height="280" />
          </picture>
          <span class="brand-sep" aria-hidden="true">/</span>
          <span class="brand-text">
            <span class="brand-name">Project Rosetta</span>
            <span class="brand-sub">Verifiable Compute Proof</span>
          </span>
        </a>
        <nav class="header-actions" aria-label="Site links">
          <a class="btn btn-primary" href="/contribute">Donate Compute</a>
          <a class="btn btn-subtle" href="/">Observatory</a>
        </nav>
      </div>
    </header>
    <section class="mission-ribbon">
      <div class="container mission-ribbon__grid">
        <div class="mission-ribbon__copy">
          <p class="eyebrow">Verified Compute Proof · ${escapeHtml(c.receipt_id)}</p>
          <h1 class="mission-title">
            <em>${escapeHtml(c.donor_handle)}</em> contributed excess AI capacity to Bible translation in ${escapeHtml(langName)}
          </h1>
          <p class="mission-lede">
            ${escapeHtml(c.summary)}
          </p>
          <div class="mission-ribbon__actions">
            <a class="btn btn-primary" href="/contribute">Donate Your Spare AI Compute</a>
            <button type="button" class="btn btn-subtle" id="copy-share">Copy Share Post</button>
          </div>
        </div>
        <aside class="hero-figure">
          <div class="hero-figure__label">Verified Contribution</div>
          <div class="hero-figure__value">${c.verses_count > 0 ? escapeHtml(String(c.verses_count)) : escapeHtml(String(c.resources_count || 1))}<small>${c.verses_count > 0 ? "verses" : c.resources_count > 0 ? "resources" : "task"}</small></div>
          <p class="hero-figure__vs">${escapeHtml(langName)} (${escapeHtml(c.iso3)}) · ${escapeHtml(speakers.toLocaleString())} speakers</p>
          <dl class="hero-figure__meta">
            <div><dt>Model</dt><dd><code>${escapeHtml(c.model_slug)}</code></dd></div>
            <div><dt>Tier</dt><dd>${escapeHtml(c.model_tier)}</dd></div>
            <div><dt>Kind</dt><dd>${escapeHtml(c.kind)}</dd></div>
            <div><dt>Status</dt><dd>${escapeHtml(c.review_status)}</dd></div>
          </dl>
        </aside>
      </div>
    </section>
    <main class="container" style="padding:2rem 1.25rem 4rem;">
      <div class="panel-card">
        <div class="panel-card__head">
          <div>
            <h2 class="panel-card__title">Share With Friends</h2>
            <p class="panel-card__sub">Let others know they can turn unused weekly AI subscription quota into Open AI First-Draft Starter Kits (CC0 1.0) for unmet 2033 Bible translation languages.</p>
          </div>
        </div>
        <pre class="code-block" id="share-text"><code>${escapeHtml(shareText)}</code></pre>
        <p style="margin-top:1rem;font-size:0.85rem;color:var(--muted);">
          Immutable R2 artifact: <a href="/api/rosetta/blob/${escapeHtml(c.r2_key)}" target="_blank" rel="noopener noreferrer"><code>${escapeHtml(c.r2_key)}</code></a> · SHA-256: <code>${escapeHtml(c.sha256.slice(0, 16))}…</code> · Created: ${escapeHtml(c.created_at)}
        </p>
        <p style="margin-top:0.5rem;font-size:0.8rem;color:var(--muted);">
          Verifiable proof-of-compute record for open transparency and sharing — not a charitable or tax receipt.
        </p>
      </div>
    </main>
    <script>
      document.getElementById("copy-share")?.addEventListener("click", async () => {
        const text = document.getElementById("share-text")?.textContent || "";
        await navigator.clipboard.writeText(text);
        const btn = document.getElementById("copy-share");
        if (btn) btn.textContent = "Copied Share Post ✓";
      });
    </script>
  </body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=60, stale-while-revalidate=300",
    },
  });
}

async function handleRosettaApi(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: ROSETTA_CORS });
  }

  const subPath = url.pathname.slice("/api/rosetta".length) || "/";
  const stub = getLedgerStub(env);

  // Admin routes
  if (subPath === "/seed" && request.method === "POST") {
    if (!isAdminAuthorized(request, env)) {
      return jsonResponse({ error: "Unauthorized" }, 401, "no-store", ROSETTA_CORS);
    }
    const resp = await stub.fetch("https://rosetta.internal/seed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: request.body,
    });
    const data = await resp.json();
    return jsonResponse(data, resp.status, "no-store", ROSETTA_CORS);
  }

  if (subPath === "/admin/tokens") {
    if (!isAdminAuthorized(request, env)) {
      return jsonResponse({ error: "Unauthorized" }, 401, "no-store", ROSETTA_CORS);
    }
    if (request.method === "GET") {
      const resp = await stub.fetch("https://rosetta.internal/tokens");
      return jsonResponse(await resp.json(), resp.status, "no-store", ROSETTA_CORS);
    }
    if (request.method === "POST") {
      const resp = await stub.fetch("https://rosetta.internal/tokens/mint", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: request.body,
      });
      return jsonResponse(await resp.json(), resp.status, "no-store", ROSETTA_CORS);
    }
    return jsonResponse({ error: "Method not allowed" }, 405, "no-store", ROSETTA_CORS);
  }

  // Public self-serve volunteer donor registration
  if (subPath === "/donors/register" && request.method === "POST") {
    const resp = await stub.fetch("https://rosetta.internal/donors/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: request.body,
    });
    return jsonResponse(await resp.json(), resp.status, "no-store", ROSETTA_CORS);
  }

  // Admin compute management routes (model policy, mission seeding, review/quality scoring)
  if (subPath === "/admin/model-policy" && request.method === "PUT") {
    if (!isAdminAuthorized(request, env)) {
      return jsonResponse({ error: "Unauthorized" }, 401, "no-store", ROSETTA_CORS);
    }
    const resp = await stub.fetch("https://rosetta.internal/model-policy", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: request.body,
    });
    return jsonResponse(await resp.json(), resp.status, "no-store", ROSETTA_CORS);
  }

  if (subPath === "/admin/missions/seed" && request.method === "POST") {
    if (!isAdminAuthorized(request, env)) {
      return jsonResponse({ error: "Unauthorized" }, 401, "no-store", ROSETTA_CORS);
    }
    const resp = await stub.fetch("https://rosetta.internal/missions/seed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: request.body,
    });
    return jsonResponse(await resp.json(), resp.status, "no-store", ROSETTA_CORS);
  }

  if (subPath === "/admin/donors" && request.method === "GET") {
    if (!isAdminAuthorized(request, env)) {
      return jsonResponse({ error: "Unauthorized" }, 401, "no-store", ROSETTA_CORS);
    }
    const resp = await stub.fetch("https://rosetta.internal/donors");
    return jsonResponse(await resp.json(), resp.status, "no-store", ROSETTA_CORS);
  }

  const adminDonorReview = subPath.match(/^\/admin\/donors\/([a-zA-Z0-9_-]+)\/review$/);
  if (adminDonorReview && request.method === "POST") {
    if (!isAdminAuthorized(request, env)) {
      return jsonResponse({ error: "Unauthorized" }, 401, "no-store", ROSETTA_CORS);
    }
    const resp = await stub.fetch(
      `https://rosetta.internal/donors/${encodeURIComponent(adminDonorReview[1])}/review`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: request.body,
      },
    );
    return jsonResponse(await resp.json(), resp.status, "no-store", ROSETTA_CORS);
  }

  const adminContribReview = subPath.match(/^\/admin\/contributions\/([a-zA-Z0-9_-]+)\/review$/);
  if (adminContribReview && request.method === "POST") {
    if (!isAdminAuthorized(request, env)) {
      return jsonResponse({ error: "Unauthorized" }, 401, "no-store", ROSETTA_CORS);
    }
    const resp = await stub.fetch(
      `https://rosetta.internal/contributions/${encodeURIComponent(adminContribReview[1])}/review`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: request.body,
      },
    );
    return jsonResponse(await resp.json(), resp.status, "no-store", ROSETTA_CORS);
  }

  if (subPath === "/admin/recompute-timings" && request.method === "POST") {
    if (!isAdminAuthorized(request, env)) {
      return jsonResponse({ error: "Unauthorized" }, 401, "no-store", ROSETTA_CORS);
    }
    const resp = await stub.fetch("https://rosetta.internal/admin/recompute-timings", {
      method: "POST",
    });
    return jsonResponse(await resp.json(), resp.status, "no-store", ROSETTA_CORS);
  }

  if (subPath.startsWith("/blob/")) {
    let rel: string;
    try {
      rel = decodeURIComponent(subPath.slice("/blob/".length));
    } catch {
      return jsonResponse({ error: "Malformed Rosetta blob key encoding" }, 400, "no-store", ROSETTA_CORS);
    }
    const key = rel.startsWith("rosetta/") ? rel : `rosetta/${rel}`;
    if (!isValidRosettaBlobKey(key)) {
      return jsonResponse({ error: "Invalid Rosetta blob key", key }, 400, "no-store", ROSETTA_CORS);
    }
    if (isBlockedLeakageKey(key)) {
      return jsonResponse(
        {
          error: "Zero-leakage guardrail: held-out splits cannot be stored or served via Rosetta blobs.",
          key,
        },
        403,
        "no-store",
        ROSETTA_CORS,
      );
    }
    if (request.method === "PUT") {
      const actor = await resolveActorIdentity(request, env);
      const canWrite = isAdminAuthorized(request, env) || hasTeamWriteAccess(actor);
      if (!canWrite) {
        return jsonResponse({ error: "Unauthorized" }, 401, "no-store", ROSETTA_CORS);
      }
      const sha = request.headers.get("X-Content-SHA256") ?? undefined;
      const sourceUrl = request.headers.get("X-Rosetta-Source-Url") ?? undefined;
      const license = request.headers.get("X-Rosetta-License") ?? undefined;
      const lane =
        request.headers.get("X-Rosetta-Lane") ??
        (isReferenceVaultKey(key) ? "reference_vault" : "open_corpus");
      const customMetadata: Record<string, string> = { lane };
      if (sha) customMetadata.sha256 = sha;
      if (sourceUrl) customMetadata.source_url = sourceUrl;
      if (license) customMetadata.license = license;
      if (actor) {
        customMetadata.uploaded_by_human = actor.human_name;
        customMetadata.uploaded_by_agent = actor.agent_id;
      }
      const body = await request.arrayBuffer();
      await env.DATA_BUCKET.put(key, body, {
        httpMetadata: { contentType: contentTypeForKey(key) },
        customMetadata,
      });
      return jsonResponse({ ok: true, key, bytes: body.byteLength }, 200, "no-store", ROSETTA_CORS);
    }
    if (request.method === "GET" || request.method === "HEAD") {
      const packIso3 = packIso3FromBlobKey(key);
      if (packIso3) {
        const actor = await resolveActorIdentity(request, env);
        const isTeam = isAdminAuthorized(request, env) || hasTeamWriteAccess(actor);
        if (!isTeam) {
          const summaryObj = await env.DATA_BUCKET.get(`rosetta/packs/${packIso3}/pack_summary.json`);
          const summary = summaryObj ? await summaryObj.json() : null;
          if (sourcesInventoryBlocksPublic(summary)) {
            return jsonResponse(
              {
                error: "Pack sources inventory is not OPEN for public compute.",
                iso3: packIso3,
                key,
              },
              403,
              "no-store",
              ROSETTA_CORS,
            );
          }
        }
      }
      if (isReferenceVaultKey(key)) {
        const actor = await resolveActorIdentity(request, env);
        const isTeam = isAdminAuthorized(request, env) || hasTeamWriteAccess(actor);
        if (!isTeam) {
          return jsonResponse(
            {
              error: "All Rights Reserved reference artifact — not publicly redistributed",
              policy:
                "Transformative research reference only. Raw text is restricted to authenticated Frontier R&D team agents via MCP; inspect public corpus metadata, original source link, and transformative outputs instead.",
              key,
            },
            403,
            "no-store",
            ROSETTA_CORS,
          );
        }
        return serveR2Object(
          request,
          env.DATA_BUCKET,
          key,
          contentTypeForKey(key),
          "private, no-store",
          undefined,
          ROSETTA_CORS,
        );
      }
      return serveR2Object(
        request,
        env.DATA_BUCKET,
        key,
        contentTypeForKey(key),
        "public, max-age=60, stale-while-revalidate=300",
        undefined,
        ROSETTA_CORS,
      );
    }
    return jsonResponse({ error: "Method not allowed" }, 405, "no-store", ROSETTA_CORS);
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse({ error: "Method not allowed" }, 405, "no-store", ROSETTA_CORS);
  }

  if (subPath === "/r2-index") {
    const prefix = url.searchParams.get("prefix") || "rosetta/";
    const safePrefix = prefix.startsWith("rosetta/") ? prefix : `rosetta/${prefix}`;
    const actor = await resolveActorIdentity(request, env);
    const isTeam = isAdminAuthorized(request, env) || hasTeamWriteAccess(actor);
    if (!isTeam && isReferenceVaultKey(safePrefix)) {
      return jsonResponse(
        {
          error: "All Rights Reserved reference vault index is restricted to authenticated team agents",
          policy:
            "Use public corpus endpoints (rosetta/corpora/...) or authenticate with a team token (rst_...) for reference research.",
          prefix: safePrefix,
        },
        403,
        "no-store",
        ROSETTA_CORS,
      );
    }
    const listed = await env.DATA_BUCKET.list({ prefix: safePrefix, limit: 250 });
    const blockedPacks = new Map<string, boolean>();
    if (!isTeam) {
      const packIds = new Set(
        listed.objects
          .map((o) => packIso3FromBlobKey(o.key))
          .filter((iso3): iso3 is string => Boolean(iso3)),
      );
      for (const iso3 of packIds) {
        const summaryObj = await env.DATA_BUCKET.get(`rosetta/packs/${iso3}/pack_summary.json`);
        const summary = summaryObj ? await summaryObj.json() : null;
        blockedPacks.set(iso3, sourcesInventoryBlocksPublic(summary));
      }
    }
    const filteredObjects = listed.objects.filter((o) => {
      if (isBlockedLeakageKey(o.key)) return false;
      if (!isTeam && isReferenceVaultKey(o.key)) return false;
      const packIso3 = packIso3FromBlobKey(o.key);
      if (!isTeam && packIso3 && blockedPacks.get(packIso3)) return false;
      return true;
    });
    return jsonResponse(
      {
        prefix: safePrefix,
        truncated: listed.truncated,
        objects: filteredObjects.map((o) => ({
          key: o.key,
          size: o.size,
          uploaded: o.uploaded.toISOString(),
          etag: o.httpEtag,
        })),
      },
      200,
      isTeam ? "private, no-store" : "public, max-age=15, stale-while-revalidate=30",
      ROSETTA_CORS,
    );
  }

  const doUrl = `https://rosetta.internal${subPath}${url.search}`;
  const resp = await stub.fetch(doUrl);
  const cacheControl =
    subPath === "/summary"
      ? "public, max-age=15, stale-while-revalidate=30"
      : "public, max-age=10, stale-while-revalidate=20";
  return new Response(resp.body, {
    status: resp.status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
      ...ROSETTA_CORS,
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/mcp" || pathname === "/mcp/" || /^\/mcp\/u\/[^/]+\/?$/.test(pathname)) {
      return handleMcpRequest(request, env);
    }

    const shareMatch = pathname.match(/^\/c\/([a-zA-Z0-9_-]+)\/?$/);
    if (shareMatch && (request.method === "GET" || request.method === "HEAD")) {
      return handleShareCardRequest(shareMatch[1], env);
    }

    if (pathname.startsWith("/api/rosetta")) {
      return handleRosettaApi(request, env, url);
    }

    if (!pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    if (pathname === "/api/health" && request.method === "GET") {
      return jsonResponse({ ok: true, service: "frontier-ai-bibles+rosetta" });
    }

    // Authenticated publisher endpoints for sync/live daemon (100-NT Factory)
    if (pathname.startsWith("/api/publish/")) {
      if (!isAuthorized(request, env)) {
        return jsonResponse({ error: "Unauthorized" }, 401);
      }
      const key = pathname.slice("/api/publish/".length);
      if (!ALLOWED_PUBLISH_KEY.test(key)) {
        return jsonResponse({ error: "Invalid publish key", key }, 400);
      }
      if (request.method === "HEAD") {
        const head = await env.DATA_BUCKET.head(key);
        if (!head) return new Response(null, { status: 404 });
        const headers = new Headers({
          "Content-Length": String(head.size),
          ETag: head.httpEtag,
        });
        const sha = head.customMetadata?.sha256;
        if (sha) headers.set("X-Content-SHA256", sha);
        return new Response(null, { status: 200, headers });
      }
      if (request.method === "PUT") {
        const contentType = contentTypeForKey(key);
        const sha = request.headers.get("X-Content-SHA256") ?? undefined;
        const customMetadata = sha ? { sha256: sha } : undefined;
        const body = await request.arrayBuffer();
        await env.DATA_BUCKET.put(key, body, {
          httpMetadata: { contentType },
          customMetadata,
        });
        return jsonResponse({ ok: true, key, bytes: body.byteLength });
      }
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    if (pathname === "/api/manifest.json") {
      return serveR2Object(
        request,
        env.DATA_BUCKET,
        "manifest.json",
        "application/json; charset=utf-8",
        "public, max-age=15, stale-while-revalidate=60",
      );
    }

    if (pathname === "/api/vref.json") {
      return serveR2Object(
        request,
        env.DATA_BUCKET,
        "vref.json",
        "application/json; charset=utf-8",
        "public, max-age=86400",
      );
    }

    if (pathname === "/api/live.json") {
      const obj = await env.DATA_BUCKET.get("live.json");
      if (!obj) {
        return jsonResponse({
          active: false,
          updated_at: null,
          active_jobs: [],
        });
      }
      try {
        const data = (await obj.json()) as {
          updated_at?: string;
          active?: boolean;
          active_jobs?: unknown[];
          gpus?: unknown[];
          completed_count?: number;
          frontier_count?: number;
          local_count?: number;
          queue_remaining?: number;
          total_verses_per_sec?: number;
        };
        const updatedMs = data.updated_at ? Date.parse(data.updated_at) : 0;
        const isFresh =
          Number.isFinite(updatedMs) && Date.now() - updatedMs <= LIVE_STALE_MS;
        const jobs = Array.isArray(data.active_jobs) ? data.active_jobs : [];
        const isActive = Boolean(data.active && isFresh && jobs.length > 0);
        if (!isActive) {
          return jsonResponse({
            active: false,
            updated_at: data.updated_at ?? null,
            completed_count: data.completed_count ?? null,
            frontier_count: data.frontier_count ?? null,
            local_count: data.local_count ?? null,
            active_jobs: [],
          });
        }
        return jsonResponse({
          ...data,
          active: true,
          age_sec: Math.max(0, Math.round((Date.now() - updatedMs) / 1000)),
        });
      } catch {
        return jsonResponse({
          active: false,
          updated_at: null,
          active_jobs: [],
        });
      }
    }

    const bibleMatch = pathname.match(/^\/api\/(bibles|real)\/([a-zA-Z0-9_-]+)\.txt$/);
    if (bibleMatch) {
      const [, dir, id] = bibleMatch;
      const isDownload = url.searchParams.get("download") === "1";
      return serveR2Object(
        request,
        env.DATA_BUCKET,
        `${dir}/${id}.txt`,
        "text/plain; charset=utf-8",
        dir === "real" ? "public, max-age=86400" : "public, max-age=300",
        isDownload ? `${id}.txt` : undefined,
      );
    }

    if (pathname === "/api/mbr/index.json") {
      return serveR2Object(
        request,
        env.DATA_BUCKET,
        "mbr/index.json",
        "application/json; charset=utf-8",
        "public, max-age=300, stale-while-revalidate=600",
      );
    }

    const mbrBookMatch = pathname.match(/^\/api\/mbr\/([a-z0-9_]+)\/([A-Z0-9]{3})\.json$/);
    if (mbrBookMatch) {
      const [, typeId, book] = mbrBookMatch;
      return serveR2Object(
        request,
        env.DATA_BUCKET,
        `mbr/${typeId}/${book}.json`,
        "application/json; charset=utf-8",
        "public, max-age=3600",
      );
    }

    const mbrTxtMatch = pathname.match(/^\/api\/mbr\/([a-z0-9_]+)\.txt$/);
    if (mbrTxtMatch) {
      const [, typeId] = mbrTxtMatch;
      const isDownload = url.searchParams.get("download") === "1";
      return serveR2Object(
        request,
        env.DATA_BUCKET,
        `mbr/${typeId}.txt`,
        "text/plain; charset=utf-8",
        "public, max-age=3600",
        isDownload ? `mbr-${typeId}.txt` : undefined,
      );
    }

    const mediaMatch = pathname.match(/^\/api\/media\/([a-zA-Z0-9_-]+\.(mp4|webm|webp|png|jpg))$/);
    if (mediaMatch) {
      const key = `media/${mediaMatch[1]}`;
      return serveR2Media(
        request,
        env.DATA_BUCKET,
        key,
        contentTypeForKey(key),
        "public, max-age=86400",
      );
    }

    return jsonResponse({ error: "Unknown API route" }, 404);
  },
};
