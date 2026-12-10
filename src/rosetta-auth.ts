import type { ActorIdentity, Env } from "./rosetta-types";

export function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.byteLength !== bb.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < ab.byteLength; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

export function extractBearer(request: Request): string | null {
  const auth = request.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return null;
  const token = auth.slice(7).trim();
  return token || null;
}

export function extractTokenFromRequest(
  request: Request,
  args: Record<string, unknown> = {},
): string | null {
  const bearer = extractBearer(request);
  if (bearer) return bearer;

  const url = new URL(request.url);
  const pathMatch = url.pathname.match(/^\/mcp\/u\/([^/]+)\/?$/);
  if (pathMatch && pathMatch[1]) {
    return decodeURIComponent(pathMatch[1]).trim() || null;
  }

  const queryToken = url.searchParams.get("token")?.trim();
  if (queryToken) return queryToken;

  const argToken =
    typeof args.donor_token === "string" ? args.donor_token.trim() : "";
  if (argToken) return argToken;

  return null;
}

export function isAdminToken(token: string | null, env: Env): boolean {
  if (!token) return false;
  if (env.ROSETTA_ADMIN_TOKEN && constantTimeEqual(token, env.ROSETTA_ADMIN_TOKEN)) {
    return true;
  }
  if (env.PUBLISH_TOKEN && constantTimeEqual(token, env.PUBLISH_TOKEN)) {
    return true;
  }
  return false;
}

export function isAdminAuthorized(request: Request, env: Env): boolean {
  return isAdminToken(extractBearer(request), env);
}

export function getLedgerStub(env: Env): DurableObjectStub {
  const id = env.ROSETTA_LEDGER.idFromName("global");
  return env.ROSETTA_LEDGER.get(id);
}

export function hasTeamWriteAccess(actor: ActorIdentity | null): boolean {
  return Boolean(actor && (actor.auth_mode === "admin" || actor.auth_mode === "token"));
}

export async function resolveActorIdentity(
  request: Request,
  env: Env,
  args: Record<string, unknown> = {},
): Promise<ActorIdentity | null> {
  const token = extractTokenFromRequest(request, args);
  if (!token) return null;

  const hdrHuman = request.headers.get("X-Rosetta-Human")?.trim();
  const hdrAgent = request.headers.get("X-Rosetta-Agent")?.trim();
  const hdrModel = request.headers.get("X-Rosetta-Model")?.trim();
  const hdrHarness = request.headers.get("X-Rosetta-Harness")?.trim();

  const argHuman = typeof args.human_name === "string" ? args.human_name.trim() : "";
  const argRole = typeof args.human_role === "string" ? args.human_role.trim() : "";
  const argAgentId = typeof args.agent_id === "string" ? args.agent_id.trim() : "";
  const argAgentName =
    typeof args.agent_name === "string" ? args.agent_name.trim() : "";
  const argModel = typeof args.model_id === "string" ? args.model_id.trim() : "";
  const argHarness =
    typeof args.agent_harness === "string" ? args.agent_harness.trim() : "";

  if (isAdminToken(token, env)) {
    const human = argHuman || hdrHuman || "Ryder Wishart";
    const agentId = argAgentId || hdrAgent || "antigravity-neon";
    return {
      human_name: human,
      human_role: argRole || "Principal Investigator",
      team: "Frontier R&D",
      agent_id: agentId,
      agent_name: argAgentName || hdrAgent || agentId,
      agent_harness: argHarness || hdrHarness || "mcp-http",
      model_id: argModel || hdrModel || "gemini-4-neon",
      auth_mode: "admin",
      token_prefix: "admin",
      scopes: ["read", "write", "trace", "admin", "volunteer"],
    };
  }

  const stub = getLedgerStub(env);
  const resp = await stub.fetch("https://rosetta.internal/tokens/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  if (!resp.ok) return null;
  const data = (await resp.json()) as {
    valid: boolean;
    identity?: {
      token_prefix: string;
      human_name: string;
      human_role: string | null;
      team: string | null;
      default_agent_id: string | null;
      default_agent_name: string | null;
      default_harness: string | null;
      scopes: string;
      donor_id?: string | null;
    };
  };
  if (!data.valid || !data.identity) return null;

  const id = data.identity;
  const scopes = String(id.scopes || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const isTeamToken = scopes.includes("write") || scopes.includes("team");

  const agentId = argAgentId || hdrAgent || id.default_agent_id || "team-agent";
  return {
    human_name: id.human_name,
    human_role: argRole || id.human_role || (isTeamToken ? "Contributor" : "Compute Donor"),
    team: id.team || (isTeamToken ? "Frontier R&D" : "Rosetta Compute"),
    agent_id: agentId,
    agent_name: argAgentName || id.default_agent_name || agentId,
    agent_harness: argHarness || hdrHarness || id.default_harness || "mcp-http",
    model_id: argModel || hdrModel || "unspecified",
    auth_mode: isTeamToken ? "token" : "volunteer",
    token_prefix: id.token_prefix,
    scopes,
    donor_id: id.donor_id ?? undefined,
  };
}
