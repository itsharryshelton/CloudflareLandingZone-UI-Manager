import { UnsecuredJWT, createLocalJWKSet } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AccessError,
  accessIssuer,
  clearJwksCache,
  normaliseTeamDomain,
  verifyAccessJwt,
} from "../../src/worker/auth/access";
import { AUD, TEAM, makeEnv, makeFetchStub, makeKeys, signToken, type Keys } from "./helpers";

let keys: Keys;
let other: Keys;
let stub: ReturnType<typeof makeFetchStub>;

beforeAll(async () => {
  keys = await makeKeys();
  other = await makeKeys(); // same kid, different key
});

beforeEach(() => {
  clearJwksCache();
  stub = makeFetchStub([keys.jwk]);
  vi.stubGlobal("fetch", stub.fn);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function expectAccessError(p: Promise<unknown>, code: AccessError["code"]) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AccessError);
  expect((err as AccessError).code).toBe(code);
}

describe("normaliseTeamDomain / accessIssuer", () => {
  it.each([
    ["acme.cloudflareaccess.com", "acme.cloudflareaccess.com"],
    ["https://acme.cloudflareaccess.com", "acme.cloudflareaccess.com"],
    ["https://acme.cloudflareaccess.com/", "acme.cloudflareaccess.com"],
    ["  HTTPS://Acme.CloudflareAccess.com//  ", "acme.cloudflareaccess.com"],
    ["http://acme.cloudflareaccess.com", "acme.cloudflareaccess.com"],
  ])("%j -> %j", (raw, host) => {
    expect(normaliseTeamDomain(raw)).toBe(host);
    expect(accessIssuer(raw)).toBe(`https://${host}`);
  });

  it.each(["", "   ", "https://", "acme.cloudflareaccess.com/path", "acme com", undefined])(
    "rejects %j",
    (raw) => {
      expect(() => normaliseTeamDomain(raw)).toThrow();
    },
  );
});

describe("verifyAccessJwt", () => {
  it("accepts a valid token and returns the email", async () => {
    const token = await signToken(keys.privateKey, { email: "Alice@Example.com" });
    const id = await verifyAccessJwt(token, makeEnv());
    expect(id.email).toBe("Alice@Example.com");
    expect(id.sub).toBe("user-1");
    expect(id.token).toBe(token);
    expect(stub.calls.map((r) => r.url)).toEqual([`https://${TEAM}/cdn-cgi/access/certs`]);
  });

  it("caches the remote JWKS per team domain", async () => {
    const env = makeEnv();
    await verifyAccessJwt(await signToken(keys.privateKey), env);
    await verifyAccessJwt(await signToken(keys.privateKey), env);
    expect(stub.calls.filter((r) => r.url.endsWith("/certs"))).toHaveLength(1);
  });

  it("rejects a missing token", async () => {
    await expectAccessError(verifyAccessJwt(undefined, makeEnv()), "unauthenticated");
    await expectAccessError(verifyAccessJwt("", makeEnv()), "unauthenticated");
  });

  it("rejects garbage", async () => {
    await expectAccessError(verifyAccessJwt("not.a.jwt", makeEnv()), "unauthenticated");
  });

  it("rejects the wrong audience", async () => {
    const token = await signToken(keys.privateKey, { aud: "someone-else" });
    await expectAccessError(verifyAccessJwt(token, makeEnv()), "unauthenticated");
  });

  it("accepts an aud array containing ours", async () => {
    const token = await signToken(keys.privateKey, { aud: ["x", AUD] });
    await expect(verifyAccessJwt(token, makeEnv())).resolves.toMatchObject({ email: "alice@example.com" });
  });

  it("rejects the wrong issuer", async () => {
    const token = await signToken(keys.privateKey, { iss: "https://evil.cloudflareaccess.com" });
    await expectAccessError(verifyAccessJwt(token, makeEnv()), "unauthenticated");
  });

  it("rejects an issuer with a trailing slash", async () => {
    const token = await signToken(keys.privateKey, { iss: `https://${TEAM}/` });
    await expectAccessError(verifyAccessJwt(token, makeEnv()), "unauthenticated");
  });

  it("normalises a team domain configured with scheme and trailing slash", async () => {
    const env = makeEnv({ ACCESS_TEAM_DOMAIN: `https://${TEAM.toUpperCase()}/` });
    const token = await signToken(keys.privateKey);
    await expect(verifyAccessJwt(token, env)).resolves.toMatchObject({ email: "alice@example.com" });
    expect(stub.calls[0]?.url).toBe(`https://${TEAM}/cdn-cgi/access/certs`);
  });

  it("rejects an expired token", async () => {
    const token = await signToken(keys.privateKey, { expIn: -60 });
    await expectAccessError(verifyAccessJwt(token, makeEnv()), "unauthenticated");
  });

  it("rejects a token signed by another key", async () => {
    const token = await signToken(other.privateKey);
    await expectAccessError(verifyAccessJwt(token, makeEnv()), "unauthenticated");
  });

  it("rejects an unsigned (alg none) token", async () => {
    const token = new UnsecuredJWT({ email: "alice@example.com" })
      .setIssuer(`https://${TEAM}`)
      .setAudience(AUD)
      .setExpirationTime("1h")
      .encode();
    await expectAccessError(verifyAccessJwt(token, makeEnv()), "unauthenticated");
  });

  it("rejects a token without an email (service token) as forbidden", async () => {
    const token = await signToken(keys.privateKey, { email: null, sub: "", extra: { common_name: "svc.access" } });
    await expectAccessError(verifyAccessJwt(token, makeEnv()), "forbidden");
  });

  it("rejects a blank email as forbidden", async () => {
    const token = await signToken(keys.privateKey, { email: "  " });
    await expectAccessError(verifyAccessJwt(token, makeEnv()), "forbidden");
  });

  it("fails closed when ACCESS_AUD or ACCESS_TEAM_DOMAIN is empty", async () => {
    const token = await signToken(keys.privateKey);
    await expectAccessError(verifyAccessJwt(token, makeEnv({ ACCESS_AUD: "" })), "unauthenticated");
    await expectAccessError(verifyAccessJwt(token, makeEnv({ ACCESS_TEAM_DOMAIN: "" })), "unauthenticated");
    expect(stub.calls).toHaveLength(0);
  });

  it("fails closed when the JWKS endpoint is down", async () => {
    vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
    const token = await signToken(keys.privateKey);
    await expectAccessError(verifyAccessJwt(token, makeEnv()), "unauthenticated");
  });

  it("accepts an injected key getter", async () => {
    const local = createLocalJWKSet({ keys: [keys.jwk] });
    const getJwks = vi.fn(() => local);
    const token = await signToken(keys.privateKey);
    await expect(verifyAccessJwt(token, makeEnv(), { getJwks })).resolves.toMatchObject({
      email: "alice@example.com",
    });
    expect(getJwks).toHaveBeenCalledWith(TEAM);
    expect(stub.calls).toHaveLength(0);
  });
});
