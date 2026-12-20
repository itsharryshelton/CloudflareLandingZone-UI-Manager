import type { Me, Overview } from "../../shared/api";
import { safeHref, Time } from "./marks";

export type View = "overview" | "audit";

export function Header({
  me,
  overview,
  view,
  onView,
  onRefresh,
  refreshing,
  refreshError,
  mock,
}: {
  me: Me;
  overview: Overview | null;
  view: View;
  onView: (v: View) => void;
  onRefresh: () => void;
  refreshing: boolean;
  refreshError: string | null;
  mock: boolean;
}) {
  const isAdmin = me.role === "admin";
  return (
    <header className="masthead">
      <div className="masthead-inner">
        <div className="masthead-id">
          <p className="product">Landing Zone drift</p>
          {overview ? (
            <a className="repo" href={safeHref(overview.repo.url)} target="_blank" rel="noreferrer">
              <span className="repo-owner">{overview.repo.owner}/</span>
              <span className="repo-name">{overview.repo.name}</span>
            </a>
          ) : (
            <span className="repo repo-pending">Loading repository…</span>
          )}
          {mock ? <span className="mock-flag">Mock data</span> : null}
        </div>

        <div className="masthead-meta">
          {overview ? (
            <p className="sync" aria-live="polite">
              {refreshing ? (
                "Refreshing…"
              ) : (
                <>
                  Refreshed <Time iso={overview.catalogRefreshedAt} />
                  <span className="sync-commit" title={`Scanned at commit ${overview.commitSha}`}>
                    {" "}at <code>{overview.commitSha.slice(0, 7)}</code>
                  </span>
                </>
              )}
            </p>
          ) : null}
          {isAdmin ? (
            <button type="button" className="btn" onClick={onRefresh} disabled={refreshing} aria-busy={refreshing}>
              {refreshing ? "Refreshing…" : "Refresh"}
            </button>
          ) : null}
          <p className="who">
            <span className="who-email">{me.email}</span>
            <span className="role" data-role={me.role}>
              {me.role === "admin" ? "Admin" : "Reader"}
            </span>
          </p>
        </div>
      </div>

      {refreshError ? (
        <p className="masthead-error" role="alert">
          Refresh failed: {refreshError}
        </p>
      ) : null}

      {isAdmin ? (
        <nav className="views" aria-label="Views">
          <button type="button" aria-current={view === "overview" ? "page" : undefined} onClick={() => onView("overview")}>
            Overview
          </button>
          <button type="button" aria-current={view === "audit" ? "page" : undefined} onClick={() => onView("audit")}>
            Audit log
          </button>
        </nav>
      ) : null}
    </header>
  );
}
