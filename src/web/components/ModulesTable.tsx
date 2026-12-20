import { useMemo, useState } from "react";
import type { DriftLevel, ModuleStatus, UpdateTarget } from "../../shared/api";
import { DriftBadge, PresenceTag, Semver } from "./marks";
import { UpdateMenu } from "./UpdateMenu";

export type Filter = "all" | "outdated" | "missing" | "current";

const BEHIND: ReadonlySet<DriftLevel> = new Set(["patch", "minor", "major"]);
const OK: ReadonlySet<DriftLevel> = new Set(["current", "ahead"]);

export function matchesFilter(m: ModuleStatus, f: Filter): boolean {
  const called = m.versionsInUse.length > 0;
  switch (f) {
    case "all":
      return true;
    case "missing":
      return m.presence !== "present";
    case "outdated":
      return called && (BEHIND.has(m.vsTemplate) || BEHIND.has(m.vsUpstream));
    case "current":
      return m.presence === "present" && OK.has(m.vsTemplate) && OK.has(m.vsUpstream);
  }
}

const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "outdated", label: "Outdated" },
  { id: "missing", label: "Missing" },
  { id: "current", label: "Current" },
];

/** A module bump the user is about to confirm. */
export interface Draft {
  module: string;
  from: string[];
  targets: UpdateTarget[];
  chosen: string;
}

export function draftFor(m: ModuleStatus, pick?: UpdateTarget): Draft | null {
  const first = m.updateTargets.find((t) => t.kind === "template") ?? m.updateTargets[0];
  const chosen = pick ?? first;
  if (!chosen) return null;
  return { module: m.module, from: m.versionsInUse, targets: m.updateTargets, chosen: chosen.version };
}

export function ModulesTable({
  modules,
  isAdmin,
  onUpdate,
  selected,
  onSelect,
}: {
  modules: ModuleStatus[];
  isAdmin: boolean;
  onUpdate: (drafts: Draft[]) => void;
  selected: ReadonlySet<string>;
  onSelect: (next: Set<string>) => void;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");

  const counts = useMemo(
    () => Object.fromEntries(FILTERS.map((f) => [f.id, modules.filter((m) => matchesFilter(m, f.id)).length])) as Record<Filter, number>,
    [modules],
  );

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return modules.filter(
      (m) =>
        matchesFilter(m, filter) &&
        (!q ||
          m.module.includes(q) ||
          (m.description ?? "").toLowerCase().includes(q) ||
          m.layers.some((l) => l.toLowerCase().includes(q))),
    );
  }, [modules, filter, query]);

  const selectable = rows.filter((m) => m.updateTargets.length > 0);
  const selectedHere = selectable.filter((m) => selected.has(m.module));
  const allChecked = selectable.length > 0 && selectedHere.length === selectable.length;
  const someChecked = selectedHere.length > 0 && !allChecked;
  const selectedModules = modules.filter((m) => selected.has(m.module) && m.updateTargets.length > 0);

  function toggle(module: string, on: boolean) {
    const next = new Set(selected);
    if (on) next.add(module);
    else next.delete(module);
    onSelect(next);
  }

  function toggleAll(on: boolean) {
    const next = new Set(selected);
    for (const m of selectable) {
      if (on) next.add(m.module);
      else next.delete(m.module);
    }
    onSelect(next);
  }

  const colCount = isAdmin ? 11 : 10;

  return (
    <section className="modules" aria-labelledby="modules-h">
      <div className="section-head">
        <h2 id="modules-h">Modules</h2>
        <p className="section-sub">
          Each module your repo calls, against the pin in the latest template and the newest published version.
        </p>
      </div>

      <div className="toolbar">
        <div className="filters" role="group" aria-label="Show">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
              {f.label} <span className="count">{counts[f.id]}</span>
            </button>
          ))}
        </div>
        <label className="search">
          <span className="visually-hidden">Search modules</span>
          <input
            type="search"
            placeholder="Search modules or layers"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {isAdmin ? (
          <button
            type="button"
            className="btn btn-primary"
            disabled={selectedModules.length === 0}
            onClick={() => onUpdate(selectedModules.map((m) => draftFor(m)).filter((d): d is Draft => d !== null))}
          >
            Update selected{selectedModules.length > 0 ? ` (${selectedModules.length})` : ""}
          </button>
        ) : null}
      </div>

      <div className="table-wrap" tabIndex={0} role="region" aria-labelledby="modules-h">
        <table className="grid">
          <thead>
            <tr>
              {isAdmin ? (
                <th scope="col" className="col-check">
                  <input
                    type="checkbox"
                    aria-label="Select all updatable modules shown"
                    checked={allChecked}
                    disabled={selectable.length === 0}
                    ref={(el) => {
                      if (el) el.indeterminate = someChecked;
                    }}
                    onChange={(e) => toggleAll(e.target.checked)}
                  />
                </th>
              ) : null}
              <th scope="col">Module</th>
              <th scope="col">Layers</th>
              <th scope="col" className="num">
                Accounts
              </th>
              <th scope="col">In use</th>
              <th scope="col">Template pin</th>
              <th scope="col">Newest</th>
              <th scope="col">vs template</th>
              <th scope="col">vs newest</th>
              <th scope="col">Presence</th>
              <th scope="col">{isAdmin ? "Update" : "Notes"}</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={colCount} className="empty-row">
                  {modules.length === 0
                    ? "No upstream module calls found under deployment/layers."
                    : "No modules match. Clear the search or pick another filter."}
                </td>
              </tr>
            ) : (
              rows.map((m) => <Row key={m.module} m={m} isAdmin={isAdmin} selected={selected.has(m.module)} onToggle={toggle} onUpdate={onUpdate} />)
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Row({
  m,
  isAdmin,
  selected,
  onToggle,
  onUpdate,
}: {
  m: ModuleStatus;
  isAdmin: boolean;
  selected: boolean;
  onToggle: (module: string, on: boolean) => void;
  onUpdate: (drafts: Draft[]) => void;
}) {
  const inconsistent = m.versionsInUse.length > 1;
  const canUpdate = m.updateTargets.length > 0;
  const current = m.versionsInUse.length === 1 ? m.versionsInUse[0] : null;
  return (
    <tr data-presence={m.presence} data-selected={selected || undefined}>
      {isAdmin ? (
        <td className="col-check">
          {canUpdate ? (
            <input
              type="checkbox"
              aria-label={`Select ${m.module}`}
              checked={selected}
              onChange={(e) => onToggle(m.module, e.target.checked)}
            />
          ) : null}
        </td>
      ) : null}
      <th scope="row" className="col-module">
        <code className="module-name">{m.module}</code>
        {m.description ? <span className="module-desc">{m.description}</span> : null}
      </th>
      <td className="col-layers">{m.layers.length ? m.layers.join(", ") : <span className="muted">none</span>}</td>
      <td className="num">{m.accounts.length}</td>
      <td className="col-inuse">
        {m.versionsInUse.length === 0 ? (
          <span className="muted">not called</span>
        ) : (
          <span className="inuse">
            {m.versionsInUse.map((v) => (
              <Semver key={v} version={v} />
            ))}
            {inconsistent ? (
              <span className="inconsistent" title="Different blocks pin different versions">
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
                  <path d="M6 1.5 11 10.5H1Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
                  <path d="M6 5v2.5M6 8.8v.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                </svg>
                Inconsistent
              </span>
            ) : null}
          </span>
        )}
      </td>
      <td>
        <Semver version={m.templatePinned} compare={current} level={m.vsTemplate} />
      </td>
      <td>
        <Semver version={m.upstreamLatest} compare={current} level={m.vsUpstream} />
      </td>
      <td>{m.versionsInUse.length ? <DriftBadge level={m.vsTemplate} against="against the template pin" /> : <span className="muted">n/a</span>}</td>
      <td>{m.versionsInUse.length ? <DriftBadge level={m.vsUpstream} against="against the newest version" /> : <span className="muted">n/a</span>}</td>
      <td>
        <PresenceTag presence={m.presence} />
      </td>
      <td className="col-action">
        {isAdmin && canUpdate ? (
          <UpdateMenu
            module={m.module}
            targets={m.updateTargets}
            onPick={(t) => {
              const d = draftFor(m, t);
              if (d) onUpdate([d]);
            }}
          />
        ) : m.blockedReason ? (
          <span className="blocked">{m.blockedReason}</span>
        ) : null}
      </td>
    </tr>
  );
}
