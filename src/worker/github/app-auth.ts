/**
 * GitHub App authentication: an RS256 App JWT, exchanged for short-lived installation tokens that are
 * limited to the customer repo and to the permissions one operation needs.
 *
 * Tokens are cached in KV and never logged.
 */
import { importPKCS8, SignJWT } from "jose";
import type { Env } from "../env";
import { GitHubClient, type FetchLike } from "./client";

export type TokenScope = "read" | "write";

export type AppAuthEnv = Pick<
  Env,
  "GITHUB_APP_ID" | "GITHUB_APP_PRIVATE_KEY" | "GITHUB_INSTALLATION_ID" | "GITHUB_REPO"
>;

const PKCS1_HINT =
  "GITHUB_APP_PRIVATE_KEY is a PKCS#1 key (BEGIN RSA PRIVATE KEY), as GitHub downloads it. " +
  "Workers need PKCS#8: convert it with `openssl pkcs8 -topk8 -nocrypt -in key.pem -out key.pkcs8.pem` " +
  "and store the contents of key.pkcs8.pem as the secret.";

/** Secrets pasted through some UIs arrive with literal "\n"; restore real newlines. */
function normalisePem(pem: string): string {
  const s = pem.trim();
  return s.includes("\\n") && !s.includes("\n") ? s.replace(/\\n/g, "\n") : s;
}

/**
 * Sign a GitHub App JWT. iat is backdated 60 s for clock skew; exp is 9 minutes ahead (GitHub's max is 10).
 * @param now epoch milliseconds, for tests.
 */
export async function createAppJwt(appId: string, pkcs8Pem: string, now: number = Date.now()): Promise<string> {
  if (!appId || !/^\d+$/.test(appId.trim())) {
    throw new Error("GITHUB_APP_ID must be the numeric GitHub App ID.");
  }
  const pem = normalisePem(pkcs8Pem ?? "");
  if (pem.includes("BEGIN RSA PRIVATE KEY")) throw new Error(PKCS1_HINT);
  if (!pem.includes("BEGIN PRIVATE KEY")) {
    throw new Error(
      "GITHUB_APP_PRIVATE_KEY is not a PKCS#8 PEM (expected BEGIN PRIVATE KEY). " +
        "Convert GitHub's key with `openssl pkcs8 -topk8 -nocrypt -in key.pem -out key.pkcs8.pem`.",
    );
  }
  let key: CryptoKey;
  try {
    key = await importPKCS8(pem, "RS256");
  } catch (e) {
    // Do not include the key material in the error.
    throw new Error(`GITHUB_APP_PRIVATE_KEY could not be imported as an RS256 PKCS#8 key (${(e as Error).name}).`);
  }
  const nowSec = Math.floor(now / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(appId.trim())
    .setIssuedAt(nowSec - 60)
    .setExpirationTime(nowSec + 9 * 60)
    .sign(key);
}

const PERMISSIONS: Record<TokenScope, Record<string, "read" | "write">> = {
  read: { contents: "read", metadata: "read" },
  write: { contents: "write", pull_requests: "write", metadata: "read" },
};

/** Refresh this long before GitHub's expires_at. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** KV's minimum expirationTtl. */
const KV_MIN_TTL_S = 60;

interface CachedToken {
  token: string;
  /** epoch ms */
  expiresAt: number;
}

export function installationTokenCacheKey(env: AppAuthEnv, scope: TokenScope): string {
  return `github:installation-token:v1:${env.GITHUB_APP_ID}:${env.GITHUB_INSTALLATION_ID}:${repoName(env.GITHUB_REPO)}:${scope}`;
}

function repoName(repo: string): string {
  const r = repo.trim();
  return r.includes("/") ? r.slice(r.lastIndexOf("/") + 1) : r;
}

export interface InstallationTokenOptions {
  fetch?: FetchLike;
  /** epoch ms clock, for tests. */
  now?: () => number;
}

/**
 * An installation token limited to GITHUB_REPO and the scope's permissions.
 * Cached per scope in KV until 5 minutes before GitHub's expires_at.
 */
export async function getInstallationToken(
  env: AppAuthEnv,
  kv: KVNamespace,
  scope: TokenScope,
  opts: InstallationTokenOptions = {},
): Promise<string> {
  const now = opts.now ?? Date.now;
  if (!/^\d+$/.test((env.GITHUB_INSTALLATION_ID ?? "").trim())) {
    throw new Error("GITHUB_INSTALLATION_ID must be the numeric installation ID.");
  }
  const cacheKey = installationTokenCacheKey(env, scope);

  const cachedRaw = await kv.get(cacheKey);
  if (cachedRaw) {
    try {
      const cached = JSON.parse(cachedRaw) as CachedToken;
      if (typeof cached.token === "string" && cached.expiresAt - REFRESH_MARGIN_MS > now()) {
        return cached.token;
      }
    } catch {
      // corrupt entry: mint a new one
    }
  }

  const jwt = await createAppJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY, now());
  const client = new GitHubClient({ token: jwt, fetch: opts.fetch });
  const res = await client.post<{ token: string; expires_at: string }>(
    `/app/installations/${env.GITHUB_INSTALLATION_ID.trim()}/access_tokens`,
    { repositories: [repoName(env.GITHUB_REPO)], permissions: PERMISSIONS[scope] },
  );
  if (!res || typeof res.token !== "string") {
    throw new Error("GitHub returned no installation token.");
  }
  const expiresAt = Date.parse(res.expires_at);
  if (Number.isFinite(expiresAt)) {
    const ttl = Math.floor((expiresAt - REFRESH_MARGIN_MS - now()) / 1000);
    if (ttl >= KV_MIN_TTL_S) {
      const entry: CachedToken = { token: res.token, expiresAt };
      await kv.put(cacheKey, JSON.stringify(entry), { expirationTtl: ttl });
    }
  }
  return res.token;
}
