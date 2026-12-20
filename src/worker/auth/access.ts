/**
 * Cloudflare Access application token validation.
 *
 * Only the `Cf-Access-Jwt-Assertion` header is trusted; the CF_Authorization cookie is never read here.
 * Keys come from the team's remote JWKS (`https://<team>/cdn-cgi/access/certs`) and are never pinned:
 * Access rotates them, and jose's remote set refetches on an unknown `kid`.
 */
import { createRemoteJWKSet, errors as joseErrors, jwtVerify } from "jose";
import type { JWTPayload, JWTVerifyGetKey } from "jose";
import type { Env } from "../env";

export const ACCESS_JWT_HEADER = "Cf-Access-Jwt-Assertion";

export type AccessErrorCode = "unauthenticated" | "forbidden";

export class AccessError extends Error {
  constructor(
    readonly code: AccessErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AccessError";
  }
}

export interface AccessIdentity {
  email: string;
  /** Access user id (`sub`). */
  sub: string;
  /** The validated JWT, for get-identity. */
  token: string;
  payload: JWTPayload;
}

/** Returns a key resolver for a normalised team domain (host only). */
export type JwksGetter = (teamDomain: string) => JWTVerifyGetKey;

/**
 * Normalises ACCESS_TEAM_DOMAIN to a bare lowercase host: strips an http(s) scheme and trailing slashes.
 * Throws when the result isn't a plain host (e.g. carries a path), so a misconfiguration fails closed.
 */
export function normaliseTeamDomain(raw: string | undefined): string {
  const host = (raw ?? "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
  if (!host || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d+)?$/.test(host)) {
    throw new Error(`ACCESS_TEAM_DOMAIN is not a valid host: ${JSON.stringify(raw ?? "")}`);
  }
  return host;
}

/** The `iss` Access puts in application tokens: `https://<team>` with no trailing slash. */
export function accessIssuer(rawTeamDomain: string | undefined): string {
  return `https://${normaliseTeamDomain(rawTeamDomain)}`;
}

const jwksByTeam = new Map<string, JWTVerifyGetKey>();

/** Production getter: one remote JWKS per team domain, cached for the isolate's life. */
export const remoteJwks: JwksGetter = (teamDomain) => {
  let set = jwksByTeam.get(teamDomain);
  if (!set) {
    set = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`));
    jwksByTeam.set(teamDomain, set);
  }
  return set;
};

/** Test helper: drop cached remote key sets. */
export function clearJwksCache(): void {
  jwksByTeam.clear();
}

export interface VerifyOptions {
  /** Override the key source. Production code leaves this unset and uses the remote JWKS. */
  getJwks?: JwksGetter;
}

/**
 * Verifies an Access application token (RS256, iss, aud, exp/nbf) and returns the user.
 * Throws AccessError("unauthenticated") for a missing or invalid token or missing config,
 * and AccessError("forbidden") for a valid token without an email (service tokens).
 */
export async function verifyAccessJwt(
  token: string | null | undefined,
  env: Pick<Env, "ACCESS_TEAM_DOMAIN" | "ACCESS_AUD">,
  options: VerifyOptions = {},
): Promise<AccessIdentity> {
  if (!token) throw new AccessError("unauthenticated", "missing Access token");

  let team: string;
  try {
    team = normaliseTeamDomain(env.ACCESS_TEAM_DOMAIN);
  } catch (err) {
    console.error("auth: ACCESS_TEAM_DOMAIN misconfigured", err);
    throw new AccessError("unauthenticated", "Access is not configured");
  }
  const audience = (env.ACCESS_AUD ?? "").trim();
  if (!audience) {
    console.error("auth: ACCESS_AUD is empty");
    throw new AccessError("unauthenticated", "Access is not configured");
  }

  const getKey = (options.getJwks ?? remoteJwks)(team);
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, getKey, {
      issuer: `https://${team}`,
      audience,
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
    }));
  } catch (err) {
    const reason =
      err instanceof joseErrors.JOSEError ? `${err.code}: ${err.message}` : String(err);
    console.warn(`auth: Access token rejected (${reason})`);
    throw new AccessError("unauthenticated", "invalid Access token");
  }

  const email = typeof payload.email === "string" ? payload.email.trim() : "";
  if (!email) {
    throw new AccessError("forbidden", "token has no email (service tokens are not allowed)");
  }
  return { email, sub: payload.sub ?? "", token, payload };
}
