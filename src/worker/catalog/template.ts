/**
 * Template releases: one tagged cflz-management release, read once at its tag and cached forever.
 */
import type { ModuleCall, RepoScan, TemplateRelease } from "../../shared/api";
import type { RepoReader } from "../../shared/ports";
import { normaliseVersion } from "../../shared/semver";
import { extractModuleLayers, extractPins, type ScanOptions } from "../scan/hcl-scan";
import type { scanRepo } from "../scan/repo-scan";

/** Path prefixes whose blob SHAs are compared for inference and template diffs. */
export const TEMPLATE_PATH_PREFIXES = ["deployment/layers/", ".github/"] as const;

export function isTemplateTrackedPath(path: string): boolean {
  return TEMPLATE_PATH_PREFIXES.some((p) => path.startsWith(p));
}

/** Only the template-tracked paths of a path -> sha map. */
export function trackedShas(fileShas: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [path, sha] of Object.entries(fileShas)) if (isTemplateTrackedPath(path)) out[path] = sha;
  return out;
}

/** module -> exact pinned version; when a module is pinned at several exact versions, the highest. */
export const derivePins: (calls: ModuleCall[]) => Record<string, string> = extractPins;

/** module -> layer calling it; when several layers call it, the alphabetically first (deterministic). */
export const deriveModuleLayers: (calls: ModuleCall[]) => Record<string, string> = extractModuleLayers;

/** Build a TemplateRelease from a scan of the template repo at that release's tag. */
export function releaseFromScan(version: string, scan: RepoScan): TemplateRelease {
  const layers = new Set<string>(scan.layers.map((l) => l.layer));
  for (const c of scan.calls) layers.add(c.layer);
  return {
    version,
    pins: derivePins(scan.calls),
    moduleLayers: deriveModuleLayers(scan.calls),
    layers: [...layers].sort(),
    fileShas: trackedShas(scan.fileShas),
  };
}

/** Read the template at tag `v<version>` and summarise it. */
export async function readTemplateRelease(
  reader: RepoReader,
  version: string,
  opts: ScanOptions,
  scan: typeof scanRepo,
): Promise<TemplateRelease> {
  const v = normaliseVersion(version);
  if (!v) throw new Error(`Not a strict semver template version: ${version}`);
  const result: RepoScan = await scan(reader, `v${v}`, opts);
  return releaseFromScan(v, result);
}
