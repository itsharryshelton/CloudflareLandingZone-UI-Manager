/**
 * Infer which template release a customer copy was taken from, when it has no `.cflz-template.json`.
 */
import type { RepoScan, TemplateRelease } from "../../shared/api";
import { compareSemver, parseSemver } from "../../shared/semver";
import { derivePins, trackedShas } from "./template";

export const FILE_WEIGHT = 0.7;
export const PIN_WEIGHT = 0.3;
export const MIN_CONFIDENCE = 0.3;

export interface ReleaseScore {
  version: string;
  score: number;
  fileScore: number;
  pinScore: number;
}

/** Score one release against the customer scan (0..1). */
export function scoreRelease(customer: RepoScan, customerPins: Record<string, string>, release: TemplateRelease): ReleaseScore {
  const cShas = trackedShas(customer.fileShas);
  const rShas = trackedShas(release.fileShas);
  const paths = new Set([...Object.keys(cShas), ...Object.keys(rShas)]);
  let fileMatches = 0;
  for (const p of paths) if (cShas[p] !== undefined && cShas[p] === rShas[p]) fileMatches++;
  const fileScore = paths.size ? fileMatches / paths.size : 0;

  const modules = new Set([...Object.keys(customerPins), ...Object.keys(release.pins)]);
  let pinMatches = 0;
  for (const m of modules) if (customerPins[m] !== undefined && customerPins[m] === release.pins[m]) pinMatches++;
  const pinScore = modules.size ? pinMatches / modules.size : 0;

  const score = Math.round((FILE_WEIGHT * fileScore + PIN_WEIGHT * pinScore) * 10_000) / 10_000;
  return { version: release.version, score, fileScore, pinScore };
}

export function inferTemplateVersion(
  customer: RepoScan,
  releases: TemplateRelease[],
): { version: string | null; confidence: number } {
  const customerPins = derivePins(customer.calls);
  let best: ReleaseScore | null = null;
  for (const release of releases) {
    const s = scoreRelease(customer, customerPins, release);
    if (!best || s.score > best.score || (s.score === best.score && isHigher(s.version, best.version))) best = s;
  }
  if (!best) return { version: null, confidence: 0 };
  if (best.score < MIN_CONFIDENCE) return { version: null, confidence: best.score };
  return { version: best.version, confidence: best.score };
}

function isHigher(a: string, b: string): boolean {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa) return false;
  if (!pb) return true;
  return compareSemver(pa, pb) > 0;
}
