/**
 * Pure drift computations: overview (template + per-module status), template diff, update validation.
 */
import type {
  Catalog,
  ChangeCategory,
  DriftLevel,
  ModuleCall,
  ModuleStatus,
  Overview,
  Presence,
  RepoScan,
  TemplateDiff,
  TemplateDiffFile,
  TemplateRelease,
  TemplateStatus,
  UpdateItem,
  UpdateTarget,
} from "../../shared/api";
import { compareSemver, driftLevel, normaliseVersion, parseSemver, sortVersionsDesc } from "../../shared/semver";
import { inferTemplateVersion } from "./infer";
import { isTemplateTrackedPath } from "./template";

export const MAX_UPDATE_ITEMS = 40;

export const BLOCKED = {
  notCalled: "Not called in this repo: add it from the template first",
  major: "Major version change: take it with a template upgrade",
  git: "Git-sourced (private fork) pins are read-only in this version",
  notRewritable: "This module call can't be rewritten safely",
  inconsistent: (versions: string[]) =>
    `Calls pin different versions (${versions.join(", ")}) and one is ahead of every offered target; align them by hand`,
  constraint: (version: string | null) =>
    version ? `Pinned with a version constraint (${version}), not an exact version` : "No version pinned",
} as const;

export function compareUrlFor(
  upstream: { org: string; templateRepo: string },
  from: string | null,
  to: string | null,
): string | null {
  if (!from || !to || from === to) return null;
  return `https://github.com/${upstream.org}/${upstream.templateRepo}/compare/v${from}...v${to}`;
}

// ---------- overview ----------

export interface OverviewInput {
  scan: RepoScan;
  catalog: Catalog;
  /** Template releases by bare version, for inference. The catalog's latest is added when absent. */
  releases: Map<string, TemplateRelease>;
  repo: Overview["repo"];
  upstream: { org: string; templateRepo: string };
  /** ISO timestamp of this computation. */
  now: string;
}

export function computeTemplateStatus(
  scan: RepoScan,
  catalog: Catalog,
  releases: Map<string, TemplateRelease>,
  upstream: { org: string; templateRepo: string },
): TemplateStatus {
  const latest = catalog.template.latest.version;
  let customerVersion: string | null = null;
  let source: TemplateStatus["source"] = "unknown";
  let confidence: number | undefined;

  const marker = normaliseVersion(scan.templateMarker?.version);
  if (marker) {
    customerVersion = marker;
    source = "marker";
  } else {
    const all = new Map(releases);
    if (!all.has(latest)) all.set(latest, catalog.template.latest);
    const inferred = inferTemplateVersion(scan, [...all.values()]);
    if (inferred.version) {
      customerVersion = inferred.version;
      source = "inferred";
      confidence = inferred.confidence;
    }
  }

  const status: TemplateStatus = {
    customerVersion,
    source,
    latest,
    drift: driftLevel(customerVersion, latest),
    compareUrl: compareUrlFor(upstream, customerVersion, latest),
  };
  if (confidence !== undefined) status.confidence = confidence;
  return status;
}

const BEHIND: ReadonlySet<DriftLevel> = new Set(["patch", "minor", "major"]);
const OFFERABLE: ReadonlySet<DriftLevel> = new Set(["patch", "minor"]);

function cmp(a: string, b: string): number {
  return compareSemver(parseSemver(a)!, parseSemver(b)!);
}

function sortCalls(calls: ModuleCall[]): ModuleCall[] {
  return [...calls].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

export function computeModuleStatus(
  module: string,
  scan: RepoScan,
  catalog: Catalog,
): ModuleStatus {
  const template = catalog.template.latest;
  const upstream = catalog.modules.find((m) => m.module === module);
  const calls = sortCalls(scan.calls.filter((c) => c.module === module));
  const inTemplate = template.pins[module] !== undefined || template.moduleLayers[module] !== undefined;
  const templateLayer = template.moduleLayers[module];

  const layers = [...new Set(calls.map((c) => c.layer))].sort();
  if (layers.length === 0 && templateLayer) layers.push(templateLayer);

  const layerInfo = new Map(scan.layers.map((l) => [l.layer, l]));
  const accounts = [
    ...new Set(calls.flatMap((c) => layerInfo.get(c.layer)?.accounts ?? [])),
  ].sort();

  let presence: Presence;
  if (calls.length > 0) {
    if (!inTemplate) presence = "not-in-template";
    else presence = accounts.length > 0 ? "present" : "not-enabled";
  } else {
    presence = templateLayer && !layerInfo.has(templateLayer) ? "missing-layer" : "missing-module";
  }

  const versionsInUse = sortVersionsDesc(
    calls.filter((c) => c.exact).map((c) => c.version).filter((v): v is string => !!v),
  );
  const lowest = versionsInUse.length ? versionsInUse[versionsInUse.length - 1]! : null;
  const highest = versionsInUse[0] ?? null;
  const templatePinned = template.pins[module] ?? null;
  const upstreamLatest = upstream?.latest ?? null;
  const vsTemplate = driftLevel(lowest, templatePinned);
  const vsUpstream = driftLevel(lowest, upstreamLatest);

  const updateTargets: UpdateTarget[] = [];
  let blockedReason: string | undefined;

  const notRewritable = calls.find((c) => !c.rewritable);
  if (calls.length === 0) {
    blockedReason = BLOCKED.notCalled;
  } else if (notRewritable) {
    blockedReason = notRewritable.reason ?? BLOCKED.notRewritable;
  } else if (calls.some((c) => c.style === "git")) {
    blockedReason = BLOCKED.git;
  } else if (calls.some((c) => !c.exact || !normaliseVersion(c.version))) {
    blockedReason = BLOCKED.constraint(calls.find((c) => !c.exact || !normaliseVersion(c.version))!.version);
  } else if (lowest && highest) {
    const candidates: { version: string; kind: UpdateTarget["kind"] }[] = [];
    if (templatePinned && parseSemver(templatePinned)) candidates.push({ version: templatePinned, kind: "template" });
    if (templatePinned && upstreamLatest && parseSemver(templatePinned) && parseSemver(upstreamLatest) && cmp(upstreamLatest, templatePinned) > 0) {
      candidates.push({ version: upstreamLatest, kind: "upstream" });
    }
    let sawMajor = false;
    let sawInconsistent = false;
    for (const cand of candidates) {
      const level = driftLevel(lowest, cand.version);
      if (level === "major") sawMajor = true;
      if (!OFFERABLE.has(level)) continue;
      if (cmp(highest, cand.version) > 0) {
        // A call already pins something newer than this target: rewriting all calls would downgrade it.
        sawInconsistent = true;
        continue;
      }
      updateTargets.push({ version: cand.version, kind: cand.kind, level });
    }
    if (updateTargets.length === 0) {
      if (sawMajor) blockedReason = BLOCKED.major;
      else if (sawInconsistent) blockedReason = BLOCKED.inconsistent(versionsInUse);
    }
  }

  const status: ModuleStatus = {
    module,
    description: upstream?.description ?? null,
    layers,
    calls,
    versionsInUse,
    templatePinned,
    upstreamLatest,
    vsTemplate,
    vsUpstream,
    presence,
    accounts,
    updateTargets,
  };
  if (blockedReason) status.blockedReason = blockedReason;
  return status;
}

/** 0 = outdated, 1 = missing, 2 = everything else. */
function sortRank(m: ModuleStatus): number {
  if (m.calls.length > 0 && (BEHIND.has(m.vsTemplate) || BEHIND.has(m.vsUpstream))) return 0;
  if (m.presence === "missing-module" || m.presence === "missing-layer") return 1;
  return 2;
}

export function computeOverview(input: OverviewInput): Overview {
  const { scan, catalog } = input;
  const template = catalog.template.latest;
  const names = new Set<string>([
    ...scan.calls.map((c) => c.module),
    ...Object.keys(template.pins),
    ...Object.keys(template.moduleLayers),
  ]);
  const modules = [...names]
    .map((m) => computeModuleStatus(m, scan, catalog))
    .sort((a, b) => sortRank(a) - sortRank(b) || a.module.localeCompare(b.module));

  return {
    repo: input.repo,
    template: computeTemplateStatus(scan, catalog, input.releases, input.upstream),
    modules,
    catalogRefreshedAt: catalog.refreshedAt,
    scannedAt: input.now,
    commitSha: scan.commitSha,
  };
}

// ---------- template diff ----------

export function categorise(path: string): ChangeCategory {
  if (path.startsWith(".github/workflows/")) return "workflow";
  if (path.startsWith(".github/scripts/") || path.endsWith(".sh")) return "script";
  if (path.toLowerCase().endsWith(".md")) return "docs";
  if (path.startsWith("deployment/layers/")) return "layer";
  if (path.startsWith("deployment/accounts/")) return "accounts";
  return "other";
}

export function computeTemplateDiff(
  customer: RepoScan,
  from: TemplateRelease | null,
  to: TemplateRelease,
  compareUrl: string | null,
): TemplateDiff {
  const c = customer.fileShas;
  const f = from?.fileShas ?? {};
  const t = to.fileShas;
  const paths = new Set([...Object.keys(c), ...Object.keys(f), ...Object.keys(t)].filter(isTemplateTrackedPath));

  const files: TemplateDiffFile[] = [];
  for (const path of [...paths].sort()) {
    const cs = c[path];
    const fs = f[path];
    const ts = t[path];
    let status: TemplateDiffFile["status"] | null = null;
    if (cs === undefined) {
      if (ts !== undefined) status = "added";
    } else if (ts === undefined) {
      if (from && fs !== undefined) status = "removed";
    } else if (cs !== ts) {
      if (from && fs === cs) status = "modified";
      else status = "customised";
    }
    if (status) files.push({ path, status, category: categorise(path) });
  }

  return {
    from: from?.version ?? null,
    to: to.version,
    compareUrl,
    files,
    touchesWorkflows: files.some((x) => x.category === "workflow"),
  };
}

// ---------- update validation ----------

export type UpdateValidation =
  | { ok: true; calls: ModuleCall[]; targets: Record<string, string> }
  | { ok: false; error: string };

export function validateUpdateItems(items: UpdateItem[], overview: Overview): UpdateValidation {
  if (!Array.isArray(items) || items.length === 0) return { ok: false, error: "No updates requested" };
  if (items.length > MAX_UPDATE_ITEMS) return { ok: false, error: `Too many updates in one request (max ${MAX_UPDATE_ITEMS})` };

  const byModule = new Map(overview.modules.map((m) => [m.module, m]));
  const targets: Record<string, string> = {};
  const calls: ModuleCall[] = [];
  for (const item of items as unknown[]) {
    if (!item || typeof item !== "object") return { ok: false, error: "Invalid update item" };
    const { module, targetVersion } = item as Partial<UpdateItem>;
    if (typeof module !== "string" || typeof targetVersion !== "string") return { ok: false, error: "Invalid update item" };
    if (Object.prototype.hasOwnProperty.call(targets, module)) return { ok: false, error: `Duplicate module: ${module}` };
    const status = byModule.get(module);
    if (!status) return { ok: false, error: `Unknown module: ${module}` };
    if (!status.updateTargets.some((t) => t.version === targetVersion)) {
      return { ok: false, error: `${targetVersion} is not an allowed target for ${module}` };
    }
    targets[module] = targetVersion;
    calls.push(...status.calls);
  }
  return { ok: true, calls, targets };
}
