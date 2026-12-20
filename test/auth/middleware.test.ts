import { Hono } from "hono";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiError, Me } from "../../src/shared/api";
import { CSRF_HEADER } from "../../src/shared/api";
import { clearJwksCache } from "../../src/worker/auth/access";
import { csrfGuard, isLocalDevRequest, requireAccess, requireAdmin } from "../../src/worker/auth/middleware";
import type { AppEnv } from "../../src/worker/hono-env";
import { TEAM, makeEnv, makeFetchStub, makeKeys, signToken, type Keys, type IdentityResponder } from "./helpers";

let keys: Keys;
let stub: ReturnType<typeof makeFetchStub>;

const PROD = "https://cflz.example.com";

function makeApp() {
  const app = new Hono<AppEnv>();
  app.use("/api/*", requireAccess());
  app.get("/api/me", (c) => c.json(c.var.user));
  app.post("/api/admin", requireAdmin(), (c) => c.json({ ok: true }));
  return app;
}

function useIdentity(responder?: IdentityResponder) {
  stub = makeFetchStub([keys.jwk], responder);
  vi.stubGlobal("fetch", stub.fn);
}

beforeAll(async () => {
  keys = await makeKeys();
});

beforeEach(() => {
  clearJwksCache();
  useIdentity();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function body(res: Response) {
  return (await res.json()) as ApiError & Me;
}

describe("requireAccess", () => {
  it("401 without the Access header", async () => {
    const res = await makeApp().request(`${PROD}/api/me`, {}, makeEnv());
    expect(res.status).toBe(401);
    expect(await body(res)).toMatchObject({ code: "unauthenticated" });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("ignores a valid token in the CF_Authorization cookie", async () => {
    const token = await signToken(keys.privateKey);
    const res = await makeApp().request(
      `${PROD}/api/me`,
      { headers: { cookie: `CF_Authorization=${token}` } },
      makeEnv(),
    );
    expect(res.status).toBe(401);
  });

  it("401 for an invalid token", async () => {
    const token = await signToken(keys.privateKey, { aud: "other" });
    const res = await makeApp().request(
      `${PROD}/api/me`,
      { headers: { "Cf-Access-Jwt-Assertion": token } },
      makeEnv(),
    );
    expect(res.status).toBe(401);
    expect(await body(res)).toMatchObject({ code: "unauthenticated" });
  });

  it("403 for a service token without email", async () => {
    const token = await signToken(keys.privateKey, { email: null });
    const res = await makeApp().request(
      `${PROD}/api/me`,
      { headers: { "Cf-Access-Jwt-Assertion": token } },
      makeEnv(),
    );
    expect(res.status).toBe(403);
    expect(await body(res)).toMatchObject({ code: "forbidden" });
  });

  it("sets the user with groups and name from get-identity", async () => {
    useIdentity(() =>
      Response.json({ email: "alice@example.com", name: "Alice", groups: [{ id: "admins-id", name: "Admins" }] }),
    );
    const token = await signToken(keys.privateKey);
    const res = await makeApp().request(
      `${PROD}/api/me`,
      { headers: { "Cf-Access-Jwt-Assertion": token } },
      makeEnv({ ADMIN_GROUPS: "admins-id" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      email: "alice@example.com",
      name: "Alice",
      role: "admin",
      groups: ["admins-id", "Admins"],
    });
    const identityCall = stub.calls.find((r) => r.url.endsWith("/get-identity"));
    expect(identityCall?.headers.get("cookie")).toBe(`CF_Authorization=${token}`);
  });

  it("403 when the user has no role", async () => {
    const token = await signToken(keys.privateKey);
    const res = await makeApp().request(
      `${PROD}/api/me`,
      { headers: { "Cf-Access-Jwt-Assertion": token } },
      makeEnv({ READ_GROUPS: "readers" }),
    );
    expect(res.status).toBe(403);
    expect(await body(res)).toMatchObject({ code: "forbidden" });
  });

  it("falls back to email lists when get-identity fails", async () => {
    useIdentity(() => new Response("boom", { status: 500 }));
    const token = await signToken(keys.privateKey);
    const env = makeEnv({ READ_GROUPS: "readers", READ_EMAILS: "alice@example.com" });
    const res = await makeApp().request(
      `${PROD}/api/me`,
      { headers: { "Cf-Access-Jwt-Assertion": token } },
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ role: "reader", groups: [] });
  });
});

describe("dev bypass", () => {
  it.each(["http://localhost:5173", "http://127.0.0.1:8787"])("honoured on %s", async (origin) => {
    const res = await makeApp().request(
      `${origin}/api/me`,
      {},
      makeEnv({ DEV_AUTH_EMAIL: "dev@example.com", ADMIN_EMAILS: "dev@example.com" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: "dev@example.com", role: "admin", groups: [] });
    expect(stub.calls).toHaveLength(0);
  });

  it("resolves the role normally (reader)", async () => {
    const res = await makeApp().request(
      "http://localhost/api/me",
      {},
      makeEnv({ DEV_AUTH_EMAIL: "dev@example.com", ADMIN_EMAILS: "boss@example.com" }),
    );
    expect(await res.json()).toMatchObject({ role: "reader" });
  });

  it("gives admin when no role resolves and ADMIN_EMAILS is empty", async () => {
    const res = await makeApp().request(
      "http://localhost/api/me",
      {},
      makeEnv({ DEV_AUTH_EMAIL: "dev@example.com", READ_EMAILS: "someone@example.com" }),
    );
    expect(await res.json()).toMatchObject({ role: "admin" });
  });

  it("403 when no role resolves and ADMIN_EMAILS is set", async () => {
    const res = await makeApp().request(
      "http://localhost/api/me",
      {},
      makeEnv({
        DEV_AUTH_EMAIL: "dev@example.com",
        READ_EMAILS: "someone@example.com",
        ADMIN_EMAILS: "boss@example.com",
      }),
    );
    expect(res.status).toBe(403);
  });

  it.each([
    PROD,
    "http://localhost.evil.com",
    "http://127.0.0.1.nip.io",
    "http://[::1]:8787",
    "http://0.0.0.0:8787",
  ])("refused on %s", async (origin) => {
    const res = await makeApp().request(
      `${origin}/api/me`,
      {},
      makeEnv({ DEV_AUTH_EMAIL: "dev@example.com", ADMIN_EMAILS: "dev@example.com" }),
    );
    expect(res.status).toBe(401);
  });

  it("a Host header of localhost on a production URL does not enable it", async () => {
    const res = await makeApp().request(
      `${PROD}/api/me`,
      { headers: { host: "localhost" } },
      makeEnv({ DEV_AUTH_EMAIL: "dev@example.com" }),
    );
    expect(res.status).toBe(401);
  });

  it("isLocalDevRequest", () => {
    expect(isLocalDevRequest("http://localhost/x")).toBe(true);
    expect(isLocalDevRequest("http://127.0.0.1/x")).toBe(true);
    expect(isLocalDevRequest(`https://${TEAM}/`)).toBe(false);
    expect(isLocalDevRequest("not a url")).toBe(false);
  });
});

describe("requireAdmin", () => {
  async function post(env: ReturnType<typeof makeEnv>) {
    const token = await signToken(keys.privateKey);
    return makeApp().request(`${PROD}/api/admin`, { method: "POST", headers: { "Cf-Access-Jwt-Assertion": token } }, env);
  }

  it("allows admins", async () => {
    expect((await post(makeEnv({ ADMIN_EMAILS: "alice@example.com" }))).status).toBe(200);
  });

  it("403 for readers", async () => {
    const res = await post(makeEnv());
    expect(res.status).toBe(403);
    expect(await body(res)).toMatchObject({ code: "forbidden" });
  });

  it("401 when used without requireAccess", async () => {
    const app = new Hono<AppEnv>();
    app.get("/x", requireAdmin(), (c) => c.text("ok"));
    expect((await app.request(`${PROD}/x`, {}, makeEnv())).status).toBe(401);
  });
});

describe("csrfGuard", () => {
  function app() {
    const a = new Hono<AppEnv>();
    a.use("*", csrfGuard());
    a.all("/api/thing", (c) => c.json({ ok: true }));
    return a;
  }
  const good = {
    "Content-Type": "application/json",
    [CSRF_HEADER]: "1",
    Origin: PROD,
  };
  const send = (method: string, headers: Record<string, string>, url = `${PROD}/api/thing`) =>
    app().request(url, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : "{}" }, makeEnv());

  it.each(["GET", "HEAD", "OPTIONS"])("lets %s through without checks", async (m) => {
    expect((await send(m, {})).status).toBe(200);
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])("allows a well-formed %s", async (m) => {
    expect((await send(m, good)).status).toBe(200);
  });

  it("accepts a charset on the content type", async () => {
    expect((await send("POST", { ...good, "Content-Type": "application/json; charset=utf-8" })).status).toBe(200);
  });

  it("works on a local dev origin with a port", async () => {
    const o = "http://localhost:5173";
    expect((await send("POST", { ...good, Origin: o }, `${o}/api/thing`)).status).toBe(200);
  });

  it.each<[string, Record<string, string | undefined>]>([
    ["missing content type", { "Content-Type": undefined }],
    ["form content type", { "Content-Type": "application/x-www-form-urlencoded" }],
    ["text/plain", { "Content-Type": "text/plain" }],
    ["missing CSRF header", { [CSRF_HEADER]: undefined }],
    ["CSRF header not 1", { [CSRF_HEADER]: "true" }],
    ["missing Origin", { Origin: undefined }],
    ["foreign Origin", { Origin: "https://evil.example.com" }],
    ["Origin with other scheme", { Origin: "http://cflz.example.com" }],
    ["Origin with other port", { Origin: "https://cflz.example.com:8443" }],
    ["Origin null", { Origin: "null" }],
    ["Origin with trailing slash", { Origin: `${PROD}/` }],
  ])("403 for POST with %s", async (_n, patch) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...good, ...patch })) if (v !== undefined) headers[k] = v;
    const res = await send("POST", headers);
    expect(res.status).toBe(403);
    expect(await body(res)).toMatchObject({ code: "forbidden" });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});
