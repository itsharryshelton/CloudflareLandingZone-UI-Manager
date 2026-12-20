import { describe, expect, it, beforeAll } from "vitest";
import { decodeProtectedHeader, exportPKCS8, generateKeyPair, jwtVerify } from "jose";
import { createAppJwt, getInstallationToken, installationTokenCacheKey } from "../../src/worker/github/app-auth";
import { memoryKv, mockFetch } from "./mock-fetch";

let pkcs8: string;
let publicKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  pkcs8 = await exportPKCS8(pair.privateKey);
  publicKey = pair.publicKey;
});

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);

describe("createAppJwt", () => {
  it("signs RS256 with iss, iat-60s, exp+9min", async () => {
    const jwt = await createAppJwt("12345", pkcs8, NOW);
    expect(decodeProtectedHeader(jwt)).toEqual({ alg: "RS256", typ: "JWT" });
    const { payload } = await jwtVerify(jwt, publicKey, {
      algorithms: ["RS256"],
      issuer: "12345",
      currentDate: new Date(NOW),
    });
    const nowSec = NOW / 1000;
    expect(payload.iat).toBe(nowSec - 60);
    expect(payload.exp).toBe(nowSec + 540);
    expect(payload.iss).toBe("12345");
  });

  it("accepts a PEM with escaped newlines", async () => {
    const escaped = pkcs8.trim().replace(/\n/g, "\\n");
    const jwt = await createAppJwt("1", escaped, NOW);
    await expect(jwtVerify(jwt, publicKey, { currentDate: new Date(NOW) })).resolves.toBeTruthy();
  });

  it("rejects PKCS#1 keys with the openssl conversion command", async () => {
    const pkcs1 = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\n";
    await expect(createAppJwt("1", pkcs1, NOW)).rejects.toThrow(
      "openssl pkcs8 -topk8 -nocrypt -in key.pem -out key.pkcs8.pem",
    );
  });

  it("does not echo key material when import fails", async () => {
    const bad = "-----BEGIN PRIVATE KEY-----\nU0VDUkVUS0VZTUFURVJJQUw=\n-----END PRIVATE KEY-----";
    const err = await createAppJwt("1", bad, NOW).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("U0VDUkVU");
  });
});

describe("getInstallationToken", () => {
  const env = () => ({
    GITHUB_APP_ID: "42",
    GITHUB_APP_PRIVATE_KEY: pkcs8,
    GITHUB_INSTALLATION_ID: "777",
    GITHUB_REPO: "cflz-management",
  });

  function tokenServer(expiresInMs: number, clock: { now: number }) {
    const m = mockFetch();
    let n = 0;
    m.on("POST", "/app/installations/777/access_tokens", () => ({
      status: 201,
      json: { token: `ghs_token${++n}`, expires_at: new Date(clock.now + expiresInMs).toISOString() },
    }));
    return m;
  }

  it("requests the scoped token with an App JWT and the right body", async () => {
    const clock = { now: NOW };
    const m = tokenServer(3600_000, clock);
    const { kv } = memoryKv();
    const tok = await getInstallationToken(env(), kv, "write", { fetch: m.fetch, now: () => clock.now });
    expect(tok).toBe("ghs_token1");
    const call = m.calls[0]!;
    expect(call.body).toEqual({
      repositories: ["cflz-management"],
      permissions: { contents: "write", pull_requests: "write", metadata: "read" },
    });
    const jwt = call.headers.authorization!.replace(/^Bearer /, "");
    const { payload } = await jwtVerify(jwt, publicKey, { currentDate: new Date(NOW), issuer: "42" });
    expect(payload.iss).toBe("42");
    expect(call.headers["x-github-api-version"]).toBe("2022-11-28");
    expect(call.headers["user-agent"]).toBe("cflz-ui-manager");
  });

  it("uses read permissions for the read scope and caches each scope separately", async () => {
    const clock = { now: NOW };
    const m = tokenServer(3600_000, clock);
    const { kv, store } = memoryKv();
    const opts = { fetch: m.fetch, now: () => clock.now };
    const r = await getInstallationToken(env(), kv, "read", opts);
    const w = await getInstallationToken(env(), kv, "write", opts);
    expect(r).not.toBe(w);
    expect(m.calls[0]!.body).toMatchObject({ permissions: { contents: "read", metadata: "read" } });
    expect(store.size).toBe(2);
    // Cached for (1h - 5min).
    expect(store.get(installationTokenCacheKey(env(), "read"))!.ttl).toBe(55 * 60);
  });

  it("serves from cache, then refreshes within 5 minutes of expiry", async () => {
    const clock = { now: NOW };
    const m = tokenServer(3600_000, clock);
    const { kv } = memoryKv();
    const opts = { fetch: m.fetch, now: () => clock.now };

    expect(await getInstallationToken(env(), kv, "read", opts)).toBe("ghs_token1");
    clock.now = NOW + 54 * 60_000; // 6 min before expiry: still cached
    expect(await getInstallationToken(env(), kv, "read", opts)).toBe("ghs_token1");
    expect(m.calls).toHaveLength(1);

    clock.now = NOW + 56 * 60_000; // 4 min before expiry: refresh (KV TTL may not have fired yet)
    expect(await getInstallationToken(env(), kv, "read", opts)).toBe("ghs_token2");
    expect(m.calls).toHaveLength(2);
  });

  it("does not cache a token that is already too close to expiry", async () => {
    const clock = { now: NOW };
    const m = tokenServer(5 * 60_000 + 30_000, clock);
    const { kv, store } = memoryKv();
    await getInstallationToken(env(), kv, "read", { fetch: m.fetch, now: () => clock.now });
    expect(store.size).toBe(0);
  });

  it("surfaces GitHub errors without the JWT", async () => {
    const m = mockFetch().on("POST", /access_tokens/, { status: 401, json: { message: "Bad credentials" } });
    const { kv } = memoryKv();
    const err = await getInstallationToken(env(), kv, "read", { fetch: m.fetch, now: () => NOW }).catch((e) => e);
    expect(err.status).toBe(401);
    expect(err.message).toContain("Bad credentials");
    expect(err.message).not.toMatch(/eyJ/);
  });
});
