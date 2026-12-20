import { describe, expect, it } from "vitest";
import type { Catalog, Overview, RepoScan, TemplateRelease } from "../../src/shared/api";
import type { RepoReader } from "../../src/shared/ports";
import {
  CATALOG_KEY,
  getCachedCatalog,
  getOrBuildOverview,
  loadReleases,
  MAX_FRESH_RELEASES_PER_RUN,
  OVERVIEW_KEY,
  refreshCatalog,
  releaseKey,
  SCAN_TTL_SECONDS,
  scanKey,
} from "../../src/worker/catalog/refresh";
import { call, catalog, fakeReader, jsonResponse, layer, MemoryKV, release, scan } from "./helpers";

const opts = {} as never;

/** Registry fake with one module, lz-dns-records 1.0.0 / 1.1.0. */
const registryFetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  if (url.pathname === "/v1/modules/CloudflareLandingZone") {
    return jsonResponse({
      meta: { limit: 100, current_offset: 0 },
      modules: [{ id: "CloudflareLandingZone/lz-dns-records/cloudflare/1.1.0", namespace: "CloudflareLandingZone", name: "lz-dns-records", provider: "cloudflare", version: "1.1.0", description: "DNS records" }],
    });
  }
  if (url.pathname.endsWith("/versions")) {
    return jsonResponse({ modules: [{ source: "CloudflareLandingZone/lz-dns-records/cloudflare", versions: [{ version: "1.0.0" }, { version: "1.1.0" }] }] });
  }
  return new Response("nf", { status: 404 });
}) as typeof fetch;

function templateScanFake(failOn: string[] = []) {
  const refs: string[] = [];
  const fn = async (_r: RepoReader, ref: string, _o: unknown): Promise<RepoScan> => {
    refs.push(ref);
    if (failOn.includes(ref)) throw new Error(`boom ${ref}`);
    return scan({
      ref,
      calls: [call({ module: "dns-records", layer: "dns", version: ref === "v2.0.0" ? "1.1.0" : "1.0.0" })],
      layers: [layer("dns")],
      fileShas: { ".github/workflows/ci.yml": `sha-${ref}` },
    });
  };
  return { fn, refs };
}

function deps(kv: MemoryKV, tags: string[], scanFn: ReturnType<typeof templateScanFake>["fn"]) {
  return {
    kv: kv.asKV(),
    templateReader: fakeReader({ owner: "CloudflareLandingZone", repo: "cflz-management", tags }),
    fetchFn: registryFetch,
    scanOptions: opts,
    scan: scanFn,
    namespace: "CloudflareLandingZone",
    provider: "cloudflare",
    now: () => new Date("2026-12-19T10:00:00Z"),
  };
}

describe("refreshCatalog", () => {
  it("builds and stores the catalog and caches each release forever", async () => {
    const kv = new MemoryKV();
    const t = templateScanFake();
    const cat = await refreshCatalog(deps(kv, ["1.0.2", "2.0.0", "1.0.0"], t.fn));

    expect(cat.refreshedAt).toBe("2026-12-19T10:00:00.000Z");
    expect(cat.modules.map((m) => [m.module, m.latest])).toEqual([["dns-records", "1.1.0"]]);
    expect(cat.template.versions).toEqual(["2.0.0", "1.0.2", "1.0.0"]);
    expect(cat.template.latest).toMatchObject({ version: "2.0.0", pins: { "dns-records": "1.1.0" } });
    expect(t.refs).toEqual(["v2.0.0", "v1.0.2", "v1.0.0"]);
    expect(kv.json<Catalog>(CATALOG_KEY)).toEqual(cat);
    expect(kv.json<TemplateRelease>(releaseKey("1.0.0"))?.version).toBe("1.0.0");
    expect(kv.puts.filter((p) => p.key.startsWith("template-release:")).every((p) => p.ttl === undefined)).toBe(true);
    expect(await getCachedCatalog(kv.asKV())).toEqual(cat);
  });

  it("does not re-read cached releases", async () => {
    const kv = new MemoryKV();
    kv.seed(releaseKey("2.0.0"), release("2.0.0", { pins: { x: "9.9.9" } }));
    kv.seed(releaseKey("1.0.0"), release("1.0.0"));
    const t = templateScanFake();
    const cat = await refreshCatalog(deps(kv, ["1.0.0", "1.0.2", "2.0.0"], t.fn));
    expect(t.refs).toEqual(["v1.0.2"]);
    expect(cat.template.latest.pins).toEqual({ x: "9.9.9" });
  });

  it("caps fresh reads per run, latest first, and catches up on later runs", async () => {
    const tags = Array.from({ length: 8 }, (_, i) => `1.${i}.0`);
    const kv = new MemoryKV();
    const t = templateScanFake();
    await refreshCatalog(deps(kv, tags, t.fn));
    expect(t.refs).toHaveLength(MAX_FRESH_RELEASES_PER_RUN);
    expect(t.refs[0]).toBe("v1.7.0");

    const t2 = templateScanFake();
    await refreshCatalog(deps(kv, tags, t2.fn));
    expect(t2.refs).toEqual(["v1.2.0", "v1.1.0", "v1.0.0"]);

    const t3 = templateScanFake();
    await refreshCatalog(deps(kv, tags, t3.fn));
    expect(t3.refs).toEqual([]);
  });

  it("tolerates a failing older release but not a failing latest", async () => {
    const kv = new MemoryKV();
    const ok = await refreshCatalog(deps(kv, ["2.0.0", "1.0.0"], templateScanFake(["v1.0.0"]).fn));
    expect(ok.template.latest.version).toBe("2.0.0");
    expect(kv.json(releaseKey("1.0.0"))).toBeUndefined();

    const kv2 = new MemoryKV();
    await expect(refreshCatalog(deps(kv2, ["2.0.0", "1.0.0"], templateScanFake(["v2.0.0"]).fn))).rejects.toThrow("boom v2.0.0");
    expect(kv2.json(CATALOG_KEY)).toBeUndefined();
  });

  it("fails when the template has no semver tags", async () => {
    await expect(refreshCatalog(deps(new MemoryKV(), ["latest"], templateScanFake().fn))).rejects.toThrow(/No vX.Y.Z tags/);
  });
});

describe("loadReleases", () => {
  it("returns only cached releases", async () => {
    const kv = new MemoryKV();
    kv.seed(releaseKey("1.0.0"), release("1.0.0"));
    const m = await loadReleases(kv.asKV(), ["2.0.0", "1.0.0"]);
    expect([...m.keys()]).toEqual(["1.0.0"]);
  });
});

describe("getOrBuildOverview", () => {
  const latest = release("2.0.0", { pins: { "dns-records": "1.1.0" }, moduleLayers: { "dns-records": "dns" } });
  const cat = catalog(latest, [], ["2.0.0"]);

  function setup(headSha: string) {
    const scans: string[] = [];
    const scanFn = async (_r: RepoReader, ref: string): Promise<RepoScan> => {
      scans.push(ref);
      return scan({ ref, commitSha: ref, calls: [call({ module: "dns-records", version: "1.0.0" })], layers: [layer("dns")] });
    };
    const reader = fakeReader({ headSha });
    return { scans, scanFn, reader };
  }

  function ovDeps(kv: MemoryKV, s: ReturnType<typeof setup>, c: Catalog = cat) {
    return {
      kv: kv.asKV(),
      customerReader: s.reader,
      catalog: c,
      scan: s.scanFn,
      scanOptions: opts,
      upstream: { org: "CloudflareLandingZone", templateRepo: "cflz-management" },
      now: () => new Date("2026-12-19T11:00:00Z"),
    };
  }

  it("scans at the head commit and caches scan (1 day) and overview", async () => {
    const kv = new MemoryKV();
    const s = setup("sha1");
    const o = await getOrBuildOverview(ovDeps(kv, s));
    expect(s.scans).toEqual(["sha1"]);
    expect(o.commitSha).toBe("sha1");
    expect(o.repo).toEqual({ owner: "acme", name: "cflz-acme", defaultBranch: "main", url: "https://github.com/acme/cflz-acme" });
    expect(o.modules[0]).toMatchObject({ module: "dns-records", vsTemplate: "minor" });
    expect(kv.puts.find((p) => p.key === scanKey("sha1"))?.ttl).toBe(SCAN_TTL_SECONDS);
    expect(kv.json<Overview>(OVERVIEW_KEY)).toEqual(o);
  });

  it("serves the cached overview while the head is unchanged", async () => {
    const kv = new MemoryKV();
    const s = setup("sha1");
    const first = await getOrBuildOverview(ovDeps(kv, s));
    const second = await getOrBuildOverview(ovDeps(kv, s));
    expect(s.scans).toEqual(["sha1"]);
    expect(second).toEqual(first);
  });

  it("rescans when the head moves", async () => {
    const kv = new MemoryKV();
    await getOrBuildOverview(ovDeps(kv, setup("sha1")));
    const s2 = setup("sha2");
    const o = await getOrBuildOverview(ovDeps(kv, s2));
    expect(s2.scans).toEqual(["sha2"]);
    expect(o.commitSha).toBe("sha2");
  });

  it("recomputes from the cached scan when only the catalog changed", async () => {
    const kv = new MemoryKV();
    const s = setup("sha1");
    await getOrBuildOverview(ovDeps(kv, s));
    const newer = { ...cat, refreshedAt: "2026-12-19T12:00:00.000Z" };
    const o = await getOrBuildOverview(ovDeps(kv, s, newer));
    expect(s.scans).toEqual(["sha1"]);
    expect(o.catalogRefreshedAt).toBe("2026-12-19T12:00:00.000Z");
  });
});
