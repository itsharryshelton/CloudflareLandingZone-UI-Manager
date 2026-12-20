/**
 * The contract between the Worker API and the SPA, and between the worker's own modules.
 * Change it only with the owner's agreement: every workstream builds against it.
 *
 * Versions are bare semver strings without "v" ("1.2.3"), as in Registry pins.
 * Git refs ("v1.2.3") are normalised to bare semver when read.
 */

// ---------- identity ----------

export type Role = "admin" | "reader";

export interface Me {
  email: string;
  name?: string;
  role: Role;
  /** IdP groups from Access get-identity, when available. */
  groups: string[];
}

// ---------- customer repo scan ----------

export type SourceStyle = "registry" | "git";

/** One `module "x" { ... }` block in a customer layer that calls an upstream CFLZ module. */
export interface ModuleCall {
  /** Upstream module short name, kebab case: "dns-records" (from lz-dns-records / terraform-cloudflare-lz-dns-records). */
  module: string;
  /** The block label: module "<blockName>". */
  blockName: string;
  /** Layer folder name under deployment/layers. */
  layer: string;
  /** Repo-relative path of the .tf file. */
  file: string;
  /** 1-based line of the `module "x" {` opener. */
  line: number;
  style: SourceStyle;
  /** Raw source string. */
  source: string;
  /** Registry: raw `version` value ("1.0.0" or "~> 1.2"). Git: the ?ref= value normalised to bare semver. null when absent. */
  version: string | null;
  /** True when version is an exact X.Y.Z pin. */
  exact: boolean;
  /** True when the rewriter can safely change this call's pin (exactly one source + one exact version / ref). */
  rewritable: boolean;
  /** Why it isn't rewritable, for the UI. */
  reason?: string;
}

export interface LayerInfo {
  layer: string;
  /** Account folders (relative to deployment/accounts, e.g. "acme" or "acme/prod") holding <layer>.tfvars. */
  accounts: string[];
  /** From the layer's scope.tf when present. */
  scope: "platform" | "single" | null;
}

/** Contents of `.cflz-template.json` at the customer repo root, when present. */
export interface TemplateMarker {
  /** "CloudflareLandingZone/cflz-management" */
  template: string;
  /** Bare semver of the template release this copy was taken from. */
  version: string;
}

export interface RepoScan {
  ref: string;
  commitSha: string;
  treeSha: string;
  calls: ModuleCall[];
  layers: LayerInfo[];
  templateMarker: TemplateMarker | null;
  /** SHA of each layer .tf file and other template-owned files (path -> blob sha), for template inference and diffs. */
  fileShas: Record<string, string>;
}

// ---------- upstream catalog ----------

export interface UpstreamModule {
  /** "dns-records" */
  module: string;
  /** "terraform-cloudflare-lz-dns-records" */
  repo: string;
  /** "CloudflareLandingZone/lz-dns-records/cloudflare" */
  registryAddress: string;
  description: string | null;
  /** Highest strict X.Y.Z version, null when none published. */
  latest: string | null;
  /** All published versions, highest first. */
  versions: string[];
}

/** One tagged release of the cflz-management template, read from the upstream repo at that tag. */
export interface TemplateRelease {
  /** Bare semver of the tag. */
  version: string;
  /** module -> exact pinned version (if a module is pinned at several versions, the highest). */
  pins: Record<string, string>;
  /** module -> layer folder that calls it. */
  moduleLayers: Record<string, string>;
  layers: string[];
  /** path -> blob sha for files under deployment/layers and .github, for inference and diffs. */
  fileShas: Record<string, string>;
}

export interface Catalog {
  refreshedAt: string;
  modules: UpstreamModule[];
  template: {
    /** All template versions, highest first. */
    versions: string[];
    latest: TemplateRelease;
  };
}

// ---------- status ----------

/** How far the customer is behind the target. "ahead" = customer newer than target. */
export type DriftLevel = "current" | "patch" | "minor" | "major" | "ahead" | "unknown";

/**
 * present          – called in the customer repo and the layer runs in at least one account
 * not-enabled      – called, but no account folder has <layer>.tfvars
 * missing-module   – in the latest template, the layer exists in the customer repo but doesn't call this module
 * missing-layer    – in the latest template, and the whole layer folder is absent from the customer repo
 * not-in-template  – customer calls it but the latest template doesn't (dropped or renamed upstream)
 */
export type Presence = "present" | "not-enabled" | "missing-module" | "missing-layer" | "not-in-template";

export interface UpdateTarget {
  version: string;
  /** "template": the version the latest template pins (recommended). "upstream": newest published, ahead of the template. */
  kind: "template" | "upstream";
  level: DriftLevel;
}

export interface ModuleStatus {
  module: string;
  description: string | null;
  layers: string[];
  calls: ModuleCall[];
  /** Distinct versions the customer pins for this module (more than one = inconsistent). */
  versionsInUse: string[];
  templatePinned: string | null;
  upstreamLatest: string | null;
  vsTemplate: DriftLevel;
  vsUpstream: DriftLevel;
  presence: Presence;
  /** Accounts running the module's layer(s). */
  accounts: string[];
  /** Allowed one-click targets: patch/minor only, all calls rewritable. Empty = no action. */
  updateTargets: UpdateTarget[];
  /** Why no update is offered (major, not rewritable, constraint pin...), for the UI. */
  blockedReason?: string;
}

export interface TemplateStatus {
  /** Customer's template version; null when unknown. */
  customerVersion: string | null;
  source: "marker" | "inferred" | "unknown";
  /** 0..1 for inferred. */
  confidence?: number;
  latest: string;
  drift: DriftLevel;
  /** GitHub compare URL on the upstream template between the two tags. */
  compareUrl: string | null;
}

export interface Overview {
  repo: { owner: string; name: string; defaultBranch: string; url: string };
  template: TemplateStatus;
  modules: ModuleStatus[];
  catalogRefreshedAt: string;
  scannedAt: string;
  /** Commit the scan was taken at. */
  commitSha: string;
}

export type ChangeCategory = "workflow" | "layer" | "script" | "docs" | "accounts" | "other";

export interface TemplateDiffFile {
  path: string;
  /** Relative to the customer's copy: what upgrading to latest would do to this file. */
  status: "added" | "modified" | "removed" | "customised";
  category: ChangeCategory;
}

export interface TemplateDiff {
  from: string | null;
  to: string;
  compareUrl: string | null;
  files: TemplateDiffFile[];
  /** True when the upgrade touches .github/workflows (needs a manual or workflows-permitted PR). */
  touchesWorkflows: boolean;
}

// ---------- actions ----------

export interface UpdateItem {
  module: string;
  targetVersion: string;
}

export interface UpdateRequest {
  items: UpdateItem[];
}

export interface UpdateResult {
  prUrl: string;
  prNumber: number;
  branch: string;
  /** True when an open PR for the same change already existed and was reused. */
  reused: boolean;
  changedFiles: string[];
}

export interface AuditEntry {
  id: number;
  at: string;
  email: string;
  action: string;
  detail: unknown;
  prUrl: string | null;
}

export interface ApiError {
  error: string;
  code: "unauthenticated" | "forbidden" | "bad_request" | "conflict" | "upstream" | "internal";
}

/**
 * HTTP API (all JSON, all under /api, all require a valid Access JWT):
 *
 *   GET  /api/me               -> Me
 *   GET  /api/overview         -> Overview            (reader)
 *   GET  /api/template/diff    -> TemplateDiff        (reader)
 *   POST /api/refresh          -> { ok: true }        (admin)  rebuild catalog + rescan
 *   POST /api/updates          UpdateRequest -> UpdateResult (admin)
 *   GET  /api/audit            -> AuditEntry[]        (admin)
 *
 * Every POST must send `Content-Type: application/json` and `X-CFLZ-Request: 1`,
 * and its Origin must match the request host. No CORS.
 */
export const CSRF_HEADER = "X-CFLZ-Request";
