import type { DriftLevel } from "./api";

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
}

const STRICT = /^v?(\d+)\.(\d+)\.(\d+)$/;

/** Parse strict X.Y.Z or vX.Y.Z. Anything else (ranges, prereleases) -> null. */
export function parseSemver(input: string | null | undefined): SemVer | null {
  if (!input) return null;
  const m = STRICT.exec(input.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

/** "v1.2.3" -> "1.2.3"; null when not strict semver. */
export function normaliseVersion(input: string | null | undefined): string | null {
  const v = parseSemver(input);
  return v ? `${v.major}.${v.minor}.${v.patch}` : null;
}

export function compareSemver(a: SemVer, b: SemVer): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/** Sort version strings highest first; drops non-strict values. */
export function sortVersionsDesc(versions: Iterable<string>): string[] {
  const seen = new Set<string>();
  const parsed: { s: string; v: SemVer }[] = [];
  for (const raw of versions) {
    const s = normaliseVersion(raw);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    parsed.push({ s, v: parseSemver(s)! });
  }
  return parsed.sort((x, y) => compareSemver(y.v, x.v)).map((p) => p.s);
}

/** How far `current` is behind `target`. */
export function driftLevel(current: string | null | undefined, target: string | null | undefined): DriftLevel {
  const c = parseSemver(current);
  const t = parseSemver(target);
  if (!c || !t) return "unknown";
  const cmp = compareSemver(c, t);
  if (cmp === 0) return "current";
  if (cmp > 0) return "ahead";
  if (c.major !== t.major) return "major";
  if (c.minor !== t.minor) return "minor";
  return "patch";
}
