import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ScanOptions } from "../../src/worker/scan/hcl-scan";
import { detectScope, parseTemplateMarker, scanRepo } from "../../src/worker/scan/repo-scan";
import { createFakeReader, fakeReaderFromDir, loadFixtureFiles, templateFixtureDir } from "../helpers/fake-reader";

const opts: ScanOptions = { registryNamespace: "CloudflareLandingZone", registryProvider: "cloudflare" };

describe("scanRepo on the real template v2.0.0", async () => {
  const reader = fakeReaderFromDir(templateFixtureDir("v2.0.0"), { blobDelayMs: 1 });
  const scan = await scanRepo(reader, "v2.0.0", opts);

  it("uses one tree call and at most 6 blob reads at once", () => {
    expect(reader.calls.getTree).toBe(1);
    expect(reader.calls.getFileText).toBe(0);
    expect(reader.maxConcurrentBlobs).toBeLessThanOrEqual(6);
    expect(reader.maxConcurrentBlobs).toBeGreaterThan(1);
    // Only .tf files directly in a layer folder are read: not modules/schema, not tfvars.
    const direct = Object.keys(reader.files).filter((p) => /^deployment\/layers\/[^/]+\/[^/]+\.tf$/.test(p));
    expect(reader.calls.getBlobText).toBe(direct.length);
  });

  it("returns the tree identity", () => {
    expect(scan.ref).toBe("v2.0.0");
    expect(scan.commitSha).toBe("c0ffee0000000000000000000000000000000000");
    expect(scan.treeSha).toBe("7ree000000000000000000000000000000000000");
    expect(scan.templateMarker).toBeNull();
  });

  it("finds 37 calls in 24 layers, sorted by file and line", () => {
    expect(scan.calls).toHaveLength(37);
    expect(scan.layers).toHaveLength(24);
    const keys = scan.calls.map((c) => `${c.file}:${String(c.line).padStart(4, "0")}`);
    expect(keys).toEqual([...keys].sort());
    expect(scan.calls.find((c) => c.module === "tunnel")).toMatchObject({
      layer: "tunnels",
      file: "deployment/layers/tunnels/tunnels.tf",
      version: "2.0.0",
    });
    expect(scan.calls.find((c) => c.module === "gateway")?.version).toBe("1.1.0");
  });

  it("lists accounts per layer from deployment/accounts/**/<layer>.tfvars", () => {
    const byLayer = Object.fromEntries(scan.layers.map((l) => [l.layer, l]));
    expect(byLayer["dns"]?.accounts).toEqual(["account_a/dev", "account_a/prod", "account_a/test", "account_b/prod"]);
    expect(byLayer["tunnels"]?.accounts).toEqual(["account_a/prod", "account_b/prod"]);
    expect(byLayer["gateway"]?.accounts).toEqual(["account_a", "account_b"]);
    expect(byLayer["zerotrust"]?.accounts).toEqual(["account_a", "account_b"]);
    // account.tfvars is not a layer.
    expect(byLayer["account"]).toBeUndefined();
  });

  it("reads scope.tf", () => {
    const scopes = Object.fromEntries(scan.layers.map((l) => [l.layer, l.scope]));
    expect(Object.entries(scopes).filter(([, s]) => s !== null)).toEqual([
      ["account_governance", "platform"],
      ["bulk_redirects", "single"],
      ["device_posture", "platform"],
      ["devices", "platform"],
      ["gateway", "platform"],
      ["wan", "platform"],
      ["zerotrust", "platform"],
    ]);
    expect(scopes["dns"]).toBeNull();
  });

  it("records blob SHAs for everything under deployment/layers and .github only", () => {
    const paths = Object.keys(scan.fileShas);
    expect(paths.every((p) => p.startsWith("deployment/layers/"))).toBe(true);
    expect(paths).toContain("deployment/layers/zerotrust/modules/schema/variables.tf");
    expect(paths).toContain("deployment/layers/dns/dns.tf");
    expect(paths.some((p) => p.startsWith("deployment/accounts/"))).toBe(false);
  });

  it("has the same blob SHAs as the upstream tag (when the template repo is on this machine)", () => {
    const repo = "D:/Git/Personal/CloudflareLandingZone/cflz-management";
    if (!existsSync(repo)) return;
    const sha = execFileSync("git", ["-C", repo, "rev-parse", "v2.0.0:deployment/layers/rules/rules.tf"], {
      encoding: "utf8",
    }).trim();
    expect(scan.fileShas["deployment/layers/rules/rules.tf"]).toBe(sha);
  });
});

describe("scanRepo on v1.0.2 (flat account folders)", async () => {
  const scan = await scanRepo(fakeReaderFromDir(templateFixtureDir("v1.0.2")), "v1.0.2", opts);

  it("finds the same 37 calls and 24 layers", () => {
    expect(scan.calls).toHaveLength(37);
    expect(scan.layers).toHaveLength(24);
    const byLayer = Object.fromEntries(scan.layers.map((l) => [l.layer, l]));
    expect(byLayer["tunnels"]?.accounts).toEqual(["account_a", "account_b"]);
    expect(byLayer["rules"]?.accounts).toEqual(["account_a"]);
    expect(scan.layers.every((l) => l.scope === null)).toBe(true);
  });
});

describe("scanRepo with customer additions", () => {
  const base = loadFixtureFiles(templateFixtureDir("v2.0.0"));

  it("reads the marker, .github SHAs, skips tests/ and subfolders, and picks up new layers", async () => {
    const reader = createFakeReader({
      ...base,
      ".cflz-template.json": JSON.stringify({ template: "CloudflareLandingZone/cflz-management", version: "v2.0.0" }),
      ".github/workflows/ci.yml": "on: push\n",
      "deployment/layers/zerotrust/tests/extra.tftest.hcl":
        'run "x" {\n  module {\n    source = "CloudflareLandingZone/lz-waf/cloudflare"\n  }\n}\n',
      "deployment/layers/zerotrust/modules/schema/extra.tf":
        'module "nested" {\n  source  = "CloudflareLandingZone/lz-waf/cloudflare"\n  version = "9.0.0"\n}\n',
      "deployment/layers/custom/custom.tf":
        'module "custom_waf" {\n  source  = "CloudflareLandingZone/lz-waf/cloudflare"\n  version = "~> 1.0"\n}\n',
      "deployment/layers/README.md": "# layers\n",
    });
    const scan = await scanRepo(reader, "main", opts);
    expect(scan.templateMarker).toEqual({ template: "CloudflareLandingZone/cflz-management", version: "2.0.0" });
    expect(scan.fileShas[".github/workflows/ci.yml"]).toMatch(/^[0-9a-f]{40}$/);
    expect(scan.calls).toHaveLength(38);
    expect(scan.calls.filter((c) => c.module === "waf").map((c) => [c.layer, c.version, c.rewritable])).toEqual([
      ["custom", "~> 1.0", false],
      ["waf", "1.0.0", true],
    ]);
    expect(scan.layers.map((l) => l.layer)).toContain("custom");
    expect(scan.layers.map((l) => l.layer)).not.toContain("README.md");
    expect(scan.layers.find((l) => l.layer === "custom")).toEqual({ layer: "custom", accounts: [], scope: null });
  });

  it("treats a bad marker as absent", async () => {
    const reader = createFakeReader({ ...base, ".cflz-template.json": "{ not json" });
    expect((await scanRepo(reader, "main", opts)).templateMarker).toBeNull();
  });

  it("refuses a truncated tree", async () => {
    await expect(scanRepo(createFakeReader(base, { truncated: true }), "main", opts)).rejects.toThrow(/truncated/);
  });
});

describe("parseTemplateMarker", () => {
  it("validates shape", () => {
    expect(parseTemplateMarker('{"template":"CloudflareLandingZone/cflz-management","version":"2.0.0"}')).toEqual({
      template: "CloudflareLandingZone/cflz-management",
      version: "2.0.0",
    });
    expect(parseTemplateMarker('{"template":"CloudflareLandingZone/cflz-management","version":"latest"}')).toBeNull();
    expect(parseTemplateMarker('{"template":"no-slash","version":"2.0.0"}')).toBeNull();
    expect(parseTemplateMarker('{"version":"2.0.0"}')).toBeNull();
    expect(parseTemplateMarker("[]")).toBeNull();
    expect(parseTemplateMarker("null")).toBeNull();
    expect(parseTemplateMarker("")).toBeNull();
  });
});

describe("detectScope", () => {
  it("ignores values named in comments", () => {
    expect(detectScope('# "platform" means...\nlocals {\n  deployment_scope = "single"\n}\n')).toBe("single");
    expect(detectScope('# deployment_scope = "platform"\nlocals {}\n')).toBeNull();
  });
});
