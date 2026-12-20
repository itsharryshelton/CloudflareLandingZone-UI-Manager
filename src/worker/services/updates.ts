/**
 * POST /api/updates: re-validate against a fresh catalog and scan, rewrite the pins, open (or reuse) a PR.
 */
import type { Me, ModuleStatus, Overview, UpdateItem, UpdateRequest, UpdateResult } from "../../shared/api";
import { normaliseVersion, sortVersionsDesc } from "../../shared/semver";
import { writeAudit } from "../audit";
import { MAX_UPDATE_ITEMS, validateUpdateItems } from "../catalog/drift";
import { BRANCH_PREFIX } from "../github/pr-writer";
import { applyUpdates } from "../scan/rewrite";
import { badRequest, conflict, safeMessage } from "./errors";
import { buildOverview, refreshCatalogNow, type Services } from "./deps";

const MODULE_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

/** Shape-check an untrusted request body. Throws ApiFailure(400). */
export function parseUpdateRequest(body: unknown): UpdateRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Body must be a JSON object");
  const items = (body as { items?: unknown }).items;
  if (!Array.isArray(items) || items.length === 0) throw badRequest("items must be a non-empty array");
  if (items.length > MAX_UPDATE_ITEMS) throw badRequest(`Too many updates in one request (max ${MAX_UPDATE_ITEMS})`);
  const out: UpdateItem[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw badRequest("Each item must be an object");
    const { module, targetVersion } = raw as Record<string, unknown>;
    if (typeof module !== "string" || !MODULE_RE.test(module)) throw badRequest("Invalid module name");
    if (typeof targetVersion !== "string" || !VERSION_RE.test(targetVersion)) {
      throw badRequest(`Invalid target version for ${module}: expected X.Y.Z`);
    }
    out.push({ module, targetVersion });
  }
  return { items: out };
}

function sortItems(items: UpdateItem[]): UpdateItem[] {
  return [...items].sort((a, b) => a.module.localeCompare(b.module) || a.targetVersion.localeCompare(b.targetVersion));
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** `cflz-ui/bump-<module>-<version>` for one item, `cflz-ui/bump-<10 hex of sha256(sorted items)>` for several. */
export async function branchFor(items: UpdateItem[]): Promise<string> {
  const sorted = sortItems(items);
  if (sorted.length === 1) return `${BRANCH_PREFIX}bump-${sorted[0]!.module}-${sorted[0]!.targetVersion}`;
  const key = sorted.map((i) => `${i.module}@${i.targetVersion}`).join("\n");
  return `${BRANCH_PREFIX}bump-${(await sha256Hex(key)).slice(0, 10)}`;
}

export function titleFor(items: UpdateItem[]): string {
  if (items.length === 1) return `Bump lz-${items[0]!.module} to ${items[0]!.targetVersion}`;
  return `Bump ${items.length} CFLZ modules`;
}

/** Escape text for a Markdown table cell / inline text. */
function md(text: string): string {
  return text.replace(/[\\`*_[\]<>|#]/g, (ch) => `\\${ch}`);
}

export interface PlannedItem {
  module: string;
  from: string[];
  to: string;
  kind: "template" | "upstream";
}

export function planItems(items: UpdateItem[], overview: Overview): PlannedItem[] {
  const byModule = new Map<string, ModuleStatus>(overview.modules.map((m) => [m.module, m]));
  return sortItems(items).map((i) => {
    const status = byModule.get(i.module)!;
    const target = status.updateTargets.find((t) => t.version === i.targetVersion)!;
    return { module: i.module, from: status.versionsInUse, to: i.targetVersion, kind: target.kind };
  });
}

export function prBody(plan: PlannedItem[], changedFiles: string[], email: string, upstreamOrg: string, commitSha: string): string {
  const rows = plan.map((p) => {
    const kind = p.kind === "template" ? "template" : "upstream (ahead of template)";
    return `| lz-${md(p.module)} | ${md(p.from.join(", ") || "-")} | ${md(p.to)} | ${kind} |`;
  });
  const links = plan.flatMap((p) => {
    const from = sortVersionsDesc(p.from.map((v) => normaliseVersion(v)).filter((v): v is string => !!v)).at(-1);
    if (!from || from === p.to) return [];
    const url = `https://github.com/${upstreamOrg}/terraform-cloudflare-lz-${p.module}/compare/v${from}...v${p.to}`;
    return [`- lz-${md(p.module)}: [v${from}...v${p.to}](${url})`];
  });
  return [
    "Module version bump opened from the CFLZ UI Manager.",
    "",
    "| Module | From | To | Target |",
    "|---|---|---|---|",
    ...rows,
    "",
    "> **Note:** module pins normally arrive with template releases. Until the next template upgrade, " +
      "this repo deliberately deviates from the template's pins for the modules above.",
    "",
    ...(links.length ? ["Upstream changes:", "", ...links, ""] : []),
    "Changed files:",
    "",
    ...changedFiles.map((f) => `- \`${f}\``),
    "",
    `Based on commit ${commitSha}.`,
    "",
    `Requested by ${md(email)} via CFLZ UI Manager.`,
  ].join("\n");
}

export function commitMessageFor(title: string, plan: PlannedItem[]): string {
  const lines = plan.map((p) => `- lz-${p.module}: ${p.from.join(", ") || "?"} -> ${p.to} (${p.kind})`);
  return `${title}\n\n${lines.join("\n")}\n\n#patch`;
}

/** Runs the update and audits the outcome (success or failure). */
export async function runUpdates(svc: Services, user: Me, body: unknown): Promise<UpdateResult> {
  const req = parseUpdateRequest(body);
  const items = sortItems(req.items);
  try {
    const result = await performUpdates(svc, user, items);
    await writeAudit(svc.env.DB, {
      email: user.email,
      action: "update",
      detail: {
        // The audit view reads items[{ module, from, to }].
        items: result.plan.map((p) => ({ module: p.module, from: p.from.join(", ") || null, to: p.to, kind: p.kind })),
        branch: result.result.branch,
        reused: result.result.reused,
        changedFiles: result.result.changedFiles,
        commitSha: result.commitSha,
      },
      prUrl: result.result.prUrl,
    });
    return result.result;
  } catch (err) {
    console.error("updates: failed", err);
    await writeAudit(svc.env.DB, {
      email: user.email,
      action: "update.failed",
      detail: { items: items.map((i) => ({ module: i.module, to: i.targetVersion })), error: safeMessage(err) },
    });
    throw err;
  }
}

async function performUpdates(
  svc: Services,
  user: Me,
  items: UpdateItem[],
): Promise<{ result: UpdateResult; plan: PlannedItem[]; commitSha: string }> {
  // Never trust cached state for writes: fresh catalog, fresh overview (RepoScan is per commit, so still exact).
  const catalog = await refreshCatalogNow(svc);
  const overview = await buildOverview(svc, catalog, true);

  const v = validateUpdateItems(items, overview);
  if (!v.ok) throw badRequest(v.error);

  const reader = svc.customerReader;
  const paths = [...new Set(v.calls.map((c) => c.file))].sort();
  const files: Record<string, string> = {};
  for (const path of paths) {
    const text = await reader.getFileText(path, overview.commitSha);
    if (text === null) throw conflict(`${path} is missing at ${overview.commitSha.slice(0, 7)}; refresh and try again`);
    files[path] = text;
  }

  let changed: Record<string, string>;
  try {
    changed = applyUpdates(files, v.calls, v.targets);
  } catch (err) {
    throw conflict(`Could not rewrite the pins: ${(err as Error).message}`);
  }
  const changedFiles = Object.keys(changed).sort();
  if (changedFiles.length === 0) throw conflict("Nothing to change: the pins are already at the requested versions");
  // Only files the scan attributed to these module calls may change.
  for (const f of changedFiles) {
    if (!paths.includes(f)) throw conflict(`Refusing to change unexpected file ${f}`);
  }

  const plan = planItems(items, overview);
  const branch = await branchFor(items);
  const title = titleFor(items);
  const pr = await svc.writer().openPullRequest({
    branch,
    baseSha: overview.commitSha,
    title,
    body: prBody(plan, changedFiles, user.email, svc.upstream.org, overview.commitSha),
    commitMessage: commitMessageFor(title, plan),
    changes: changedFiles.map((path) => ({ path, content: changed[path]! })),
  });

  return {
    result: { prUrl: pr.prUrl, prNumber: pr.prNumber, branch, reused: pr.reused, changedFiles },
    plan,
    commitSha: overview.commitSha,
  };
}
