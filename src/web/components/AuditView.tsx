import { useCallback } from "react";
import type { AuditEntry } from "../../shared/api";
import type { Api } from "../api";
import { safeHref, Time } from "./marks";
import { ErrorState, Loading, useLoad } from "./states";

interface ItemDetail {
  module: string;
  from?: string | null;
  to: string;
}

function itemsOf(detail: unknown): ItemDetail[] | null {
  if (typeof detail !== "object" || detail === null) return null;
  const items = (detail as { items?: unknown }).items;
  if (!Array.isArray(items)) return null;
  const out: ItemDetail[] = [];
  for (const it of items) {
    if (typeof it !== "object" || it === null) return null;
    const r = it as Record<string, unknown>;
    const to = r.to ?? r.targetVersion;
    if (typeof r.module !== "string" || typeof to !== "string") return null;
    out.push({ module: r.module, from: typeof r.from === "string" ? r.from : null, to });
  }
  return out;
}

function Detail({ entry }: { entry: AuditEntry }) {
  const items = itemsOf(entry.detail);
  if (items) {
    return (
      <ul className="audit-items">
        {items.map((it) => (
          <li key={it.module}>
            <code>{it.module}</code> {it.from ? `${it.from} to ${it.to}` : `to ${it.to}`}
          </li>
        ))}
      </ul>
    );
  }
  const isEmpty = typeof entry.detail === "object" && entry.detail !== null && Object.keys(entry.detail).length === 0;
  if (entry.detail == null || isEmpty) return <span className="muted">none</span>;
  return <code className="audit-raw">{JSON.stringify(entry.detail)}</code>;
}

const ACTION_TEXT: Record<string, string> = { update: "Opened update PR", refresh: "Refreshed" };

export function AuditView({ api }: { api: Api }) {
  const fetchAudit = useCallback(() => api.audit(), [api]);
  const [load, reload, busy] = useLoad(fetchAudit);

  return (
    <section className="audit" aria-labelledby="audit-h">
      <div className="section-head">
        <h2 id="audit-h">Audit log</h2>
        <p className="section-sub">Refreshes and pull requests started from this app, newest first.</p>
        <button type="button" className="btn btn-small" onClick={() => void reload()} disabled={busy}>
          {busy ? "Loading…" : "Reload"}
        </button>
      </div>
      {load.state === "loading" ? <Loading label="Loading the audit log…" /> : null}
      {load.state === "error" ? <ErrorState error={load.error} onRetry={() => void reload()} /> : null}
      {load.state === "ready" && load.data.length === 0 ? (
        <p className="empty">Nothing yet. Refreshes and update pull requests appear here.</p>
      ) : null}
      {load.state === "ready" && load.data.length > 0 ? (
        <div className="table-wrap" tabIndex={0} role="region" aria-labelledby="audit-h">
          <table className="grid">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Who</th>
                <th scope="col">Action</th>
                <th scope="col">Detail</th>
                <th scope="col">Pull request</th>
              </tr>
            </thead>
            <tbody>
              {load.data.map((e) => (
                <tr key={e.id}>
                  <td className="nowrap">
                    <Time iso={e.at} />
                  </td>
                  <td>{e.email}</td>
                  <td>{ACTION_TEXT[e.action] ?? e.action}</td>
                  <td>
                    <Detail entry={e} />
                  </td>
                  <td>
                    {safeHref(e.prUrl) ? (
                      <a href={safeHref(e.prUrl)} target="_blank" rel="noreferrer">
                        #{(e.prUrl ?? "").split("/").pop()}
                      </a>
                    ) : (
                      <span className="muted">none</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
