import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IDENTITY_TTL_SECONDS,
  extractGroups,
  getIdentity,
  getIdentityGroups,
  identityCacheKey,
} from "../../src/worker/auth/identity";
import { TEAM, makeEnv, makeFetchStub } from "./helpers";

const TOKEN = "header.payload.signature";

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("extractGroups", () => {
  it("handles string arrays", () => {
    expect(extractGroups(["admins", " readers ", "", "admins"])).toEqual(["admins", "readers"]);
  });

  it("collects id, name and email from objects", () => {
    expect(
      extractGroups([
        { id: "11111111-aaaa", name: "Platform Admins", email: "admins@example.com" },
        { id: "22222222-bbbb", name: "Readers" },
        { email: "only-email@example.com" },
        { id: 42, name: null },
      ]),
    ).toEqual([
      "11111111-aaaa",
      "Platform Admins",
      "admins@example.com",
      "22222222-bbbb",
      "Readers",
      "only-email@example.com",
    ]);
  });

  it("handles mixed arrays and non-arrays", () => {
    expect(extractGroups(["a", { id: "b" }, null, 3])).toEqual(["a", "b"]);
    expect(extractGroups(undefined)).toEqual([]);
    expect(extractGroups("admins")).toEqual([]);
    expect(extractGroups({ id: "x" })).toEqual([]);
  });
});

describe("getIdentity", () => {
  it("calls get-identity with the JWT as CF_Authorization cookie and caches the result", async () => {
    const stub = makeFetchStub([], () =>
      Response.json({
        email: "alice@example.com",
        name: "Alice",
        groups: [{ id: "g-1", name: "Admins", email: "admins@example.com" }],
      }),
    );
    vi.stubGlobal("fetch", stub.fn);
    const env = makeEnv({ ACCESS_TEAM_DOMAIN: `https://${TEAM}/` });

    const info = await getIdentity(TOKEN, env, "Alice@example.com");
    expect(info).toEqual({ name: "Alice", groups: ["g-1", "Admins", "admins@example.com"] });

    expect(stub.calls).toHaveLength(1);
    const req = stub.calls[0]!;
    expect(req.url).toBe(`https://${TEAM}/cdn-cgi/access/get-identity`);
    expect(req.headers.get("cookie")).toBe(`CF_Authorization=${TOKEN}`);

    const key = await identityCacheKey(TOKEN);
    expect(key).toMatch(/^identity:v1:[0-9a-f]{64}$/);
    expect(key).not.toContain(TOKEN);
    expect(env.CACHE.puts).toEqual([{ key, ttl: IDENTITY_TTL_SECONDS }]);
    expect(IDENTITY_TTL_SECONDS).toBe(300);

    // Second call is served from KV.
    expect(await getIdentityGroups(TOKEN, env)).toEqual(["g-1", "Admins", "admins@example.com"]);
    expect(stub.calls).toHaveLength(1);
  });

  it("uses a different cache entry per token", async () => {
    const stub = makeFetchStub([], () => Response.json({ groups: ["x"] }));
    vi.stubGlobal("fetch", stub.fn);
    const env = makeEnv();
    await getIdentity("token-a", env);
    await getIdentity("token-b", env);
    expect(stub.calls).toHaveLength(2);
    expect(env.CACHE.store.size).toBe(2);
  });

  it("accepts string group arrays", async () => {
    vi.stubGlobal("fetch", makeFetchStub([], () => Response.json({ groups: ["okta-admins"] })).fn);
    expect(await getIdentityGroups(TOKEN, makeEnv())).toEqual(["okta-admins"]);
  });

  it("returns [] when there are no groups", async () => {
    vi.stubGlobal("fetch", makeFetchStub([], () => Response.json({ email: "a@x.com" })).fn);
    expect(await getIdentityGroups(TOKEN, makeEnv())).toEqual([]);
  });

  it.each([
    ["HTTP 500", () => new Response("boom", { status: 500 })],
    ["redirect to login", () => new Response(null, { status: 302, headers: { location: "https://x/login" } })],
    ["non-JSON body", () => new Response("<html>", { status: 200 })],
    ["JSON null", () => Response.json(null)],
    [
      "network error",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("falls back to [] on %s without caching or throwing", async (_n, responder) => {
    vi.stubGlobal("fetch", makeFetchStub([], responder).fn);
    const env = makeEnv();
    await expect(getIdentity(TOKEN, env)).resolves.toEqual({ groups: [] });
    expect(env.CACHE.puts).toHaveLength(0);
    expect(console.warn).toHaveBeenCalled();
  });

  it("discards an identity whose email does not match the token", async () => {
    vi.stubGlobal(
      "fetch",
      makeFetchStub([], () => Response.json({ email: "mallory@example.com", groups: ["admins"] })).fn,
    );
    expect(await getIdentityGroups(TOKEN, makeEnv(), "alice@example.com")).toEqual([]);
  });

  it("still works when KV errors", async () => {
    vi.stubGlobal("fetch", makeFetchStub([], () => Response.json({ groups: ["g"] })).fn);
    const env = makeEnv();
    env.CACHE.get = async () => {
      throw new Error("kv down");
    };
    env.CACHE.put = async () => {
      throw new Error("kv down");
    };
    expect(await getIdentityGroups(TOKEN, env)).toEqual(["g"]);
  });

  it("returns [] when the team domain is misconfigured", async () => {
    const stub = makeFetchStub([]);
    vi.stubGlobal("fetch", stub.fn);
    expect(await getIdentityGroups(TOKEN, makeEnv({ ACCESS_TEAM_DOMAIN: "" }))).toEqual([]);
    expect(stub.calls).toHaveLength(0);
  });
});
