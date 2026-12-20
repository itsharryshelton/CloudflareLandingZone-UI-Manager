/**
 * Fixtures for reviewing the UI without a backend: open the app with ?mock=1.
 *
 *   ?mock=1                 admin, every presence and drift state
 *   ?mock=1&role=reader     same data as a reader (no action controls)
 *   ?mock=1&fail=401|403|500  every call fails with that status
 *   ?mock=1&empty=1         a repo with no module calls
 */
import type {
  AuditEntry,
  Me,
  ModuleCall,
  ModuleStatus,
  Overview,
  TemplateDiff,
  UpdateRequest,
  UpdateResult,
} from "../shared/api";
import { ApiFailure, type Api } from "./api";

const OWNER = "acme-corp";
const REPO = "cflz-management";
const REPO_URL = `https://github.com/${OWNER}/${REPO}`;

function call(
  module: string,
  layer: string,
  version: string | null,
  opts: Partial<ModuleCall> = {},
): ModuleCall {
  const exact = version !== null && /^\d+\.\d+\.\d+$/.test(version);
  return {
    module,
    blockName: module.replace(/-/g, "_"),
    layer,
    file: `deployment/layers/${layer}/main.tf`,
    line: 1,
    style: "registry",
    source: `CloudflareLandingZone/lz-${module}/cloudflare`,
    version,
    exact,
    rewritable: exact,
    ...opts,
  };
}

function mod(
  m: Pick<ModuleStatus, "module" | "presence" | "vsTemplate" | "vsUpstream"> & Partial<ModuleStatus>,
): ModuleStatus {
  return {
    description: null,
    layers: [],
    calls: [],
    versionsInUse: [],
    templatePinned: null,
    upstreamLatest: null,
    accounts: [],
    updateTargets: [],
    ...m,
  };
}

const ALL_ACCOUNTS = ["account_a/prod", "account_a/dev", "account_b"];

const modules: ModuleStatus[] = [
  mod({
    module: "dns-records",
    description: "DNS records for zones in the account",
    layers: ["dns"],
    calls: [call("dns-records", "dns", "1.0.0")],
    versionsInUse: ["1.0.0"],
    templatePinned: "1.0.0",
    upstreamLatest: "1.0.0",
    vsTemplate: "current",
    vsUpstream: "current",
    presence: "present",
    accounts: ALL_ACCOUNTS,
  }),
  mod({
    module: "tunnel",
    description: "Cloudflare Tunnels and their ingress rules",
    layers: ["tunnels"],
    calls: [call("tunnel", "tunnels", "2.0.0")],
    versionsInUse: ["2.0.0"],
    templatePinned: "2.0.0",
    upstreamLatest: "2.0.1",
    vsTemplate: "current",
    vsUpstream: "patch",
    presence: "present",
    accounts: ["account_a/prod"],
    updateTargets: [{ version: "2.0.1", kind: "upstream", level: "patch" }],
  }),
  mod({
    module: "waf-custom-rules",
    description: "Zone WAF custom rules",
    layers: ["waf"],
    calls: [call("waf-custom-rules", "waf", "1.2.0")],
    versionsInUse: ["1.2.0"],
    templatePinned: "1.3.1",
    upstreamLatest: "1.4.0",
    vsTemplate: "minor",
    vsUpstream: "minor",
    presence: "present",
    accounts: ALL_ACCOUNTS,
    updateTargets: [
      { version: "1.3.1", kind: "template", level: "minor" },
      { version: "1.4.0", kind: "upstream", level: "minor" },
    ],
  }),
  mod({
    module: "zone-settings",
    description: "SSL/TLS, HTTP and security settings per zone",
    layers: ["zones"],
    calls: [call("zone-settings", "zones", "1.0.3")],
    versionsInUse: ["1.0.3"],
    templatePinned: "1.0.4",
    upstreamLatest: "1.0.4",
    vsTemplate: "patch",
    vsUpstream: "patch",
    presence: "present",
    accounts: ALL_ACCOUNTS,
    updateTargets: [{ version: "1.0.4", kind: "template", level: "patch" }],
  }),
  mod({
    module: "cache-rules",
    description: "Cache rules per zone",
    layers: ["rules"],
    calls: [
      call("cache-rules", "rules", "1.1.0", { blockName: "cache_rules", file: "deployment/layers/rules/rules.tf", line: 1 }),
      call("cache-rules", "rules", "1.0.0", { blockName: "cache_rules_static", file: "deployment/layers/rules/rules.tf", line: 58 }),
    ],
    versionsInUse: ["1.1.0", "1.0.0"],
    templatePinned: "1.1.2",
    upstreamLatest: "1.1.2",
    vsTemplate: "patch",
    vsUpstream: "patch",
    presence: "present",
    accounts: ALL_ACCOUNTS,
    updateTargets: [{ version: "1.1.2", kind: "template", level: "patch" }],
  }),
  mod({
    module: "access-apps",
    description: "Zero Trust Access applications and policies",
    layers: ["zerotrust"],
    calls: [call("access-apps", "zerotrust", "1.4.2")],
    versionsInUse: ["1.4.2"],
    templatePinned: "2.1.0",
    upstreamLatest: "2.1.0",
    vsTemplate: "major",
    vsUpstream: "major",
    presence: "present",
    accounts: ["account_a"],
    blockedReason: "Major version change. Take the template upgrade instead of bumping this module on its own.",
  }),
  mod({
    module: "redirect-rules",
    description: "Single redirect rules",
    layers: ["rules"],
    calls: [call("redirect-rules", "rules", "~> 1.2", { file: "deployment/layers/rules/rules.tf", line: 80, rewritable: false, reason: "Constraint, not an exact pin" })],
    versionsInUse: ["~> 1.2"],
    templatePinned: "1.2.3",
    upstreamLatest: "1.2.3",
    vsTemplate: "unknown",
    vsUpstream: "unknown",
    presence: "present",
    accounts: ALL_ACCOUNTS,
    blockedReason: "Pinned with a constraint (~> 1.2). Change it to an exact version by hand first.",
  }),
  mod({
    module: "r2-buckets",
    description: "R2 buckets and lifecycle rules",
    layers: ["r2"],
    calls: [
      call("r2-buckets", "r2", "1.0.0", {
        style: "git",
        source: "git::https://github.com/acme-corp/terraform-cloudflare-lz-r2-buckets.git?ref=v1.0.0",
        rewritable: false,
        reason: "Git source (private fork)",
      }),
    ],
    versionsInUse: ["1.0.0"],
    templatePinned: "1.1.0",
    upstreamLatest: "1.1.0",
    vsTemplate: "minor",
    vsUpstream: "minor",
    presence: "present",
    accounts: ["account_a/prod"],
    blockedReason: "Called from a private fork (git source). Bump the ref by hand in v1.",
  }),
  mod({
    module: "custom-hostnames",
    description: "Cloudflare for SaaS custom hostnames",
    layers: ["zones"],
    calls: [call("custom-hostnames", "zones", "1.3.0")],
    versionsInUse: ["1.3.0"],
    templatePinned: "1.2.0",
    upstreamLatest: "1.3.0",
    vsTemplate: "ahead",
    vsUpstream: "current",
    presence: "present",
    accounts: ["account_a/prod"],
  }),
  mod({
    module: "logpush",
    description: "Logpush jobs to R2 or a SIEM",
    layers: ["observability"],
    calls: [call("logpush", "observability", "0.3.0")],
    versionsInUse: ["0.3.0"],
    templatePinned: "0.3.0",
    upstreamLatest: null,
    vsTemplate: "current",
    vsUpstream: "unknown",
    presence: "present",
    accounts: ["account_a"],
  }),
  mod({
    module: "workers-routes",
    description: "Worker routes and custom domains",
    layers: ["workers"],
    calls: [call("workers-routes", "workers", "1.0.1")],
    versionsInUse: ["1.0.1"],
    templatePinned: "1.0.1",
    upstreamLatest: "1.0.1",
    vsTemplate: "current",
    vsUpstream: "current",
    presence: "not-enabled",
    accounts: [],
  }),
  mod({
    module: "email-routing",
    description: "Email Routing rules and destination addresses",
    layers: ["dns"],
    templatePinned: "1.0.0",
    upstreamLatest: "1.0.0",
    vsTemplate: "unknown",
    vsUpstream: "unknown",
    presence: "missing-module",
    blockedReason: "Not called in this repo.",
  }),
  mod({
    module: "ai-gateway",
    description: "AI Gateway instances and their settings",
    layers: ["ai_gateway"],
    templatePinned: "1.1.0",
    upstreamLatest: "1.2.0",
    vsTemplate: "unknown",
    vsUpstream: "unknown",
    presence: "missing-layer",
    blockedReason: "The ai_gateway layer isn't in this repo.",
  }),
  mod({
    module: "firewall-rules",
    description: "Deprecated: replaced by waf-custom-rules",
    layers: ["rules"],
    calls: [call("firewall-rules", "rules", "0.9.2", { file: "deployment/layers/rules/rules.tf", line: 101 })],
    versionsInUse: ["0.9.2"],
    templatePinned: null,
    upstreamLatest: "0.9.4",
    vsTemplate: "unknown",
    vsUpstream: "patch",
    presence: "not-in-template",
    accounts: ALL_ACCOUNTS,
    blockedReason: "The latest template no longer calls this module.",
  }),
];

function minutesAgo(n: number): string {
  return new Date(Date.now() - n * 60_000).toISOString();
}

function overview(empty: boolean): Overview {
  return {
    repo: { owner: OWNER, name: REPO, defaultBranch: "main", url: REPO_URL },
    template: {
      customerVersion: "1.0.2",
      source: "inferred",
      confidence: 0.82,
      latest: "2.0.0",
      drift: "major",
      compareUrl: "https://github.com/CloudflareLandingZone/cflz-management/compare/v1.0.2...v2.0.0",
    },
    modules: empty ? [] : modules,
    catalogRefreshedAt: minutesAgo(12),
    scannedAt: minutesAgo(12),
    commitSha: "4f1c2a9e7b3d5c8a1e0f6b2d9c4a7e3f1b8d5c2a",
  };
}

const diff: TemplateDiff = {
  from: "1.0.2",
  to: "2.0.0",
  compareUrl: "https://github.com/CloudflareLandingZone/cflz-management/compare/v1.0.2...v2.0.0",
  touchesWorkflows: true,
  files: [
    { path: ".github/workflows/plan.yml", status: "modified", category: "workflow" },
    { path: ".github/workflows/apply.yml", status: "modified", category: "workflow" },
    { path: ".github/workflows/drift.yml", status: "added", category: "workflow" },
    { path: "deployment/layers/ai_gateway/main.tf", status: "added", category: "layer" },
    { path: "deployment/layers/ai_gateway/scope.tf", status: "added", category: "layer" },
    { path: "deployment/layers/zerotrust/main.tf", status: "modified", category: "layer" },
    { path: "deployment/layers/rules/rules.tf", status: "customised", category: "layer" },
    { path: "deployment/layers/legacy/main.tf", status: "removed", category: "layer" },
    { path: "scripts/bootstrap-account.ps1", status: "modified", category: "script" },
    { path: "scripts/new-environment.sh", status: "added", category: "script" },
    { path: "deployment/accounts/account_a/dns.tfvars", status: "modified", category: "accounts" },
    { path: "docs/upgrading-to-v2.md", status: "added", category: "docs" },
    { path: "README.md", status: "modified", category: "docs" },
    { path: ".terraform-version", status: "modified", category: "other" },
  ],
};

const audit: AuditEntry[] = [
  {
    id: 3,
    at: minutesAgo(60 * 26),
    email: "sam.okafor@acme-corp.example",
    action: "update",
    detail: { items: [{ module: "dns-records", from: "0.9.1", to: "1.0.0" }] },
    prUrl: `${REPO_URL}/pull/41`,
  },
  {
    id: 2,
    at: minutesAgo(60 * 50),
    email: "sam.okafor@acme-corp.example",
    action: "refresh",
    detail: {},
    prUrl: null,
  },
  {
    id: 1,
    at: minutesAgo(60 * 24 * 9),
    email: "j.lindqvist@acme-corp.example",
    action: "update",
    detail: {
      items: [
        { module: "waf-custom-rules", from: "1.1.0", to: "1.2.0" },
        { module: "zone-settings", from: "1.0.2", to: "1.0.3" },
      ],
    },
    prUrl: `${REPO_URL}/pull/37`,
  },
];

function wait<T>(value: T, ms = 350): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

export function isMockMode(): boolean {
  return new URLSearchParams(window.location.search).get("mock") === "1";
}

export function createMockApi(): Api {
  const params = new URLSearchParams(window.location.search);
  const role = params.get("role") === "reader" ? "reader" : "admin";
  const fail = Number(params.get("fail") ?? 0);
  const empty = params.get("empty") === "1";
  const opened = new Set<string>();
  let nextPr = 42;
  let nextAudit = audit.length + 1;

  async function guard(): Promise<void> {
    if (fail === 401) throw new ApiFailure(401, "unauthenticated", "Missing or invalid Access token.");
    if (fail === 403) throw new ApiFailure(403, "forbidden", "Not allowed.");
    if (fail >= 500) throw new ApiFailure(fail, "internal", "Mock server error.");
  }

  function requireAdmin(): void {
    if (role !== "admin") throw new ApiFailure(403, "forbidden", "Admins only.");
  }

  const me: Me = {
    email: role === "admin" ? "sam.okafor@acme-corp.example" : "riley.chen@acme-corp.example",
    name: role === "admin" ? "Sam Okafor" : "Riley Chen",
    role,
    groups: [],
  };

  return {
    async me() {
      await guard();
      return wait(me, 150);
    },
    async overview() {
      await guard();
      return wait(overview(empty));
    },
    async templateDiff() {
      await guard();
      return wait(diff, 500);
    },
    async refresh() {
      await guard();
      requireAdmin();
      audit.unshift({ id: nextAudit++, at: new Date().toISOString(), email: me.email, action: "refresh", detail: {}, prUrl: null });
      return wait({ ok: true as const }, 900);
    },
    async updates(req: UpdateRequest): Promise<UpdateResult> {
      await guard();
      requireAdmin();
      if (req.items.length === 0) throw new ApiFailure(400, "bad_request", "No modules selected.");
      for (const item of req.items) {
        const m = modules.find((x) => x.module === item.module);
        if (!m || !m.updateTargets.some((t) => t.version === item.targetVersion)) {
          throw new ApiFailure(400, "bad_request", `${item.module} ${item.targetVersion} isn't an allowed target.`);
        }
      }
      const key = req.items.map((i) => `${i.module}@${i.targetVersion}`).sort().join(",");
      const single = req.items.length === 1 ? req.items[0] : undefined;
      const branch = single
        ? `cflz-ui/bump-${single.module}-${single.targetVersion}`
        : `cflz-ui/bump-${hash(key)}`;
      const reused = opened.has(key);
      opened.add(key);
      const prNumber = reused ? nextPr - 1 : nextPr++;
      const prUrl = `${REPO_URL}/pull/${prNumber}`;
      const changedFiles = [
        ...new Set(
          req.items.flatMap((i) => modules.find((m) => m.module === i.module)?.calls.map((c) => c.file) ?? []),
        ),
      ];
      audit.unshift({
        id: nextAudit++,
        at: new Date().toISOString(),
        email: me.email,
        action: "update",
        detail: {
          items: req.items.map((i) => ({
            module: i.module,
            from: modules.find((m) => m.module === i.module)?.versionsInUse.join(", ") ?? null,
            to: i.targetVersion,
          })),
        },
        prUrl,
      });
      return wait({ prUrl, prNumber, branch, reused, changedFiles }, 1100);
    },
    async audit() {
      await guard();
      requireAdmin();
      return wait([...audit]);
    },
  };
}

function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}
