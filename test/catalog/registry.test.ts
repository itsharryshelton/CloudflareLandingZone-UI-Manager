import { describe, expect, it } from "vitest";
import { listModuleVersions, listRegistryModules, mapLimit, RegistryError } from "../../src/worker/catalog/registry";
import { jsonResponse } from "./helpers";

// Recorded shapes from the Registry API docs (List Modules / List Available Versions).
function listModule(name: string, provider = "cloudflare", description = `desc ${name}`, ns = "CloudflareLandingZone") {
  return {
    id: `${ns}/${name}/${provider}/1.0.0`,
    owner: "",
    namespace: ns,
    name,
    version: "1.0.0",
    provider,
    description,
    source: `https://github.com/CloudflareLandingZone/terraform-${provider}-${name}`,
    published_at: "2026-01-01T00:00:00.000000Z",
    downloads: 10,
    verified: false,
  };
}

function versionsBody(name: string, versions: string[]) {
  return {
    modules: [
      {
        source: `CloudflareLandingZone/${name}/cloudflare`,
        versions: versions.map((version) => ({
          version,
          submodules: [],
          root: { dependencies: [], providers: [{ name: "cloudflare", version: "~> 5.0" }] },
        })),
      },
      // Later entries are dependencies and must be ignored.
      { source: "other/dep/cloudflare", versions: [{ version: "99.0.0", submodules: [], root: { dependencies: [], providers: [] } }] },
    ],
  };
}

type Route = (url: URL) => Response | undefined;

function fakeFetch(routes: Route[]) {
  const calls: string[] = [];
  const fn = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    calls.push(url.pathname + url.search);
    for (const r of routes) {
      const res = r(url);
      if (res) return res;
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fn, calls };
}

describe("listRegistryModules", () => {
  it("follows next_url pagination, filters provider and lz- prefix, and attaches sorted versions", async () => {
    const { fn, calls } = fakeFetch([
      (u) =>
        u.pathname === "/v1/modules/CloudflareLandingZone" && !u.searchParams.has("offset")
          ? jsonResponse({
              meta: { limit: 100, current_offset: 0, next_offset: 100, next_url: "/v1/modules/CloudflareLandingZone?limit=100&offset=100" },
              modules: [listModule("lz-dns-records"), listModule("lz-tunnel", "aws"), listModule("other-thing")],
            })
          : undefined,
      (u) =>
        u.pathname === "/v1/modules/CloudflareLandingZone" && u.searchParams.get("offset") === "100"
          ? jsonResponse({
              meta: { limit: 100, current_offset: 100, prev_offset: 0 },
              modules: [listModule("lz-tunnel", "cloudflare", ""), listModule("lz-dns-records")],
            })
          : undefined,
      (u) => (u.pathname.endsWith("/lz-dns-records/cloudflare/versions") ? jsonResponse(versionsBody("lz-dns-records", ["1.0.0", "1.2.0", "1.10.0", "v1.1.0", "2.0.0-beta1"])) : undefined),
      (u) => (u.pathname.endsWith("/lz-tunnel/cloudflare/versions") ? jsonResponse(versionsBody("lz-tunnel", ["2.0.0", "2.0.1"])) : undefined),
    ]);

    const mods = await listRegistryModules("CloudflareLandingZone", "cloudflare", fn);

    expect(mods).toEqual([
      {
        module: "dns-records",
        repo: "terraform-cloudflare-lz-dns-records",
        registryAddress: "CloudflareLandingZone/lz-dns-records/cloudflare",
        description: "desc lz-dns-records",
        latest: "1.10.0",
        versions: ["1.10.0", "1.2.0", "1.1.0", "1.0.0"],
      },
      {
        module: "tunnel",
        repo: "terraform-cloudflare-lz-tunnel",
        registryAddress: "CloudflareLandingZone/lz-tunnel/cloudflare",
        description: null,
        latest: "2.0.1",
        versions: ["2.0.1", "2.0.0"],
      },
    ]);
    expect(calls[0]).toBe("/v1/modules/CloudflareLandingZone?limit=100");
    expect(calls[1]).toBe("/v1/modules/CloudflareLandingZone?limit=100&offset=100");
    expect(calls).toHaveLength(4);
  });

  it("falls back to next_offset when next_url is absent, and ignores off-origin next_url", async () => {
    const { fn, calls } = fakeFetch([
      (u) =>
        u.pathname === "/v1/modules/ns" && !u.searchParams.has("offset")
          ? jsonResponse({ meta: { limit: 100, current_offset: 0, next_offset: 100, next_url: "https://evil.example/v1/x" }, modules: [listModule("lz-a", "cloudflare", "a", "ns")] })
          : undefined,
      (u) =>
        u.pathname === "/v1/modules/ns" && u.searchParams.get("offset") === "100"
          ? jsonResponse({ meta: { limit: 100, current_offset: 100, next_offset: 200 }, modules: [listModule("lz-b", "cloudflare", "b", "ns")] })
          : undefined,
      (u) => (u.pathname === "/v1/modules/ns" && u.searchParams.get("offset") === "200" ? jsonResponse({ meta: { limit: 100, current_offset: 200 }, modules: [] }) : undefined),
      (u) => (u.pathname.endsWith("/versions") ? jsonResponse({ modules: [{ source: "x", versions: [{ version: "1.0.0" }] }] }) : undefined),
    ]);
    const mods = await listRegistryModules("ns", "cloudflare", fn);
    expect(mods.map((m) => m.module)).toEqual(["a", "b"]);
    expect(calls.filter((c) => !c.includes("/versions"))).toEqual([
      "/v1/modules/ns?limit=100",
      "/v1/modules/ns?limit=100&offset=100",
      "/v1/modules/ns?limit=100&offset=200",
    ]);
    expect(calls.some((c) => c.includes("evil"))).toBe(false);
  });

  it("throws RegistryError on a non-2xx response", async () => {
    const { fn } = fakeFetch([() => new Response("busy", { status: 503 })]);
    await expect(listRegistryModules("ns", "cloudflare", fn)).rejects.toBeInstanceOf(RegistryError);
  });

  it("limits concurrent version requests to 6", async () => {
    const names = Array.from({ length: 15 }, (_, i) => `lz-m${String(i).padStart(2, "0")}`);
    let inFlight = 0;
    let peak = 0;
    const fn = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/modules/ns") {
        return jsonResponse({ meta: { limit: 100, current_offset: 0 }, modules: names.map((n) => listModule(n, "cloudflare", n, "ns")) });
      }
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return jsonResponse({ modules: [{ source: "x", versions: [{ version: "0.1.0" }] }] });
    }) as typeof fetch;
    const mods = await listRegistryModules("ns", "cloudflare", fn);
    expect(mods).toHaveLength(15);
    expect(peak).toBeLessThanOrEqual(6);
    expect(peak).toBeGreaterThan(1);
  });
});

describe("listModuleVersions", () => {
  it("returns an empty list when the module has no versions", async () => {
    const { fn } = fakeFetch([() => jsonResponse({ modules: [] })]);
    expect(await listModuleVersions("ns", "lz-x", "cloudflare", fn)).toEqual([]);
  });
});

describe("mapLimit", () => {
  it("preserves order", async () => {
    const out = await mapLimit([3, 1, 2], 2, async (n) => {
      await new Promise((r) => setTimeout(r, n));
      return n * 10;
    });
    expect(out).toEqual([30, 10, 20]);
  });
});
