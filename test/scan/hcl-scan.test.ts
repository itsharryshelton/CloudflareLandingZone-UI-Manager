import { describe, expect, it } from "vitest";
import type { ModuleCall } from "../../src/shared/api";
import {
  extractModuleLayers,
  extractPins,
  findModuleBlocks,
  moduleNameFromSource,
  scanModuleCalls,
  type ScanOptions,
} from "../../src/worker/scan/hcl-scan";
import { FIXTURES_DIR, loadFixtureFiles, templateFixtureDir } from "../helpers/fake-reader";
import { join } from "node:path";

const opts: ScanOptions = { registryNamespace: "CloudflareLandingZone", registryProvider: "cloudflare" };
const edge = loadFixtureFiles(join(FIXTURES_DIR, "edge-cases"));
const scanEdge = (name: string) => scanModuleCalls(`deployment/layers/test/${name}`, edge[name]!, "test", opts);

/** Scan every deployment/layers/<layer>/*.tf directly in a layer folder, as repo-scan does. */
function scanTemplate(tag: string): ModuleCall[] {
  const files = loadFixtureFiles(templateFixtureDir(tag));
  const calls: ModuleCall[] = [];
  for (const [path, text] of Object.entries(files)) {
    const m = /^deployment\/layers\/([^/]+)\/[^/]+\.tf$/.exec(path);
    if (m) calls.push(...scanModuleCalls(path, text, m[1]!, opts));
  }
  return calls;
}

describe("moduleNameFromSource", () => {
  it("reads registry sources, namespace case-insensitive", () => {
    expect(moduleNameFromSource("CloudflareLandingZone/lz-dns-records/cloudflare", opts)).toEqual({
      module: "dns-records",
      style: "registry",
      ref: null,
    });
    expect(moduleNameFromSource("cloudflarelandingzone/lz-gateway/cloudflare", opts)?.module).toBe("gateway");
    expect(moduleNameFromSource("registry.terraform.io/CloudflareLandingZone/lz-waf/cloudflare", opts)?.module).toBe("waf");
  });

  it("reads git sources with .git, //subdir and ?ref=", () => {
    expect(moduleNameFromSource("git::https://github.com/acme/terraform-cloudflare-lz-tunnel.git?ref=v2.0.1", opts)).toEqual({
      module: "tunnel",
      style: "git",
      ref: "v2.0.1",
    });
    expect(
      moduleNameFromSource("git::ssh://git@github.com/acme/terraform-cloudflare-lz-pages-project.git//modules/core?ref=main", opts),
    ).toEqual({ module: "pages-project", style: "git", ref: "main" });
    expect(moduleNameFromSource("github.com/acme/terraform-cloudflare-lz-r2-bucket", opts)).toEqual({
      module: "r2-bucket",
      style: "git",
      ref: null,
    });
    expect(moduleNameFromSource("git@github.com:acme/terraform-cloudflare-lz-waf.git?depth=1&ref=v1.0.0", opts)?.ref).toBe(
      "v1.0.0",
    );
  });

  it("ignores local, other-namespace and other-provider sources", () => {
    expect(moduleNameFromSource("./modules/schema", opts)).toBeNull();
    expect(moduleNameFromSource("../terraform-cloudflare-lz-dns-records", opts)).toBeNull();
    expect(moduleNameFromSource("terraform-aws-modules/vpc/aws", opts)).toBeNull();
    expect(moduleNameFromSource("SomeoneElse/lz-dns-records/cloudflare", opts)).toBeNull();
    expect(moduleNameFromSource("CloudflareLandingZone/lz-dns-records/aws", opts)).toBeNull();
    expect(moduleNameFromSource("CloudflareLandingZone/dns-records/cloudflare", opts)).toBeNull();
    expect(moduleNameFromSource("git::https://github.com/acme/my-terraform-cloudflare-lz-x.git", opts)).toBeNull();
  });
});

describe("scanModuleCalls: edge cases", () => {
  it("skips # // and /* */ commented blocks", () => {
    const calls = scanEdge("commented.tf");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      module: "dns-records",
      blockName: "dns",
      line: 19,
      style: "registry",
      source: "CloudflareLandingZone/lz-dns-records/cloudflare",
      version: "1.0.0",
      exact: true,
      rewritable: true,
    });
    expect(calls[0]!.reason).toBeUndefined();
  });

  it("skips heredoc bodies and braces inside strings", () => {
    const calls = scanEdge("heredoc.tf");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ module: "waf", blockName: "waf", line: 19, version: "1.2.3", rewritable: true });
  });

  it("marks constraint and missing pins as not rewritable", () => {
    const [gateway, unpinned] = scanEdge("constraint.tf");
    expect(gateway).toMatchObject({ module: "gateway", version: "~> 1.1", exact: false, rewritable: false });
    expect(gateway!.reason).toMatch(/constraint/);
    expect(unpinned).toMatchObject({ module: "r2-bucket", version: null, exact: false, rewritable: false });
    expect(unpinned!.reason).toMatch(/no version/);
  });

  it("reads git-style calls as read-only with the normalised ref", () => {
    const [tunnel, pages] = scanEdge("git-source.tf");
    expect(tunnel).toMatchObject({
      module: "tunnel",
      style: "git",
      version: "2.0.1",
      exact: true,
      rewritable: false,
      reason: "git-style sources are read-only in v1",
    });
    expect(pages).toMatchObject({ module: "pages-project", style: "git", version: "main", exact: false, rewritable: false });
  });

  it("returns every module in a file, with opener lines", () => {
    const calls = scanEdge("two-modules.tf");
    expect(calls.map((c) => [c.blockName, c.module, c.line])).toEqual([
      ["cache_rules", "cache-rules", 1],
      ["origin_rules", "origin-rules", 9],
    ]);
  });

  it("ignores local and foreign modules, and source/version inside nested blocks", () => {
    const calls = scanEdge("local-and-nested.tf");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ module: "zerotrust", line: 10, version: "1.0.0", exact: true, rewritable: true });
  });

  it("handles CRLF the same as LF", () => {
    const crlf = edge["crlf.tf"]!;
    expect(crlf).toContain("\r\n");
    const a = scanModuleCalls("x.tf", crlf, "dns", opts);
    const b = scanModuleCalls("x.tf", crlf.replace(/\r\n/g, "\n"), "dns", opts);
    expect(a).toEqual(b);
    expect(a.map((c) => [c.module, c.line, c.version])).toEqual([
      ["dns-records", 1, "1.0.0"],
      ["zone-base", 8, "1.0.0"],
    ]);
  });

  it("flags duplicate version attributes", () => {
    const text = 'module "m" {\n  source  = "CloudflareLandingZone/lz-waf/cloudflare"\n  version = "1.0.0"\n  version = "1.0.1"\n}\n';
    const [c] = scanModuleCalls("x.tf", text, "waf", opts);
    expect(c).toMatchObject({ version: null, exact: false, rewritable: false });
    expect(c!.reason).toMatch(/2 version attributes/);
  });

  it("reads a module written on one line", () => {
    const text = 'module "m" { source = "CloudflareLandingZone/lz-waf/cloudflare" }\nmodule "n" {\n  source  = "CloudflareLandingZone/lz-wan/cloudflare"\n  version = "1.0.0"\n}\n';
    const calls = scanModuleCalls("x.tf", text, "waf", opts);
    expect(calls.map((c) => [c.blockName, c.line, c.version])).toEqual([
      ["m", 1, null],
      ["n", 2, "1.0.0"],
    ]);
  });

  it("does not count a .tftest.hcl-style run block as a module", () => {
    expect(findModuleBlocks('run "x" {\n  module {\n    source = "./"\n  }\n}\n')).toEqual([]);
  });
});

describe("scanModuleCalls: real template v2.0.0", () => {
  const calls = scanTemplate("v2.0.0");

  it("finds 37 upstream calls across 24 layers, all exact registry pins", () => {
    expect(calls).toHaveLength(37);
    expect(new Set(calls.map((c) => c.layer)).size).toBe(24);
    expect(new Set(calls.map((c) => c.module)).size).toBe(37);
    expect(calls.every((c) => c.style === "registry" && c.exact && c.rewritable)).toBe(true);
  });

  it("reads the pins, including the non-1.0.0 ones", () => {
    const pins = extractPins(calls);
    expect(Object.keys(pins)).toHaveLength(37);
    expect(pins["tunnel"]).toBe("2.0.0");
    expect(pins["gateway"]).toBe("1.1.0");
    expect(Object.entries(pins).filter(([, v]) => v !== "1.0.0")).toEqual(
      expect.arrayContaining([
        ["tunnel", "2.0.0"],
        ["gateway", "1.1.0"],
      ]),
    );
    expect(Object.values(pins).filter((v) => v !== "1.0.0")).toHaveLength(2);
  });

  it("maps modules to layers", () => {
    const layers = extractModuleLayers(calls);
    expect(layers["tunnel"]).toBe("tunnels");
    expect(layers["dns-records"]).toBe("dns");
    expect(layers["zerotrust"]).toBe("zerotrust");
    expect(layers["zone-rules"]).toBe("zones");
  });

  it("reads the five rules modules in rules.tf", () => {
    const rules = calls.filter((c) => c.file === "deployment/layers/rules/rules.tf");
    expect(rules.map((c) => [c.blockName, c.module, c.line])).toEqual([
      ["cache_rules", "cache-rules", 8],
      ["transform_rules", "transform-rules", 26],
      ["origin_rules", "origin-rules", 43],
      ["redirect_rules", "redirect-rules", 62],
      ["config_rules", "config-rules", 81],
    ]);
  });

  it("skips the local schema module in zerotrust", () => {
    const zt = calls.filter((c) => c.layer === "zerotrust");
    expect(zt.map((c) => c.blockName)).toEqual(["zerotrust"]);
  });

  it("counts per layer", () => {
    const perLayer: Record<string, number> = {};
    for (const c of calls) perLayer[c.layer] = (perLayer[c.layer] ?? 0) + 1;
    expect(perLayer).toMatchObject({ rules: 5, workers: 4, gateway: 4, bulk_redirects: 2, waf: 2, zones: 2, zerotrust: 1 });
  });
});

describe("scanModuleCalls: real template v1.0.2", () => {
  it("has the same 37 pins as v2.0.0 at different lines", () => {
    const v1 = scanTemplate("v1.0.2");
    const v2 = scanTemplate("v2.0.0");
    expect(v1).toHaveLength(37);
    expect(extractPins(v1)).toEqual(extractPins(v2));
    expect(v1.find((c) => c.module === "tunnel")?.line).toBe(12);
  });
});

describe("extractPins", () => {
  it("keeps the highest exact pin and ignores constraints", () => {
    const base = { blockName: "b", layer: "l", file: "f", line: 1, style: "registry" as const, source: "s", rewritable: true };
    const pins = extractPins([
      { ...base, module: "a", version: "1.2.0", exact: true },
      { ...base, module: "a", version: "1.10.0", exact: true },
      { ...base, module: "a", version: "~> 9.0", exact: false },
      { ...base, module: "b", version: "~> 1.0", exact: false },
    ]);
    expect(pins).toEqual({ a: "1.10.0" });
  });
});
