/**
 * IdP groups from Cloudflare Access get-identity. Access application JWTs do not carry groups,
 * so the Worker asks Access for the identity behind the (already validated) token.
 *
 * Failures never throw: the caller gets no groups and roles fall back to the email lists.
 */
import type { Env } from "../env";
import { normaliseTeamDomain } from "./access";

export interface IdentityInfo {
  /** Every id / name / email string found in the identity's `groups`. */
  groups: string[];
  name?: string;
}

export const IDENTITY_TTL_SECONDS = 300;
const FETCH_TIMEOUT_MS = 5000;

/** Pulls every group id/name/email string out of get-identity's `groups`, de-duplicated, in order. */
export function extractGroups(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string" && v.trim()) out.add(v.trim());
  };
  for (const g of raw) {
    if (typeof g === "string") add(g);
    else if (g && typeof g === "object") {
      const o = g as Record<string, unknown>;
      add(o.id);
      add(o.name);
      add(o.email);
    }
  }
  return [...out];
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function identityCacheKey(token: string): Promise<string> {
  return `identity:v1:${await sha256Hex(token)}`;
}

/**
 * Returns the identity's groups (and display name) for a validated Access JWT.
 * Cached in KV for 5 minutes under a hash of the token (the token itself is never stored).
 * When `expectedEmail` is given and get-identity reports a different email, the result is discarded.
 */
export async function getIdentity(
  token: string,
  env: Pick<Env, "ACCESS_TEAM_DOMAIN" | "CACHE">,
  expectedEmail?: string,
): Promise<IdentityInfo> {
  let key: string | null = null;
  try {
    key = await identityCacheKey(token);
    const cached = await env.CACHE.get<IdentityInfo>(key, "json");
    if (cached && Array.isArray(cached.groups)) return cached;
  } catch (err) {
    console.warn("auth: identity cache read failed", err);
  }

  let info: IdentityInfo;
  try {
    const team = normaliseTeamDomain(env.ACCESS_TEAM_DOMAIN);
    const res = await fetch(`https://${team}/cdn-cgi/access/get-identity`, {
      method: "GET",
      headers: { cookie: `CF_Authorization=${token}`, accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.status !== 200) throw new Error(`get-identity returned HTTP ${res.status}`);
    const body = (await res.json()) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") throw new Error("get-identity returned no JSON object");
    if (
      expectedEmail &&
      typeof body.email === "string" &&
      body.email.toLowerCase() !== expectedEmail.toLowerCase()
    ) {
      throw new Error("get-identity email does not match the token");
    }
    info = { groups: extractGroups(body.groups) };
    if (typeof body.name === "string" && body.name.trim()) info.name = body.name.trim();
  } catch (err) {
    console.warn("auth: get-identity failed; roles fall back to email lists", err);
    return { groups: [] };
  }

  if (key) {
    try {
      await env.CACHE.put(key, JSON.stringify(info), { expirationTtl: IDENTITY_TTL_SECONDS });
    } catch (err) {
      console.warn("auth: identity cache write failed", err);
    }
  }
  return info;
}

/** Groups only; [] when get-identity is unavailable. */
export async function getIdentityGroups(
  token: string,
  env: Pick<Env, "ACCESS_TEAM_DOMAIN" | "CACHE">,
  expectedEmail?: string,
): Promise<string[]> {
  return (await getIdentity(token, env, expectedEmail)).groups;
}
