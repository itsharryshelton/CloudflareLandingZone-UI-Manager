/**
 * Terraform Registry client (public, unauthenticated).
 *
 * Shapes, per https://developer.hashicorp.com/terraform/registry/api-docs:
 *   GET /v1/modules/:namespace
 *     { meta: { limit, current_offset, next_offset?, prev_offset?, next_url? },
 *       modules: [{ id, owner, namespace, name, version, provider, description, source, published_at, downloads, verified }] }
 *     next_url is relative ("/v1/modules/...?...&offset=N"); next_offset is present only when more results exist.
 *   GET /v1/modules/:namespace/:name/:provider/versions
 *     { modules: [{ source: "ns/name/provider", versions: [{ version, submodules, root }] }] }
 *     The requested module is first; later entries are dependencies. No pagination.
 */
import type { UpstreamModule } from "../../shared/api";
import { sortVersionsDesc } from "../../shared/semver";

export const REGISTRY_BASE = "https://registry.terraform.io";
const PAGE_LIMIT = 100;
/** Safety stop for pagination loops. */
const MAX_PAGES = 50;
const VERSION_CONCURRENCY = 6;
const MODULE_PREFIX = "lz-";

export type FetchFn = typeof fetch;

export class RegistryError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "RegistryError";
  }
}

interface RegistryListResponse {
  meta?: {
    limit?: number;
    current_offset?: number;
    next_offset?: number;
    prev_offset?: number;
    next_url?: string;
  };
  modules?: RegistryListModule[];
}

interface RegistryListModule {
  id?: string;
  namespace?: string;
  name?: string;
  provider?: string;
  version?: string;
  description?: string | null;
  source?: string;
}

interface RegistryVersionsResponse {
  modules?: { source?: string; versions?: { version?: string }[] }[];
}

async function getJson<T>(url: string, fetchFn: FetchFn): Promise<T> {
  let res: Response;
  try {
    res = await fetchFn(url, { headers: { Accept: "application/json", "User-Agent": "cflz-ui-manager" } });
  } catch (err) {
    throw new RegistryError(`Registry request failed: ${url}: ${(err as Error).message}`);
  }
  if (!res.ok) throw new RegistryError(`Registry returned ${res.status} for ${url}`, res.status);
  try {
    return (await res.json()) as T;
  } catch {
    throw new RegistryError(`Registry returned invalid JSON for ${url}`);
  }
}

/** Resolve the next page URL, staying on the registry origin. */
function nextPageUrl(meta: RegistryListResponse["meta"], current: string): string | null {
  if (!meta) return null;
  if (typeof meta.next_url === "string" && meta.next_url) {
    try {
      const u = new URL(meta.next_url, REGISTRY_BASE);
      if (u.origin === REGISTRY_BASE) return u.toString();
    } catch {
      // fall through to next_offset
    }
  }
  if (typeof meta.next_offset === "number" && Number.isFinite(meta.next_offset)) {
    const u = new URL(current);
    u.searchParams.set("offset", String(meta.next_offset));
    return u.toString();
  }
  return null;
}

/** Run `fn` over `items` with at most `limit` in flight; preserves order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** All published versions of one module, highest first. */
export async function listModuleVersions(
  namespace: string,
  name: string,
  provider: string,
  fetchFn: FetchFn = fetch,
): Promise<string[]> {
  const path = [namespace, name, provider].map(encodeURIComponent).join("/");
  const body = await getJson<RegistryVersionsResponse>(`${REGISTRY_BASE}/v1/modules/${path}/versions`, fetchFn);
  const wanted = `${namespace}/${name}/${provider}`.toLowerCase();
  const entries = body.modules ?? [];
  const entry = entries.find((m) => m.source?.toLowerCase() === wanted) ?? entries[0];
  const raw = (entry?.versions ?? []).map((v) => v.version).filter((v): v is string => typeof v === "string");
  return sortVersionsDesc(raw);
}

/**
 * CFLZ modules published under `namespace` for `provider` (names starting with `lz-`),
 * each with its versions, sorted by module name.
 */
export async function listRegistryModules(
  namespace: string,
  provider: string,
  fetchFn: FetchFn = fetch,
): Promise<UpstreamModule[]> {
  const found = new Map<string, RegistryListModule & { name: string }>();
  const seenUrls = new Set<string>();
  let url: string | null = `${REGISTRY_BASE}/v1/modules/${encodeURIComponent(namespace)}?limit=${PAGE_LIMIT}`;

  for (let page = 0; url && page < MAX_PAGES; page++) {
    if (seenUrls.has(url)) break;
    seenUrls.add(url);
    const body: RegistryListResponse = await getJson<RegistryListResponse>(url, fetchFn);
    const mods = body.modules ?? [];
    for (const m of mods) {
      if (typeof m.name !== "string" || !m.name.startsWith(MODULE_PREFIX) || m.name.length === MODULE_PREFIX.length) continue;
      if (m.provider !== provider) continue;
      if (m.namespace && m.namespace.toLowerCase() !== namespace.toLowerCase()) continue;
      if (!found.has(m.name)) found.set(m.name, { ...m, name: m.name });
    }
    url = mods.length === 0 ? null : nextPageUrl(body.meta, url);
  }

  const list = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  return mapLimit(list, VERSION_CONCURRENCY, async (m) => {
    const ns = m.namespace ?? namespace;
    const versions = await listModuleVersions(ns, m.name, provider, fetchFn);
    const module = m.name.slice(MODULE_PREFIX.length);
    return {
      module,
      repo: `terraform-cloudflare-lz-${module}`,
      registryAddress: `${ns}/${m.name}/${provider}`,
      description: m.description ? m.description : null,
      latest: versions[0] ?? null,
      versions,
    } satisfies UpstreamModule;
  });
}
