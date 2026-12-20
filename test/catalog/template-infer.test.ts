import { describe, expect, it } from "vitest";
import type { RepoScan } from "../../src/shared/api";
import type { RepoReader } from "../../src/shared/ports";
import { inferTemplateVersion } from "../../src/worker/catalog/infer";
import { derivePins, deriveModuleLayers, readTemplateRelease } from "../../src/worker/catalog/template";
import { call, fakeReader, layer, release, scan } from "./helpers";

const opts = {} as never;

describe("readTemplateRelease", () => {
  it("scans tag v<version> and summarises pins, module layers, layers and tracked file shas", async () => {
    const refs: string[] = [];
    const fakeScan = async (_r: RepoReader, ref: string, _o: unknown): Promise<RepoScan> => {
      refs.push(ref);
      return scan({
        ref,
        calls: [
          call({ module: "dns-records", layer: "dns", version: "1.0.0" }),
          call({ module: "dns-records", layer: "zones", version: "1.2.0" }),
          call({ module: "tunnel", layer: "tunnels", version: "~> 2.0", exact: false }),
          call({ module: "waf", layer: "rules", version: "3.1.0" }),
        ],
        layers: [layer("dns"), layer("zones"), layer("rules"), layer("empty", [])],
        fileShas: {
          "deployment/layers/dns/main.tf": "a",
          ".github/workflows/ci.yml": "b",
          "README.md": "c",
          "deployment/accounts/acme/dns.tfvars": "d",
        },
      });
    };
    const rel = await readTemplateRelease(fakeReader(), "2.0.0", opts, fakeScan);
    expect(refs).toEqual(["v2.0.0"]);
    expect(rel).toEqual({
      version: "2.0.0",
      pins: { "dns-records": "1.2.0", waf: "3.1.0" },
      moduleLayers: { "dns-records": "dns", tunnel: "tunnels", waf: "rules" },
      layers: ["dns", "empty", "rules", "tunnels", "zones"],
      fileShas: { "deployment/layers/dns/main.tf": "a", ".github/workflows/ci.yml": "b" },
    });
  });

  it("normalises a v-prefixed version and rejects non-semver", async () => {
    const fakeScan = async (_r: RepoReader, ref: string): Promise<RepoScan> => scan({ ref });
    expect((await readTemplateRelease(fakeReader(), "v1.0.2", opts, fakeScan)).version).toBe("1.0.2");
    await expect(readTemplateRelease(fakeReader(), "main", opts, fakeScan)).rejects.toThrow();
  });
});

describe("derivePins / deriveModuleLayers", () => {
  it("keeps the highest exact pin and the alphabetically first layer", () => {
    const calls = [
      call({ module: "a", layer: "z", version: "1.10.0" }),
      call({ module: "a", layer: "b", version: "1.9.0" }),
    ];
    expect(derivePins(calls)).toEqual({ a: "1.10.0" });
    expect(deriveModuleLayers(calls)).toEqual({ a: "b" });
  });
});

describe("inferTemplateVersion", () => {
  const files1 = { "deployment/layers/dns/main.tf": "d1", ".github/workflows/ci.yml": "w1", "deployment/layers/rules/rules.tf": "r1" };
  const files2 = { "deployment/layers/dns/main.tf": "d2", ".github/workflows/ci.yml": "w2", "deployment/layers/rules/rules.tf": "r1" };
  const r1 = release("1.0.2", { fileShas: files1, pins: { "dns-records": "1.0.0", waf: "1.0.0" } });
  const r2 = release("2.0.0", { fileShas: files2, pins: { "dns-records": "1.1.0", waf: "1.0.0" } });

  it("picks the release whose files and pins match", () => {
    const customer = scan({
      fileShas: { ...files1, "deployment/accounts/acme/dns.tfvars": "x" },
      calls: [call({ module: "dns-records", version: "1.0.0" }), call({ module: "waf", layer: "rules", version: "1.0.0" })],
    });
    expect(inferTemplateVersion(customer, [r2, r1])).toEqual({ version: "1.0.2", confidence: 1 });
  });

  it("scores partial matches (customised file, extra customer file, bumped pin)", () => {
    const customer = scan({
      fileShas: { ...files2, "deployment/layers/dns/main.tf": "custom", ".github/workflows/own.yml": "o" },
      calls: [call({ module: "dns-records", version: "1.1.0" }), call({ module: "waf", layer: "rules", version: "1.0.1" })],
    });
    // r2: files 2 of 4 match (0.5 * 0.7 = 0.35), pins 1 of 2 (0.5 * 0.3 = 0.15) -> 0.5
    expect(inferTemplateVersion(customer, [r1, r2])).toEqual({ version: "2.0.0", confidence: 0.5 });
  });

  it("breaks ties towards the higher version", () => {
    const a = release("1.0.0", { fileShas: { ".github/x": "1" } });
    const b = release("1.1.0", { fileShas: { ".github/x": "1" } });
    const customer = scan({ fileShas: { ".github/x": "1" } });
    expect(inferTemplateVersion(customer, [b, a]).version).toBe("1.1.0");
    expect(inferTemplateVersion(customer, [a, b]).version).toBe("1.1.0");
  });

  it("returns null below 0.3 confidence and for no releases", () => {
    const customer = scan({ fileShas: { "deployment/layers/x/main.tf": "nope" } });
    const res = inferTemplateVersion(customer, [r1, r2]);
    expect(res.version).toBeNull();
    expect(res.confidence).toBeLessThan(0.3);
    expect(inferTemplateVersion(customer, [])).toEqual({ version: null, confidence: 0 });
  });
});

describe("readTemplateRelease with the real scanRepo", () => {
  it("reads a template tag through an in-memory reader", async () => {
    const { scanRepo } = await import("../../src/worker/scan/repo-scan");
    const blobs: Record<string, string> = {
      b1: 'module "dns_records" {\n  source  = "CloudflareLandingZone/lz-dns-records/cloudflare"\n  version = "1.0.0"\n}\n',
      b2: "name: ci\n",
    };
    const reader = fakeReader({
      getTree: async (ref: string) => ({
        ref,
        commitSha: "tagsha",
        treeSha: "tree",
        truncated: false,
        entries: [
          { path: "deployment/layers/dns", type: "tree", sha: "t1" },
          { path: "deployment/layers/dns/main.tf", type: "blob", sha: "b1" },
          { path: ".github/workflows/ci.yml", type: "blob", sha: "b2" },
          { path: "README.md", type: "blob", sha: "b3" },
        ],
      }),
      getBlobText: async (sha: string) => blobs[sha] ?? "",
    });
    const rel = await readTemplateRelease(
      reader,
      "2.0.0",
      { registryNamespace: "CloudflareLandingZone", registryProvider: "cloudflare" },
      scanRepo,
    );
    expect(rel).toEqual({
      version: "2.0.0",
      pins: { "dns-records": "1.0.0" },
      moduleLayers: { "dns-records": "dns" },
      layers: ["dns"],
      fileShas: { "deployment/layers/dns/main.tf": "b1", ".github/workflows/ci.yml": "b2" },
    });
  });
});
