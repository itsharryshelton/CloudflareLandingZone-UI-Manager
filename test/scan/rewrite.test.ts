import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ModuleCall } from "../../src/shared/api";
import { scanModuleCalls, type ScanOptions } from "../../src/worker/scan/hcl-scan";
import { applyUpdates, rewriteModuleVersion } from "../../src/worker/scan/rewrite";
import { FIXTURES_DIR, loadFixtureFiles, templateFixtureDir } from "../helpers/fake-reader";

const opts: ScanOptions = { registryNamespace: "CloudflareLandingZone", registryProvider: "cloudflare" };
const edge = loadFixtureFiles(join(FIXTURES_DIR, "edge-cases"));
const v2 = loadFixtureFiles(templateFixtureDir("v2.0.0"));

describe("rewriteModuleVersion", () => {
  it("changes only the version value of the named block, keeping alignment (LF)", () => {
    const text = edge["two-modules.tf"]!;
    const out = rewriteModuleVersion(text, { blockName: "cache_rules", line: 1 }, "1.0.1");
    expect(out).toBe(
      [
        'module "cache_rules" {',
        '  source   = "CloudflareLandingZone/lz-cache-rules/cloudflare"',
        '  version  = "1.0.1"',
        "  for_each = local.cache_policies",
        "",
        "  zone_id = each.value.zone_id",
        "}",
        "",
        'module "origin_rules" {',
        '  source  = "CloudflareLandingZone/lz-origin-rules/cloudflare"',
        '  version = "1.0.0"',
        "",
        "  for_each = local.origin_policies",
        "  zone_id  = each.value.zone_id",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("touches only the second block when asked", () => {
    const text = edge["two-modules.tf"]!;
    const out = rewriteModuleVersion(text, { blockName: "origin_rules", line: 9 }, "1.2.0");
    expect(out).toBe(text.replace('  version = "1.0.0"', '  version = "1.2.0"'));
    expect(out.split("\n").filter((l, i) => l !== text.split("\n")[i])).toEqual(['  version = "1.2.0"']);
  });

  it("keeps CRLF line endings byte-for-byte", () => {
    const text = edge["crlf.tf"]!;
    const out = rewriteModuleVersion(text, { blockName: "zones", line: 8 }, "1.1.0");
    expect(out).toBe(
      'module "dns" {\r\n  source  = "CloudflareLandingZone/lz-dns-records/cloudflare"\r\n  version = "1.0.0"\r\n\r\n  zones = var.zones\r\n}\r\n\r\n' +
        'module "zones" {\r\n  source  = "CloudflareLandingZone/lz-zone-base/cloudflare"\r\n  version = "1.1.0"\r\n}\r\n',
    );
  });

  it("keeps mixed line endings and a trailing comment", () => {
    const text = 'module "m" {\r\n  source  = "CloudflareLandingZone/lz-waf/cloudflare"\n  version = "1.0.0" # pinned\r\n}';
    expect(rewriteModuleVersion(text, { blockName: "m", line: 1 }, "2.0.0")).toBe(
      'module "m" {\r\n  source  = "CloudflareLandingZone/lz-waf/cloudflare"\n  version = "2.0.0" # pinned\r\n}',
    );
  });

  it("ignores commented and nested version lines", () => {
    const text = edge["commented.tf"]!;
    const out = rewriteModuleVersion(text, { blockName: "dns", line: 19 }, "1.0.5");
    expect(out).toBe(text.replace('  version = "1.0.0"', '  version = "1.0.5"'));
    expect(out).toContain('#   version = "0.9.0"');

    const nested = edge["local-and-nested.tf"]!;
    const out2 = rewriteModuleVersion(nested, { blockName: "zerotrust", line: 10 }, "1.1.0");
    expect(out2).toBe(nested.replace('  version = "1.0.0"', '  version = "1.1.0"'));
    expect(out2).toContain('    version = "3.0.0"');
    expect(out2).toContain('    version = "4.0.0"');
  });

  it("does not touch a version inside a heredoc", () => {
    const text = edge["heredoc.tf"]!;
    const out = rewriteModuleVersion(text, { blockName: "waf", line: 19 }, "1.3.0");
    expect(out).toBe(text.replace('  version = "1.2.3"', '  version = "1.3.0"'));
    expect(out).toContain('    version = "0.0.1"');
  });

  it("rewrites the real tunnels layer", () => {
    const path = "deployment/layers/tunnels/tunnels.tf";
    const text = v2[path]!;
    const [call] = scanModuleCalls(path, text, "tunnels", opts);
    const out = rewriteModuleVersion(text, call!, "2.0.1");
    expect(out).toBe(text.replace('  version = "2.0.0"', '  version = "2.0.1"'));
    expect(out.length).toBe(text.length);
  });

  it("throws when the block isn't at that line or has no single version", () => {
    const text = edge["two-modules.tf"]!;
    expect(() => rewriteModuleVersion(text, { blockName: "cache_rules", line: 2 }, "1.0.1")).toThrow(/not found/);
    expect(() => rewriteModuleVersion(text, { blockName: "origin_rules", line: 1 }, "1.0.1")).toThrow(/not found/);
    expect(() => rewriteModuleVersion(edge["constraint.tf"]!, { blockName: "unpinned", line: 6 }, "1.0.1")).toThrow(
      /0 version attributes/,
    );
    const dup = 'module "m" {\n  source  = "x"\n  version = "1.0.0"\n  version = "1.0.0"\n}\n';
    expect(() => rewriteModuleVersion(dup, { blockName: "m", line: 1 }, "1.0.1")).toThrow(/2 version attributes/);
    expect(() => rewriteModuleVersion(text, { blockName: "cache_rules", line: 1 }, "~> 1.0")).toThrow(/exact/);
  });
});

describe("applyUpdates", () => {
  const files = {
    "deployment/layers/rules/rules.tf": v2["deployment/layers/rules/rules.tf"]!,
    "deployment/layers/tunnels/tunnels.tf": v2["deployment/layers/tunnels/tunnels.tf"]!,
    "deployment/layers/dns/dns.tf": v2["deployment/layers/dns/dns.tf"]!,
  };
  const calls: ModuleCall[] = Object.entries(files).flatMap(([path, text]) =>
    scanModuleCalls(path, text, path.split("/")[2]!, opts),
  );

  it("returns only changed files, with every matching call in them rewritten", () => {
    const out = applyUpdates(files, calls, { "cache-rules": "1.0.1", "config-rules": "1.1.0", tunnel: "2.0.1" });
    expect(Object.keys(out).sort()).toEqual(["deployment/layers/rules/rules.tf", "deployment/layers/tunnels/tunnels.tf"]);

    const rules = files["deployment/layers/rules/rules.tf"].split("\n");
    const newRules = out["deployment/layers/rules/rules.tf"]!.split("\n");
    const diff = newRules.flatMap((l, i) => (l !== rules[i] ? [[i + 1, l]] : []));
    expect(diff).toEqual([
      [10, '  version = "1.0.1"'],
      [83, '  version = "1.1.0"'],
    ]);
  });

  it("skips calls already at the target", () => {
    expect(applyUpdates(files, calls, { "dns-records": "1.0.0" })).toEqual({});
  });

  it("refuses non-rewritable calls and missing files", () => {
    const text = edge["constraint.tf"]!;
    const constraintCalls = scanModuleCalls("c.tf", text, "gateway", opts);
    expect(() => applyUpdates({ "c.tf": text }, constraintCalls, { gateway: "1.2.0" })).toThrow(/constraint/);
    expect(() => applyUpdates({}, calls, { tunnel: "2.0.1" })).toThrow(/File not provided/);
  });
});
