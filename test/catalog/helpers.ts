import type { Catalog, LayerInfo, ModuleCall, RepoScan, TemplateRelease, UpstreamModule } from "../../src/shared/api";
import type { RepoReader, RepoTree } from "../../src/shared/ports";

export function call(p: Partial<ModuleCall> & { module: string }): ModuleCall {
  const layer = p.layer ?? "dns";
  const version = p.version === undefined ? "1.0.0" : p.version;
  const exact = p.exact ?? /^\d+\.\d+\.\d+$/.test(version ?? "");
  return {
    blockName: p.module.replace(/-/g, "_"),
    layer,
    file: `deployment/layers/${layer}/main.tf`,
    line: 1,
    style: "registry",
    source: `CloudflareLandingZone/lz-${p.module}/cloudflare`,
    rewritable: exact,
    ...p,
    version,
    exact,
  };
}

export function layer(name: string, accounts: string[] = ["acme"]): LayerInfo {
  return { layer: name, accounts, scope: null };
}

export function scan(p: Partial<RepoScan> = {}): RepoScan {
  return {
    ref: "main",
    commitSha: "c0ffee",
    treeSha: "t1",
    calls: [],
    layers: [],
    templateMarker: null,
    fileShas: {},
    ...p,
  };
}

export function release(version: string, p: Partial<TemplateRelease> = {}): TemplateRelease {
  return { version, pins: {}, moduleLayers: {}, layers: [], fileShas: {}, ...p };
}

export function upstream(module: string, versions: string[], description: string | null = `lz-${module}`): UpstreamModule {
  return {
    module,
    repo: `terraform-cloudflare-lz-${module}`,
    registryAddress: `CloudflareLandingZone/lz-${module}/cloudflare`,
    description,
    latest: versions[0] ?? null,
    versions,
  };
}

export function catalog(latest: TemplateRelease, modules: UpstreamModule[] = [], versions?: string[]): Catalog {
  return {
    refreshedAt: "2026-12-01T00:00:00.000Z",
    modules,
    template: { versions: versions ?? [latest.version], latest },
  };
}

/** In-memory KVNamespace fake: supports get (text/json), put (with expirationTtl), delete, and records calls. */
export class MemoryKV {
  store = new Map<string, { value: string; ttl?: number }>();
  gets: string[] = [];
  puts: { key: string; ttl?: number }[] = [];

  async get(key: string, type?: "text" | "json" | { type?: string }): Promise<unknown> {
    this.gets.push(key);
    const e = this.store.get(key);
    if (!e) return null;
    const t = typeof type === "string" ? type : type?.type;
    return t === "json" ? JSON.parse(e.value) : e.value;
  }
  async put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void> {
    this.puts.push({ key, ttl: opts?.expirationTtl });
    this.store.set(key, { value, ttl: opts?.expirationTtl });
  }
  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
  seed(key: string, value: unknown): void {
    this.store.set(key, { value: JSON.stringify(value) });
  }
  json<T>(key: string): T | undefined {
    const e = this.store.get(key);
    return e ? (JSON.parse(e.value) as T) : undefined;
  }
  asKV(): KVNamespace {
    return this as unknown as KVNamespace;
  }
}

export function fakeReader(p: Partial<RepoReader> & { tags?: string[]; headSha?: string } = {}): RepoReader {
  const { tags = [], headSha = "c0ffee", ...rest } = p;
  return {
    owner: "acme",
    repo: "cflz-acme",
    getDefaultBranch: async () => "main",
    getTree: async (ref: string): Promise<RepoTree> => ({ ref, commitSha: headSha, treeSha: "t", entries: [], truncated: false }),
    getBlobText: async () => "",
    getFileText: async () => null,
    listSemverTags: async () => tags,
    ...rest,
  };
}

/** Fake Response for injected fetch. */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
