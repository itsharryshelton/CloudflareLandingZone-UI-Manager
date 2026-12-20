import type { Role } from "../../shared/api";
import type { Env } from "../env";

export type RoleVars = Pick<Env, "ADMIN_GROUPS" | "ADMIN_EMAILS" | "READ_GROUPS" | "READ_EMAILS">;

/** Splits a comma-separated var into trimmed, lowercased, non-empty entries. */
export function parseList(value: string | undefined | null): Set<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * admin  – email in ADMIN_EMAILS or any group in ADMIN_GROUPS
 * reader – READ_GROUPS and READ_EMAILS both empty (everyone Access lets in), or a match in either
 * null   – no access (403)
 */
export function resolveRole(email: string, groups: readonly string[], env: RoleVars): Role | null {
  const e = email.trim().toLowerCase();
  const g = groups.map((x) => x.trim().toLowerCase()).filter(Boolean);

  const adminEmails = parseList(env.ADMIN_EMAILS);
  const adminGroups = parseList(env.ADMIN_GROUPS);
  if ((e && adminEmails.has(e)) || g.some((x) => adminGroups.has(x))) return "admin";

  const readEmails = parseList(env.READ_EMAILS);
  const readGroups = parseList(env.READ_GROUPS);
  if (readEmails.size === 0 && readGroups.size === 0) return "reader";
  if ((e && readEmails.has(e)) || g.some((x) => readGroups.has(x))) return "reader";

  return null;
}
