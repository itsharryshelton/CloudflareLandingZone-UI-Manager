/**
 * Catalog refresh and overview build, with KV caching. All I/O is injected.
 *
 * KV keys:
 *   catalog:v1                    Catalog (no TTL; replaced on each refresh)
 *   template-release:v1:<version> TemplateRelease (no TTL; tags are immutable)
 *   scan:v1:<commitSha>           RepoScan of the customer repo (TTL 1 day)
 *   overview:v1                   Overview (no TTL; rebuilt when head or catalog changes)
 */
import type { Catalog, Overview, RepoScan, TemplateRelease } from "../../shared/api";
import type { RepoReader } from "../../shared/ports";
import { sortVersionsDesc } from "../../shared/semver";
import type { ScanOptions } from "../scan/hcl-scan";
import type { scanRepo } from "../scan/repo-scan";
import { computeOverview } from "./drift";
import { listRegistryModules } from "./registry";
import { readTemplateRelease } from "./template";

export const CATALOG_KEY = "catalog:v1";
export const OVERVIEW_KEY = "overview:v1";
export const releaseKey = (version: string) => `template-release:v1:${version}`;
export const scanKey = (commitSha: string) => `scan:v1:${commitSha}`;
export const SCAN_TTL_SECONDS = 86_400;
/** Fresh template reads per refresh, so anonymous GitHub fallbacks stay well under 60 requests/hour. */
export const MAX_FRESH_RELEASES_PER_RUN = 5;

export interface RefreshDeps {
  kv: KVNamespace;
  templateReader: RepoReader;
  fetchFn: typeof fetch;
  scanOptions: ScanOptions;
  scan: typeof scanRepo;
  /** Registry namespace, e.g. "CloudflareLandingZone". */
  namespace: string;
  /** Registry provider, e.g. "cloudflare". */
  provider: string;
  now?: () => Date;
}

export async function getCachedCatalog(kv: KVNamespace): Promise<Catalog | null> {
  return kv.get<Catalog>(CATALOG_KEY, "json");
}

/** Cached template releases for `versions`; versions not cached yet are simply absent. */
export async function loadReleases(kv: KVNamespace, versions: string[]): Promise<Map<string, TemplateRelease>> {
  const entries = await Promise.all(
    versions.map(async (v) => [v, await kv.get<TemplateRelease>(releaseKey(v), "json")] as const),
  );
  const out = new Map<string, TemplateRelease>();
  for (const [v, rel] of entries) if (rel) out.set(v, rel);
  return out;
}

export async function refreshCatalog(deps: RefreshDeps): Promise<Catalog> {
  const now = deps.now ?? (() => new Date());
  const [modules, tags] = await Promise.all([
    listRegistryModules(deps.namespace, deps.provider, deps.fetchFn),
    deps.templateReader.listSemverTags(),
  ]);
  const versions = sortVersionsDesc(tags);
  const latestVersion = versions[0];
  if (!latestVersion) {
    throw new Error(`No vX.Y.Z tags on ${deps.templateReader.owner}/${deps.templateReader.repo}`);
  }

  const cached = await loadReleases(deps.kv, versions);
  // Highest first, so the latest is always among the fresh reads when it is missing.
  const missing = versions.filter((v) => !cached.has(v)).slice(0, MAX_FRESH_RELEASES_PER_RUN);
  for (const v of missing) {
    try {
      const rel = await readTemplateRelease(deps.templateReader, v, deps.scanOptions, deps.scan);
      await deps.kv.put(releaseKey(v), JSON.stringify(rel));
      cached.set(v, rel);
    } catch (err) {
      // The latest is required; older releases only feed inference and are retried next run.
      if (v === latestVersion) throw err;
    }
  }

  const latest = cached.get(latestVersion)!;
  const catalog: Catalog = {
    refreshedAt: now().toISOString(),
    modules,
    template: { versions, latest },
  };
  await deps.kv.put(CATALOG_KEY, JSON.stringify(catalog));
  return catalog;
}

export interface OverviewDeps {
  kv: KVNamespace;
  customerReader: RepoReader;
  catalog: Catalog;
  scan: typeof scanRepo;
  scanOptions: ScanOptions;
  upstream: { org: string; templateRepo: string };
  now?: () => Date;
  /** Ignore the cached Overview (the cached RepoScan for the same commit is still used). */
  force?: boolean;
}

/**
 * Serve the cached Overview unless the customer's default-branch head or the catalog changed.
 * The repo is rescanned only for a commit not already scanned (RepoScan cached per commit sha).
 */
export async function getOrBuildOverview(deps: OverviewDeps): Promise<Overview> {
  const now = deps.now ?? (() => new Date());
  const reader = deps.customerReader;
  const defaultBranch = await reader.getDefaultBranch();
  // RepoReader has no cheaper head lookup; the tree call returns the head commit sha.
  const head = await reader.getTree(defaultBranch);
  const commitSha = head.commitSha;

  if (!deps.force) {
    const cachedOverview = await deps.kv.get<Overview>(OVERVIEW_KEY, "json");
    if (
      cachedOverview &&
      cachedOverview.commitSha === commitSha &&
      cachedOverview.catalogRefreshedAt === deps.catalog.refreshedAt &&
      cachedOverview.repo.defaultBranch === defaultBranch
    ) {
      return cachedOverview;
    }
  }

  let scan = await deps.kv.get<RepoScan>(scanKey(commitSha), "json");
  if (!scan) {
    scan = (await deps.scan(reader, commitSha, deps.scanOptions)) as RepoScan;
    await deps.kv.put(scanKey(scan.commitSha), JSON.stringify(scan), { expirationTtl: SCAN_TTL_SECONDS });
  }

  const releases = await loadReleases(deps.kv, deps.catalog.template.versions);
  const latest = deps.catalog.template.latest;
  if (!releases.has(latest.version)) releases.set(latest.version, latest);

  const overview = computeOverview({
    scan,
    catalog: deps.catalog,
    releases,
    repo: {
      owner: reader.owner,
      name: reader.repo,
      defaultBranch,
      url: `https://github.com/${reader.owner}/${reader.repo}`,
    },
    upstream: deps.upstream,
    now: now().toISOString(),
  });
  await deps.kv.put(OVERVIEW_KEY, JSON.stringify(overview));
  return overview;
}
