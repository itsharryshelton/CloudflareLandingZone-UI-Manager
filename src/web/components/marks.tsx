import type { DriftLevel, Presence } from "../../shared/api";
import { parseSemver } from "../../shared/semver";

const DRIFT_TEXT: Record<DriftLevel, string> = {
  current: "Current",
  patch: "Patch behind",
  minor: "Minor behind",
  major: "Major behind",
  ahead: "Ahead",
  unknown: "Unknown",
};

export function driftText(level: DriftLevel): string {
  return DRIFT_TEXT[level];
}

/** Severity glyph: bars for how far behind, a tick for current, a caret for ahead, a ring for unknown. */
function DriftGlyph({ level }: { level: DriftLevel }) {
  const common = { width: 12, height: 12, viewBox: "0 0 12 12", "aria-hidden": true, focusable: false } as const;
  switch (level) {
    case "current":
      return (
        <svg {...common}>
          <path d="M2.5 6.5 5 9l4.5-6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "ahead":
      return (
        <svg {...common}>
          <path d="M2.5 8 6 4l3.5 4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "unknown":
      return (
        <svg {...common}>
          <circle cx="6" cy="6" r="3.6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2 1.6" />
        </svg>
      );
    default: {
      const filled = level === "patch" ? 1 : level === "minor" ? 2 : 3;
      return (
        <svg {...common}>
          {[0, 1, 2].map((i) => (
            <rect
              key={i}
              x={1 + i * 3.7}
              y={8 - i * 2.5}
              width="2.6"
              height={3 + i * 2.5}
              rx="0.6"
              fill="currentColor"
              opacity={i < filled ? 1 : 0.22}
            />
          ))}
        </svg>
      );
    }
  }
}

export function DriftBadge({ level, against }: { level: DriftLevel; against?: string }) {
  const label = against ? `${DRIFT_TEXT[level]} ${against}` : DRIFT_TEXT[level];
  return (
    <span className="drift" data-level={level} title={label}>
      <DriftGlyph level={level} />
      <span>{DRIFT_TEXT[level]}</span>
      {against ? <span className="visually-hidden"> {against}</span> : null}
    </span>
  );
}

/**
 * A version with the component that differs from `compare` marked:
 * the motif of the app. 1.0.2 against 2.0.0 marks the "1".
 */
export function Semver({
  version,
  compare,
  level,
}: {
  version: string | null;
  compare?: string | null;
  level?: DriftLevel;
}) {
  if (!version) return <span className="semver semver-none">none</span>;
  const v = parseSemver(version);
  const c = parseSemver(compare ?? null);
  if (!v) return <span className="semver semver-raw">{version}</span>;
  const parts = [v.major, v.minor, v.patch];
  const other = c ? [c.major, c.minor, c.patch] : null;
  const diffAt = other ? parts.findIndex((p, i) => p !== other[i]) : -1;
  return (
    <span className="semver" data-level={diffAt >= 0 ? level : undefined}>
      {parts.map((p, i) => (
        <span key={i} className="semver-part">
          {i > 0 ? <span className="semver-dot">.</span> : null}
          {i === diffAt ? <mark>{p}</mark> : p}
        </span>
      ))}
    </span>
  );
}

const PRESENCE_TEXT: Record<Presence, string> = {
  present: "In use",
  "not-enabled": "Not enabled",
  "missing-module": "Missing module",
  "missing-layer": "Missing layer",
  "not-in-template": "Not in template",
};

export function presenceText(p: Presence): string {
  return PRESENCE_TEXT[p];
}

export function PresenceTag({ presence }: { presence: Presence }) {
  return (
    <span className="presence" data-presence={presence}>
      {PRESENCE_TEXT[presence]}
    </span>
  );
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const dtf = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function relativeTime(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const s = Math.round((t - now) / 1000);
  const abs = Math.abs(s);
  if (abs < 45) return "just now";
  if (abs < 3600) return rtf.format(Math.round(s / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(s / 3600), "hour");
  if (abs < 86400 * 30) return rtf.format(Math.round(s / 86400), "day");
  return dtf.format(t);
}

export function Time({ iso }: { iso: string }) {
  const t = Date.parse(iso);
  return (
    <time dateTime={iso} title={Number.isNaN(t) ? iso : dtf.format(t)}>
      {relativeTime(iso)}
    </time>
  );
}

/** Only https links from the API are rendered as links (guards against javascript: and similar). */
export function safeHref(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}
