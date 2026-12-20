import { describe, expect, it } from "vitest";
import type { Overview, RepoScan, TemplateRelease } from "../../src/shared/api";
import {
  BLOCKED,
  categorise,
  computeOverview,
  computeTemplateDiff,
  validateUpdateItems,
} from "../../src/worker/catalog/drift";
import { call, catalog, layer, release, scan, upstream } from "./helpers";

const repo: Overview["repo"] = { owner: "acme", name: "cflz-acme", defaultBranch: "main", url: "https://github.com/acme/cflz-acme" };
const up = { org: "CloudflareLandingZone", templateRepo: "cflz-management" };
const NOW = "2026-12-19T00:00:00.000Z";

function overview(s: RepoScan, latest: TemplateRelease, mods = [] as ReturnType<typeof upstream>[], releases: TemplateRelease[] = []) {
  return computeOverview({
    scan: s,
    catalog: catalog(latest, mods, [latest.version, ...releases.map((r) => r.version)]),
    releases: new Map(releases.map((r) => [r.version, r])),
    repo,
    upstream: up,
    now: NOW,
  });
}

function mod(o: Overview, name: string) {
  const m = o.modules.find((x) => x.module === name);
  if (!m) throw new Error(`no module ${name}`);
  return m;
}

describe("template status", () => {
  const latest = release("2.0.0", { fileShas: { ".github/workflows/ci.yml": "w2" } });
  const old = release("1.0.2", { fileShas: { ".github/workflows/ci.yml": "w1" } });

  it("uses the marker when present", () => {
    const o = overview(scan({ templateMarker: { template: "CloudflareLandingZone/cflz-management", version: "1.0.2" } }), latest);
    expect(o.template).toEqual({
      customerVersion: "1.0.2",
      source: "marker",
      latest: "2.0.0",
      drift: "major",
      compareUrl: "https://github.com/CloudflareLandingZone/cflz-management/compare/v1.0.2...v2.0.0",
    });
  });

  it("infers from releases with a confidence", () => {
    const o = overview(scan({ fileShas: { ".github/workflows/ci.yml": "w1" } }), latest, [], [old]);
    expect(o.template.source).toBe("inferred");
    expect(o.template.customerVersion).toBe("1.0.2");
    expect(o.template.confidence).toBeCloseTo(0.7);
    expect(o.template.drift).toBe("major");
  });

  it("is current with no compare link when on latest", () => {
    const o = overview(scan({ fileShas: { ".github/workflows/ci.yml": "w2" } }), latest, [], [old]);
    expect(o.template).toMatchObject({ customerVersion: "2.0.0", drift: "current", compareUrl: null });
  });

  it("is unknown when nothing matches", () => {
    const o = overview(scan({ fileShas: { ".github/workflows/ci.yml": "zzz" } }), latest, [], [old]);
    expect(o.template).toEqual({ customerVersion: null, source: "unknown", latest: "2.0.0", drift: "unknown", compareUrl: null });
  });

  it("carries scan and catalog metadata", () => {
    const o = overview(scan({ commitSha: "abc" }), latest);
    expect(o).toMatchObject({ repo, commitSha: "abc", scannedAt: NOW, catalogRefreshedAt: "2026-12-01T00:00:00.000Z" });
  });
});

describe("module presence", () => {
  const latest = release("2.0.0", {
    pins: { "dns-records": "1.0.0", tunnel: "2.0.0", waf: "1.0.0", "page-rules": "1.0.0" },
    moduleLayers: { "dns-records": "dns", tunnel: "tunnels", waf: "rules", "page-rules": "rules" },
  });
  const s = scan({
    calls: [
      call({ module: "dns-records", layer: "dns", version: "1.0.0" }),
      call({ module: "waf", layer: "rules", version: "1.0.0" }),
      call({ module: "legacy", layer: "dns", version: "0.5.0" }),
    ],
    layers: [layer("dns", ["acme/prod", "acme"]), layer("rules", [])],
  });
  const o = overview(s, latest);

  it("classifies each state", () => {
    expect(mod(o, "dns-records").presence).toBe("present");
    expect(mod(o, "dns-records").accounts).toEqual(["acme", "acme/prod"]);
    expect(mod(o, "waf").presence).toBe("not-enabled");
    expect(mod(o, "page-rules").presence).toBe("missing-module");
    expect(mod(o, "tunnel").presence).toBe("missing-layer");
    expect(mod(o, "tunnel").layers).toEqual(["tunnels"]);
    expect(mod(o, "legacy").presence).toBe("not-in-template");
  });

  it("offers nothing for modules that aren't called", () => {
    expect(mod(o, "tunnel").updateTargets).toEqual([]);
    expect(mod(o, "tunnel").blockedReason).toBe(BLOCKED.notCalled);
  });
});

describe("drift levels and update targets", () => {
  const latest = release("2.0.0", {
    pins: { a: "1.2.0", b: "1.0.1", c: "2.0.0", d: "1.1.0", e: "1.1.0" },
    moduleLayers: { a: "dns", b: "dns", c: "dns", d: "dns", e: "dns" },
  });
  const mods = [
    upstream("a", ["1.3.0", "1.2.0", "1.0.0"]),
    upstream("b", ["1.0.1", "1.0.0"]),
    upstream("c", ["2.0.0", "1.0.0"]),
    upstream("d", ["2.0.0", "1.1.0"]),
    upstream("e", ["1.1.0"]),
  ];
  const layers = [layer("dns")];

  it("offers template and upstream targets for minor/patch drift", () => {
    const o = overview(scan({ layers, calls: [call({ module: "a", version: "1.0.0" })] }), latest, mods);
    const a = mod(o, "a");
    expect(a.vsTemplate).toBe("minor");
    expect(a.vsUpstream).toBe("minor");
    expect(a.updateTargets).toEqual([
      { version: "1.2.0", kind: "template", level: "minor" },
      { version: "1.3.0", kind: "upstream", level: "minor" },
    ]);
    expect(a.blockedReason).toBeUndefined();
    expect(a.description).toBe("lz-a");
  });

  it("offers only the template target when upstream equals the template pin", () => {
    const o = overview(scan({ layers, calls: [call({ module: "b", version: "1.0.0" })] }), latest, mods);
    expect(mod(o, "b").updateTargets).toEqual([{ version: "1.0.1", kind: "template", level: "patch" }]);
  });

  it("offers the upstream target when the customer already matches the template", () => {
    const o = overview(scan({ layers, calls: [call({ module: "a", version: "1.2.0" })] }), latest, mods);
    const a = mod(o, "a");
    expect(a.vsTemplate).toBe("current");
    expect(a.updateTargets).toEqual([{ version: "1.3.0", kind: "upstream", level: "minor" }]);
  });

  it("blocks major changes", () => {
    const o = overview(scan({ layers, calls: [call({ module: "c", version: "1.0.0" })] }), latest, mods);
    const c = mod(o, "c");
    expect(c.vsTemplate).toBe("major");
    expect(c.updateTargets).toEqual([]);
    expect(c.blockedReason).toBe(BLOCKED.major);
  });

  it("still offers a minor template bump when only the upstream target is major", () => {
    const o = overview(scan({ layers, calls: [call({ module: "d", version: "1.0.0" })] }), latest, mods);
    const d = mod(o, "d");
    expect(d.vsUpstream).toBe("major");
    expect(d.updateTargets).toEqual([{ version: "1.1.0", kind: "template", level: "minor" }]);
  });

  it("does not offer when current or ahead", () => {
    const o = overview(scan({ layers, calls: [call({ module: "e", version: "1.2.0" })] }), latest, mods);
    const e = mod(o, "e");
    expect(e.vsTemplate).toBe("ahead");
    expect(e.updateTargets).toEqual([]);
    expect(e.blockedReason).toBeUndefined();
  });

  it("blocks constraint pins", () => {
    const o = overview(scan({ layers, calls: [call({ module: "a", version: "~> 1.0", rewritable: true })] }), latest, mods);
    const a = mod(o, "a");
    expect(a.versionsInUse).toEqual([]);
    expect(a.vsTemplate).toBe("unknown");
    expect(a.updateTargets).toEqual([]);
    expect(a.blockedReason).toBe(BLOCKED.constraint("~> 1.0"));
  });

  it("blocks non-rewritable calls with the call's reason", () => {
    const o = overview(
      scan({ layers, calls: [call({ module: "a", version: "1.0.0" }), call({ module: "a", version: "1.0.0", line: 20, rewritable: false, reason: "Two version attributes" })] }),
      latest,
      mods,
    );
    expect(mod(o, "a").updateTargets).toEqual([]);
    expect(mod(o, "a").blockedReason).toBe("Two version attributes");
  });

  it("blocks git-sourced calls", () => {
    const git = call({
      module: "a",
      version: "1.0.0",
      style: "git",
      source: "git::https://github.com/acme/terraform-cloudflare-lz-a.git?ref=v1.0.0",
      rewritable: true,
    });
    const o = overview(scan({ layers, calls: [git] }), latest, mods);
    expect(mod(o, "a").vsTemplate).toBe("minor");
    expect(mod(o, "a").updateTargets).toEqual([]);
    expect(mod(o, "a").blockedReason).toBe(BLOCKED.git);
  });

  it("reports inconsistent versions, measures from the lowest, and aligns all calls", () => {
    const o = overview(
      scan({ layers, calls: [call({ module: "a", version: "1.1.0" }), call({ module: "a", version: "1.0.0", file: "deployment/layers/dns/b.tf" })] }),
      latest,
      mods,
    );
    const a = mod(o, "a");
    expect(a.versionsInUse).toEqual(["1.1.0", "1.0.0"]);
    expect(a.vsTemplate).toBe("minor");
    expect(a.updateTargets.map((t) => t.version)).toEqual(["1.2.0", "1.3.0"]);
    expect(a.calls.map((c) => c.file)).toEqual(["deployment/layers/dns/b.tf", "deployment/layers/dns/main.tf"]);
  });

  it("drops a target that would downgrade a call already ahead of it", () => {
    const o = overview(
      scan({ layers, calls: [call({ module: "a", version: "1.0.0" }), call({ module: "a", version: "1.2.5", line: 9 })] }),
      latest,
      mods,
    );
    const a = mod(o, "a");
    expect(a.updateTargets).toEqual([{ version: "1.3.0", kind: "upstream", level: "minor" }]);

    const o2 = overview(
      scan({ layers, calls: [call({ module: "b", version: "1.0.0" }), call({ module: "b", version: "1.0.5", line: 9 })] }),
      latest,
      mods,
    );
    expect(mod(o2, "b").updateTargets).toEqual([]);
    expect(mod(o2, "b").blockedReason).toBe(BLOCKED.inconsistent(["1.0.5", "1.0.0"]));
  });

  it("sorts outdated, then missing, then current, alphabetically within", () => {
    const tpl = release("2.0.0", {
      pins: { zz: "1.1.0", aa: "1.1.0", mm: "1.0.0", cur: "1.0.0", miss: "1.0.0" },
      moduleLayers: { zz: "dns", aa: "dns", mm: "dns", cur: "dns", miss: "dns" },
    });
    const o = overview(
      scan({
        layers,
        calls: [call({ module: "zz", version: "1.0.0" }), call({ module: "aa", version: "1.0.0" }), call({ module: "cur", version: "1.0.0" })],
      }),
      tpl,
      [upstream("cur", ["1.0.0"])],
    );
    expect(o.modules.map((m) => m.module)).toEqual(["aa", "zz", "miss", "mm", "cur"]);
  });
});

describe("computeTemplateDiff", () => {
  const from = release("1.0.2", {
    fileShas: {
      "deployment/layers/dns/main.tf": "d1",
      "deployment/layers/rules/rules.tf": "r1",
      ".github/workflows/ci.yml": "w1",
      ".github/scripts/plan.sh": "s1",
      "deployment/layers/old/main.tf": "o1",
      ".github/README.md": "m1",
    },
  });
  const to = release("2.0.0", {
    fileShas: {
      "deployment/layers/dns/main.tf": "d2",
      "deployment/layers/rules/rules.tf": "r2",
      ".github/workflows/ci.yml": "w1",
      ".github/scripts/plan.sh": "s2",
      "deployment/layers/new/main.tf": "n1",
      ".github/README.md": "m2",
    },
  });
  const customer = scan({
    fileShas: {
      "deployment/layers/dns/main.tf": "d1", // untouched -> modified
      "deployment/layers/rules/rules.tf": "rX", // edited -> customised
      ".github/workflows/ci.yml": "w1", // unchanged -> skipped
      ".github/scripts/plan.sh": "s1",
      "deployment/layers/old/main.tf": "o1", // dropped upstream -> removed
      ".github/README.md": "m1",
      "deployment/layers/mine/main.tf": "x", // customer-only -> skipped
      "deployment/accounts/acme/dns.tfvars": "t", // not tracked -> skipped
    },
  });

  it("classifies statuses and categories", () => {
    const diff = computeTemplateDiff(customer, from, to, "https://example/compare");
    expect(diff).toEqual({
      from: "1.0.2",
      to: "2.0.0",
      compareUrl: "https://example/compare",
      touchesWorkflows: false,
      files: [
        { path: ".github/README.md", status: "modified", category: "docs" },
        { path: ".github/scripts/plan.sh", status: "modified", category: "script" },
        { path: "deployment/layers/dns/main.tf", status: "modified", category: "layer" },
        { path: "deployment/layers/new/main.tf", status: "added", category: "layer" },
        { path: "deployment/layers/old/main.tf", status: "removed", category: "layer" },
        { path: "deployment/layers/rules/rules.tf", status: "customised", category: "layer" },
      ],
    });
  });

  it("flags workflow changes", () => {
    const t2 = release("2.0.0", { fileShas: { ...to.fileShas, ".github/workflows/ci.yml": "w2" } });
    const diff = computeTemplateDiff(customer, from, t2, null);
    expect(diff.files).toContainEqual({ path: ".github/workflows/ci.yml", status: "modified", category: "workflow" });
    expect(diff.touchesWorkflows).toBe(true);
  });

  it("treats differing files as customised and skips removals when the base is unknown", () => {
    const diff = computeTemplateDiff(customer, null, to, null);
    expect(diff.from).toBeNull();
    const byPath = Object.fromEntries(diff.files.map((f) => [f.path, f.status]));
    expect(byPath).toEqual({
      ".github/README.md": "customised",
      ".github/scripts/plan.sh": "customised",
      "deployment/layers/dns/main.tf": "customised",
      "deployment/layers/new/main.tf": "added",
      "deployment/layers/rules/rules.tf": "customised",
    });
  });

  it("categorises paths", () => {
    expect(categorise(".github/workflows/x.yml")).toBe("workflow");
    expect(categorise(".github/scripts/a.py")).toBe("script");
    expect(categorise("deployment/layers/x/run.sh")).toBe("script");
    expect(categorise("deployment/layers/x/README.md")).toBe("docs");
    expect(categorise("deployment/layers/x/main.tf")).toBe("layer");
    expect(categorise("deployment/accounts/acme/x.tfvars")).toBe("accounts");
    expect(categorise(".github/CODEOWNERS")).toBe("other");
  });
});

describe("validateUpdateItems", () => {
  const latest = release("2.0.0", { pins: { a: "1.2.0", b: "1.0.1", c: "2.0.0" }, moduleLayers: { a: "dns", b: "dns", c: "dns" } });
  const o = overview(
    scan({
      layers: [layer("dns")],
      calls: [
        call({ module: "a", version: "1.0.0" }),
        call({ module: "a", version: "1.0.0", file: "deployment/layers/dns/z.tf" }),
        call({ module: "b", version: "1.0.0" }),
        call({ module: "c", version: "1.0.0" }),
      ],
    }),
    latest,
    [upstream("a", ["1.3.0", "1.2.0"]), upstream("b", ["1.0.1"]), upstream("c", ["2.0.0"])],
  );

  it("accepts allowed targets and returns the calls to rewrite", () => {
    const res = validateUpdateItems(
      [
        { module: "a", targetVersion: "1.3.0" },
        { module: "b", targetVersion: "1.0.1" },
      ],
      o,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.targets).toEqual({ a: "1.3.0", b: "1.0.1" });
    expect(res.calls.map((c) => `${c.module}:${c.file}`)).toEqual([
      "a:deployment/layers/dns/main.tf",
      "a:deployment/layers/dns/z.tf",
      "b:deployment/layers/dns/main.tf",
    ]);
  });

  it.each([
    ["empty", []],
    ["unknown module", [{ module: "nope", targetVersion: "1.0.0" }]],
    ["target not offered", [{ module: "a", targetVersion: "1.2.1" }]],
    ["major blocked", [{ module: "c", targetVersion: "2.0.0" }]],
    ["duplicate", [{ module: "a", targetVersion: "1.2.0" }, { module: "a", targetVersion: "1.3.0" }]],
    ["bad shape", [{ module: "a" }]],
    ["prototype key", [{ module: "__proto__", targetVersion: "1.0.0" }]],
  ])("rejects %s", (_label, items) => {
    const res = validateUpdateItems(items as never, o);
    expect(res.ok).toBe(false);
  });

  it("caps the number of items at 40", () => {
    const items = Array.from({ length: 41 }, (_, i) => ({ module: `m${i}`, targetVersion: "1.0.0" }));
    const res = validateUpdateItems(items, o);
    expect(res).toEqual({ ok: false, error: expect.stringContaining("40") });
  });
});
