/**
 * Audit log in D1. Table (migrations/0001_audit.sql):
 *   audit(id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, email TEXT NOT NULL,
 *         action TEXT NOT NULL, detail TEXT NOT NULL, pr_url TEXT)
 *
 * Writing never throws: a failed audit write is logged and the request carries on.
 */
import type { AuditEntry } from "../shared/api";

export const AUDIT_LIST_LIMIT = 200;

export interface AuditRecord {
  email: string;
  action: string;
  detail: unknown;
  prUrl?: string | null;
  /** ISO timestamp; defaults to now. */
  at?: string;
}

export async function writeAudit(db: D1Database | undefined, rec: AuditRecord): Promise<boolean> {
  if (!db) {
    console.error("audit: DB binding missing; entry not written", rec.action);
    return false;
  }
  try {
    await db
      .prepare("INSERT INTO audit (at, email, action, detail, pr_url) VALUES (?1, ?2, ?3, ?4, ?5)")
      .bind(rec.at ?? new Date().toISOString(), rec.email, rec.action, JSON.stringify(rec.detail ?? null), rec.prUrl ?? null)
      .run();
    return true;
  } catch (err) {
    console.error("audit: write failed", rec.action, err);
    return false;
  }
}

interface AuditRow {
  id: number;
  at: string;
  email: string;
  action: string;
  detail: string;
  pr_url: string | null;
}

/** Newest first, at most `limit` (capped at AUDIT_LIST_LIMIT). */
export async function listAudit(db: D1Database, limit = AUDIT_LIST_LIMIT): Promise<AuditEntry[]> {
  const n = Math.max(1, Math.min(AUDIT_LIST_LIMIT, Math.floor(limit)));
  const { results } = await db
    .prepare("SELECT id, at, email, action, detail, pr_url FROM audit ORDER BY id DESC LIMIT ?1")
    .bind(n)
    .all<AuditRow>();
  return (results ?? []).map((r) => {
    let detail: unknown = r.detail;
    try {
      detail = JSON.parse(r.detail);
    } catch {
      // keep the raw text
    }
    return { id: r.id, at: r.at, email: r.email, action: r.action, detail, prUrl: r.pr_url ?? null };
  });
}
