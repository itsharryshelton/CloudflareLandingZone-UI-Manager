/**
 * Builds the worker's dependencies from env: readers, writer, scan options, and the catalog /
 * overview / template-diff operations the routes and the cron share.
 */
import type { Catalog, Overview, RepoScan, TemplateDiff, TemplateRelease } from "../../shared/api";
import type { PullRequestWriter, RepoReader } from "../../shared/ports";
import { compareUrlFor, computeTemplateDiff } from "../catalog/drift";
import {
  getCachedCatalog,
  getOrBuildOverview,
  loadReleases,
  refreshCatalog,
  releaseKey,
  scanKey,
  SCAN_TTL_SECONDS,
} from "../catalog/refresh";
import { readTemplateRelease } from "../catalog/template";
import type { Env } from "../env";
import { getInstallationToken, type TokenScope } from "../github/app-auth";
import { GitHubClient } from "../github/client";
import { createPullRequestWriter } from "../github/pr-writer";
import { createRepoReader, createUpstreamReader } from "../github/repo-reader";
import type { ScanOptions } from "../scan/hcl-scan";
import { scanRepo } from "../scan/repo-scan";
import { ApiFailure } from "./errors";

export interface Services {
  env: Env;
  kv: KVNamespace;
  scanOptions: ScanOptions;
  upstream: { org: string; templateRepo: string };
  /** Customer management repo, read-only installation token. */
  customerReader: RepoReader;
  /** Upstream template repo (public); installation token with anonymous fallback. */
  templateReader: RepoReader;
  /** Customer repo PR writer, write installation token. Only built when used. */
  writer(): PullRequestWriter;
  fetchFn: typeof fetch;
  now: () => Date;
}

function required(env: Env, name: keyof Env): string {
  const v = env[name];
  const s = typeof v === "string" ? v.trim() : "";
  if (!s || s === "REPLACE") throw new ApiFailure(500, "internal", `Server misconfigured: ${name} is not set.`);
  return s;
}

export interface ServiceOptions {
  /** Defaults to the global fetch, resolved per call (so tests can stub it). */
  fetch?: typeof fetch;
  now?: () => Date;
}

export function createServices(env: Env, opts: ServiceOptions = {}): Services {
  const fetchFn: typeof fetch = opts.fetch ?? ((input, init) => fetch(input, init));
  const owner = required(env, "GITHUB_OWNER");
  const repo = required(env, "GITHUB_REPO");
  const scanOptions: ScanOptions = {
    registryNamespace: required(env, "REGISTRY_NAMESPACE"),
    registryProvider: required(env, "REGISTRY_PROVIDER"),
  };
  const upstream = { org: required(env, "UPSTREAM_ORG"), templateRepo: required(env, "TEMPLATE_REPO") };

  const ghFetch = (input: string, init?: RequestInit) => fetchFn(input, init);
  const client = (scope: TokenScope) =>
    new GitHubClient({ token: () => getInstallationToken(env, env.CACHE, scope, { fetch: ghFetch }), fetch: ghFetch });

  return {
    env,
    kv: env.CACHE,
    scanOptions,
    upstream,
    customerReader: createRepoReader(client("read"), owner, repo),
    templateReader: createUpstreamReader(env, env.CACHE, upstream.org, upstream.templateRepo, { fetch: ghFetch }),
    writer: () => createPullRequestWriter(client("write"), owner, repo),
    fetchFn,
    now: opts.now ?? (() => new Date()),
  };
}

export function refreshCatalogNow(svc: Services): Promise<Catalog> {
  return refreshCatalog({
    kv: svc.kv,
    templateReader: svc.templateReader,
    fetchFn: svc.fetchFn,
    scanOptions: svc.scanOptions,
    scan: scanRepo,
    namespace: svc.scanOptions.registryNamespace,
    provider: svc.scanOptions.registryProvider,
    now: svc.now,
  });
}

/** The cached catalog, or one built now when there is none yet. */
export async function ensureCatalog(svc: Services): Promise<Catalog> {
  return (await getCachedCatalog(svc.kv)) ?? refreshCatalogNow(svc);
}

export function buildOverview(svc: Services, catalog: Catalog, force = false): Promise<Overview> {
  return getOrBuildOverview({
    kv: svc.kv,
    customerReader: svc.customerReader,
    catalog,
    scan: scanRepo,
    scanOptions: svc.scanOptions,
    upstream: svc.upstream,
    now: svc.now,
    force,
  });
}

/** Rebuild the catalog, then the overview. Used by the cron and POST /api/refresh. */
export async function refreshAll(svc: Services): Promise<{ catalog: Catalog; overview: Overview }> {
  const catalog = await refreshCatalogNow(svc);
  const overview = await buildOverview(svc, catalog, true);
  return { catalog, overview };
}

/** The customer's RepoScan at `commitSha`, from KV or scanned now. */
export async function getScan(svc: Services, commitSha: string): Promise<RepoScan> {
  const cached = await svc.kv.get<RepoScan>(scanKey(commitSha), "json");
  if (cached) return cached;
  const scan = await scanRepo(svc.customerReader, commitSha, svc.scanOptions);
  await svc.kv.put(scanKey(scan.commitSha), JSON.stringify(scan), { expirationTtl: SCAN_TTL_SECONDS });
  return scan;
}

/** A template release from KV, read from upstream (and cached) when not there yet. */
async function getRelease(svc: Services, version: string, cached: Map<string, TemplateRelease>): Promise<TemplateRelease> {
  const hit = cached.get(version);
  if (hit) return hit;
  const rel = await readTemplateRelease(svc.templateReader, version, svc.scanOptions, scanRepo);
  await svc.kv.put(releaseKey(version), JSON.stringify(rel));
  return rel;
}

export async function buildTemplateDiff(svc: Services): Promise<TemplateDiff> {
  const catalog = await ensureCatalog(svc);
  const overview = await buildOverview(svc, catalog);
  const latest = catalog.template.latest.version;
  const from = overview.template.customerVersion;

  const releases = await loadReleases(svc.kv, from ? [from, latest] : [latest]);
  const to = releases.get(latest) ?? catalog.template.latest;
  // A marker can name a release the catalog hasn't cached yet; only published tags are read.
  const fromRelease = from && catalog.template.versions.includes(from) ? await getRelease(svc, from, releases) : null;
  const scan = await getScan(svc, overview.commitSha);
  return computeTemplateDiff(scan, fromRelease, to, compareUrlFor(svc.upstream, from, latest));
}
