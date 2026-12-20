import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { CryptoKey, JWK } from "jose";
import type { Env } from "../../src/worker/env";

export const TEAM = "acme.cloudflareaccess.com";
export const AUD = "aud-tag-123";
export const KID = "test-kid-1";

export interface Keys {
  privateKey: CryptoKey;
  jwk: JWK;
}

export async function makeKeys(kid = KID): Promise<Keys> {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
  return { privateKey, jwk };
}

export interface TokenOptions {
  iss?: string;
  aud?: string | string[];
  email?: string | null;
  sub?: string;
  /** Seconds from now. */
  expIn?: number;
  kid?: string;
  alg?: string;
  extra?: Record<string, unknown>;
}

export async function signToken(key: CryptoKey, o: TokenOptions = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const claims: Record<string, unknown> = { type: "app", ...o.extra };
  if (o.email !== null) claims.email = o.email ?? "alice@example.com";
  return new SignJWT(claims)
    .setProtectedHeader({ alg: o.alg ?? "RS256", kid: o.kid ?? KID })
    .setIssuer(o.iss ?? `https://${TEAM}`)
    .setAudience(o.aud ?? AUD)
    .setSubject(o.sub ?? "user-1")
    .setIssuedAt(now - 10)
    .setExpirationTime(now + (o.expIn ?? 3600))
    .sign(key);
}

/** In-memory KVNamespace fake: get (text/json), put with expirationTtl, delete. */
export class MemoryKV {
  store = new Map<string, { value: string; ttl?: number }>();
  puts: { key: string; ttl?: number }[] = [];

  async get(key: string, type?: "text" | "json" | { type: "text" | "json" }): Promise<unknown> {
    const hit = this.store.get(key);
    if (!hit) return null;
    const t = typeof type === "object" ? type.type : type;
    return t === "json" ? JSON.parse(hit.value) : hit.value;
  }

  async put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void> {
    this.store.set(key, { value, ttl: opts?.expirationTtl });
    this.puts.push({ key, ttl: opts?.expirationTtl });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

export function makeEnv(overrides: Partial<Record<keyof Env, unknown>> = {}): Env & { CACHE: MemoryKV } {
  return {
    CACHE: new MemoryKV(),
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ADMIN_GROUPS: "",
    ADMIN_EMAILS: "",
    READ_GROUPS: "",
    READ_EMAILS: "",
    ...overrides,
  } as unknown as Env & { CACHE: MemoryKV };
}

export type IdentityResponder = (req: Request) => Response | Promise<Response>;

/**
 * Global fetch stub: serves the JWKS for `https://<team>/cdn-cgi/access/certs` and delegates
 * get-identity to `identity` (default: 200 with no groups). Records every request.
 */
export function makeFetchStub(jwks: JWK[], identity?: IdentityResponder) {
  const calls: Request[] = [];
  const fn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input instanceof URL ? input.href : input, init);
    calls.push(req);
    const url = new URL(req.url);
    if (url.pathname === "/cdn-cgi/access/certs") {
      return Response.json({ keys: jwks });
    }
    if (url.pathname === "/cdn-cgi/access/get-identity") {
      return identity ? identity(req) : Response.json({ email: "alice@example.com", groups: [] });
    }
    return new Response("not found", { status: 404 });
  };
  return { fn, calls };
}
