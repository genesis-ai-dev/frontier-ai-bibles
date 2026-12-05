import { constantTimeEqual, getLedgerStub, isAdminAuthorized } from "./rosetta-auth";
import { RosettaLedgerDO } from "./rosetta-ledger-do";
import { handleMcpRequest } from "./rosetta-mcp";
import type { Env } from "./rosetta-types";

export { RosettaLedgerDO };

const LIVE_STALE_MS = 180_000; // 3 minutes without heartbeat -> treat as idle

const ALLOWED_PUBLISH_KEY =
  /^(manifest\.json|live\.json|vref\.json|(bibles|real)\/[a-zA-Z0-9_-]+\.txt|mbr\/index\.json|mbr\/[a-z0-9_]+\.txt|mbr\/[a-z0-9_]+\/[A-Z0-9]{3}\.json|media\/[a-zA-Z0-9_-]+\.(mp4|webm|webp|png|jpg))$/;

const ALLOWED_ROSETTA_BLOB_KEY =
  /^rosetta\/[a-zA-Z0-9_\/-]+\.(json|jsonl|md|txt|log|tsv|usfm)$/;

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

function contentTypeForKey(key: string): string {
  if (key.endsWith(".json")) return "application/json; charset=utf-8";
  if (key.endsWith(".jsonl")) return "application/x-ndjson; charset=utf-8";
  if (key.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (key.endsWith(".tsv")) return "text/tab-separated-values; charset=utf-8";
  if (key.endsWith(".mp4")) return "video/mp4";
  if (key.endsWith(".webm")) return "video/webm";
  if (key.endsWith(".webp")) return "image/webp";
  if (key.endsWith(".png")) return "image/png";
  if (key.endsWith(".jpg")) return "image/jpeg";
  return "text/plain; charset=utf-8";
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

  if (subPath.startsWith("/blob/")) {
    const rel = subPath.slice("/blob/".length);
    const key = rel.startsWith("rosetta/") ? rel : `rosetta/${rel}`;
    if (!ALLOWED_ROSETTA_BLOB_KEY.test(key)) {
      return jsonResponse({ error: "Invalid Rosetta blob key", key }, 400, "no-store", ROSETTA_CORS);
    }
    if (request.method === "PUT") {
      if (!isAdminAuthorized(request, env)) {
        return jsonResponse({ error: "Unauthorized" }, 401, "no-store", ROSETTA_CORS);
      }
      const sha = request.headers.get("X-Content-SHA256") ?? undefined;
      const body = await request.arrayBuffer();
      await env.DATA_BUCKET.put(key, body, {
        httpMetadata: { contentType: contentTypeForKey(key) },
        customMetadata: sha ? { sha256: sha } : undefined,
      });
      return jsonResponse({ ok: true, key, bytes: body.byteLength }, 200, "no-store", ROSETTA_CORS);
    }
    if (request.method === "GET" || request.method === "HEAD") {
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
    const listed = await env.DATA_BUCKET.list({ prefix: safePrefix, limit: 250 });
    return jsonResponse(
      {
        prefix: safePrefix,
        truncated: listed.truncated,
        objects: listed.objects.map((o) => ({
          key: o.key,
          size: o.size,
          uploaded: o.uploaded.toISOString(),
          etag: o.httpEtag,
        })),
      },
      200,
      "public, max-age=15, stale-while-revalidate=30",
      ROSETTA_CORS,
    );
  }

  const doUrl = `https://rosetta.internal${subPath}${url.search}`;
  const resp = await stub.fetch(doUrl);
  const text = await resp.text();
  const cacheControl =
    subPath === "/summary"
      ? "public, max-age=15, stale-while-revalidate=30"
      : "public, max-age=10, stale-while-revalidate=20";
  return new Response(text, {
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

    if (pathname === "/mcp" || pathname === "/mcp/") {
      return handleMcpRequest(request, env);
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
