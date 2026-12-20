/**
 * Scan a management repo (customer copy or the upstream template) at one ref:
 * module calls in each layer, layers and the accounts that run them, the template
 * marker, and blob SHAs of template-owned files.
 */
import type { LayerInfo, ModuleCall, RepoScan, TemplateMarker } from "../../shared/api";
import type { RepoReader, TreeEntry } from "../../shared/ports";
import { normaliseVersion } from "../../shared/semver";
import { lexLines, scanModuleCalls, type ScanOptions } from "./hcl-scan";

const LAYERS_PREFIX = "deployment/layers/";
const LAYER_DIR = /^deployment\/layers\/([^/]+)(?:\/|$)/;
const LAYER_TF = /^deployment\/layers\/([^/]+)\/([^/]+\.tf)$/;
const ACCOUNT_TFVARS = /^deployment\/accounts\/(.+)\/([^/]+)\.tfvars$/;
const MARKER_PATH = ".cflz-template.json";
const BLOB_CONCURRENCY = 6;

export async function scanRepo(reader: RepoReader, ref: string, opts: ScanOptions): Promise<RepoScan> {
  const tree = await reader.getTree(ref);
  if (tree.truncated) {
    throw new Error(`The tree of ${reader.owner}/${reader.repo} at ${ref} was truncated by GitHub; cannot scan it reliably`);
  }

  const layerNames = new Set<string>();
  const layerFiles: { entry: TreeEntry; layer: string }[] = [];
  const accountsByLayer = new Map<string, Set<string>>();
  const fileShas: Record<string, string> = {};
  let markerEntry: TreeEntry | undefined;

  for (const entry of tree.entries) {
    const dir = LAYER_DIR.exec(entry.path);
    // A blob directly under deployment/layers (a README) is not a layer.
    if (dir && (entry.type === "tree" || entry.path.length > LAYERS_PREFIX.length + dir[1]!.length)) {
      layerNames.add(dir[1]!);
    }
    if (entry.type !== "blob") continue;

    if (entry.path.startsWith(LAYERS_PREFIX) || entry.path.startsWith(".github/")) fileShas[entry.path] = entry.sha;
    if (entry.path === MARKER_PATH) markerEntry = entry;

    const tf = LAYER_TF.exec(entry.path);
    if (tf) layerFiles.push({ entry, layer: tf[1]! });

    const acct = ACCOUNT_TFVARS.exec(entry.path);
    if (acct) {
      const set = accountsByLayer.get(acct[2]!) ?? new Set<string>();
      set.add(acct[1]!);
      accountsByLayer.set(acct[2]!, set);
    }
  }

  const texts = await mapLimit(layerFiles, BLOB_CONCURRENCY, (f) => reader.getBlobText(f.entry.sha));
  const markerText = markerEntry ? await reader.getBlobText(markerEntry.sha) : null;

  const calls: ModuleCall[] = [];
  const scopes = new Map<string, "platform" | "single" | null>();
  layerFiles.forEach((f, i) => {
    const text = texts[i]!;
    calls.push(...scanModuleCalls(f.entry.path, text, f.layer, opts));
    if (f.entry.path === `${LAYERS_PREFIX}${f.layer}/scope.tf`) scopes.set(f.layer, detectScope(text));
  });
  calls.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));

  const layers: LayerInfo[] = [...layerNames].sort().map((layer) => ({
    layer,
    accounts: [...(accountsByLayer.get(layer) ?? [])].sort(),
    scope: scopes.get(layer) ?? null,
  }));

  return {
    ref: tree.ref,
    commitSha: tree.commitSha,
    treeSha: tree.treeSha,
    calls,
    layers,
    templateMarker: markerText === null ? null : parseTemplateMarker(markerText),
    fileShas,
  };
}

/**
 * The layer's deployment scope from scope.tf: `locals { deployment_scope = "platform" | "single" }`.
 * Comments are ignored (the upstream files explain both values in comments).
 */
export function detectScope(text: string): "platform" | "single" | null {
  for (const line of lexLines(text)) {
    const m = /\bdeployment_scope\s*=\s*"(platform|single)"/.exec(line.code);
    if (m) return m[1] as "platform" | "single";
  }
  return null;
}

/** `.cflz-template.json`: `{ "template": "<owner>/<repo>", "version": "X.Y.Z" }`. Anything else -> null. */
export function parseTemplateMarker(text: string): TemplateMarker | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const { template, version } = data as Record<string, unknown>;
  if (typeof template !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(template)) return null;
  const v = typeof version === "string" ? normaliseVersion(version) : null;
  if (!v) return null;
  return { template, version: v };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
