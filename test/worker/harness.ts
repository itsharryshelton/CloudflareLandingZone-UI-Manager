/// <reference types="node" />
/**
 * Test harness for the whole Worker: a fake Env (in-memory KV, a minimal D1 for the audit table),
 * and a fake network serving the Terraform Registry and the GitHub REST API from the template fixtures.
 */
import { createHash, generateKeyPairSync } from "node:crypto";
import type { Env } from "../../src/worker/env";
import { MemoryKV } from "../catalog/helpers";
import { gitBlobSha, loadFixtureFiles, templateFixtureDir } from "../helpers/fake-reader";
import { b64 } from "../github/mock-fetch";

export const ADMIN = "admin@example.com";
export const READER = "reader@example.com";
export const BASE = "http://localhost";
export const OWNER = "acme";
export const REPO = "cflz-acme";
export const UPSTREAM_ORG = "CloudflareLandingZone";
export const TEMPLATE_REPO = "cflz-management";

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");

let pem: string | null = null;
/** A throwaway PKCS#8 RSA key, so createAppJwt can sign. */
export function testPrivateKeyPem(): string {
  if (!pem) {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  }
  return pem;
}

// ---------- D1 ----------

export interface AuditRowFake {
  id: number;
  at: string;
  email: string;
  action: string;
  detail: string;
  pr_url: string | null;
}

/** Just enough D1 for src/worker/audit.ts. */
export class FakeD1 {
  rows: AuditRowFake[] = [];
  fail = false;
  prepare(sql: string) {
    let args: unknown[] = [];
    const stmt = {
      bind: (...a: unknown[]) => {
        args = a;
        return stmt;
      },
      run: async () => {
        if (this.fail) throw new Error("D1 unavailable");
        if (!/^INSERT INTO audit/i.test(sql)) throw new Error(`unexpected SQL: ${sql}`);
        const [at, email, action, detail, prUrl] = args as [string, string, string, string, string | null];
        this.rows.push({ id: this.rows.length + 1, at, email, action, detail, pr_url: prUrl });
        return { success: true, meta: {} };
      },
      all: async () => {
        if (this.fail) throw new Error("D1 unavailable");
        if (!/^SELECT .* FROM audit ORDER BY id DESC LIMIT/i.test(sql)) throw new Error(`unexpected SQL: ${sql}`);
        const limit = Number(args[0]);
        return { results: [...this.rows].sort((a, b) => b.id - a.id).slice(0, limit), success: true, meta: {} };
      },
    };
    return stmt;
  }
  asD1(): D1Database {
    return this as unknown as D1Database;
  }
}

// ---------- Env ----------

export interface TestEnv {
  env: Env;
  kv: MemoryKV;
  db: FakeD1;
}

export function makeEnv(overrides: Partial<Env> = {}): TestEnv {
  const kv = new MemoryKV();
  const db = new FakeD1();
  const env: Env = {
    ASSETS: { fetch: async () => new Response("asset", { status: 200 }) } as unknown as Fetcher,
    CACHE: kv.asKV(),
    DB: db.asD1(),
    ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
    ACCESS_AUD: "aud",
    ADMIN_GROUPS: "",
    ADMIN_EMAILS: ADMIN,
    READ_GROUPS: "",
    READ_EMAILS: "",
    GITHUB_OWNER: OWNER,
    GITHUB_REPO: REPO,
    GITHUB_APP_ID: "12345",
    GITHUB_INSTALLATION_ID: "678",
    GITHUB_APP_PRIVATE_KEY: testPrivateKeyPem(),
    UPSTREAM_ORG,
    TEMPLATE_REPO,
    REGISTRY_NAMESPACE: "CloudflareLandingZone",
    REGISTRY_PROVIDER: "cloudflare",
    DEV_AUTH_EMAIL: ADMIN,
    ...overrides,
  };
  return { env, kv, db };
}

// ---------- fake network ----------

interface Commit {
  sha: string;
  treeSha: string;
  files: Record<string, string>;
}

interface FakeRepo {
  owner: string;
  name: string;
  defaultBranch: string;
  /** branch / tag name -> commit sha */
  refs: Map<string, string>;
  commits: Map<string, Commit>;
}

export interface Recorded {
  method: string;
  url: string;
  path: string;
  auth: string | null;
  body: unknown;
}

export interface FakeNetworkOptions {
  /** Customer repo files (path -> content). Defaults to the v2.0.0 template fixture. */
  customerFiles?: Record<string, string>;
  /** module -> published versions (highest first). Modules not listed get ["1.0.0"] plus their pin. */
  registryVersions?: Record<string, string[]>;
}

export const DEFAULT_REGISTRY_VERSIONS: Record<string, string[]> = {
  "cache-rules": ["1.1.0", "1.0.0"],
  gateway: ["1.1.0", "1.0.0"],
  tunnel: ["2.0.1", "2.0.0", "1.0.0"],
};

function moduleNamesIn(files: Record<string, string>): Set<string> {
  const out = new Set<string>();
  for (const text of Object.values(files)) {
    for (const m of text.matchAll(/source\s*=\s*"CloudflareLandingZone\/lz-([a-z0-9-]+)\/cloudflare"/g)) out.add(m[1]!);
  }
  return out;
}

function makeCommit(label: string, files: Record<string, string>): Commit {
  return { sha: sha1(`commit:${label}`), treeSha: sha1(`tree:${label}`), files };
}

function treeEntries(files: Record<string, string>) {
  const entries: { path: string; type: string; sha: string; mode: string }[] = [];
  const dirs = new Set<string>();
  for (const [path, content] of Object.entries(files)) {
    entries.push({ path, type: "blob", sha: gitBlobSha(content), mode: "100644" });
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  for (const d of dirs) entries.push({ path: d, type: "tree", sha: sha1(`dir:${d}`), mode: "040000" });
  return entries.sort((a, b) => (a.path < b.path ? -1 : 1));
}

type Reply = { status?: number; json?: unknown; headers?: Record<string, string> };

export class FakeNetwork {
  readonly customer: FakeRepo;
  readonly template: FakeRepo;
  readonly calls: Recorded[] = [];
  readonly blobs = new Map<string, string>();
  /** Bodies POSTed to git/trees, git/commits, git/refs, pulls. */
  readonly writes: { trees: any[]; commits: any[]; refs: any[]; pulls: any[]; tokenRequests: any[] } = {
    trees: [],
    commits: [],
    refs: [],
    pulls: [],
    tokenRequests: [],
  };
  registryVersions: Record<string, string[]>;
  /** Make every GitHub call answer with this (e.g. 401, or 403 rate limit). */
  githubFailure: Reply | null = null;
  /** Make the Registry answer 503. */
  registryDown = false;
  existingPulls: { number: number; html_url: string; head: string }[] = [];

  constructor(opts: FakeNetworkOptions = {}) {
    const customerFiles = opts.customerFiles ?? loadFixtureFiles(templateFixtureDir("v2.0.0"));
    const v1 = loadFixtureFiles(templateFixtureDir("v1.0.2"));
    const v2 = loadFixtureFiles(templateFixtureDir("v2.0.0"));

    const main = makeCommit("customer-main", customerFiles);
    this.customer = {
      owner: OWNER,
      name: REPO,
      defaultBranch: "main",
      refs: new Map([["main", main.sha]]),
      commits: new Map([[main.sha, main]]),
    };
    const t1 = makeCommit("template-v1.0.2", v1);
    const t2 = makeCommit("template-v2.0.0", v2);
    this.template = {
      owner: UPSTREAM_ORG,
      name: TEMPLATE_REPO,
      defaultBranch: "main",
      refs: new Map([
        ["main", t2.sha],
        ["v1.0.2", t1.sha],
        ["v2.0.0", t2.sha],
      ]),
      commits: new Map([
        [t1.sha, t1],
        [t2.sha, t2],
      ]),
    };
    for (const files of [customerFiles, v1, v2]) for (const c of Object.values(files)) this.blobs.set(gitBlobSha(c), c);

    this.registryVersions = { ...DEFAULT_REGISTRY_VERSIONS, ...opts.registryVersions };
    for (const m of [...moduleNamesIn(customerFiles), ...moduleNamesIn(v2), ...moduleNamesIn(v1)]) {
      if (!this.registryVersions[m]) this.registryVersions[m] = ["1.0.0"];
    }
  }

  get customerHead(): Commit {
    return this.customer.commits.get(this.customer.refs.get("main")!)!;
  }

  readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const req = input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input));
    const method = (init.method ?? req?.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers ?? req?.headers);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    this.calls.push({ method, url: url.toString(), path: url.pathname + url.search, auth: headers.get("authorization"), body });

    let reply: Reply;
    if (url.origin === "https://registry.terraform.io") reply = this.registry(url);
    else if (url.origin === "https://api.github.com") reply = this.githubFailure ?? this.github(method, url, body);
    else throw new Error(`Unexpected network call: ${method} ${url}`);

    return new Response(reply.status === 204 ? null : JSON.stringify(reply.json ?? {}), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json", ...reply.headers },
    });
  };

  githubCalls(method?: string): Recorded[] {
    return this.calls.filter((c) => c.url.startsWith("https://api.github.com") && (!method || c.method === method));
  }

  private registry(url: URL): Reply {
    if (this.registryDown) return { status: 503, json: { errors: ["down"] } };
    const list = /^\/v1\/modules\/CloudflareLandingZone$/.exec(url.pathname);
    if (list) {
      return {
        json: {
          meta: { limit: 100, current_offset: 0 },
          modules: Object.keys(this.registryVersions)
            .sort()
            .map((m) => ({
              id: `CloudflareLandingZone/lz-${m}/cloudflare/${this.registryVersions[m]![0]}`,
              namespace: "CloudflareLandingZone",
              name: `lz-${m}`,
              provider: "cloudflare",
              version: this.registryVersions[m]![0],
              description: `CFLZ ${m}`,
            })),
        },
      };
    }
    const versions = /^\/v1\/modules\/CloudflareLandingZone\/lz-([a-z0-9-]+)\/cloudflare\/versions$/.exec(url.pathname);
    if (versions && this.registryVersions[versions[1]!]) {
      return {
        json: {
          modules: [
            {
              source: `CloudflareLandingZone/lz-${versions[1]}/cloudflare`,
              versions: this.registryVersions[versions[1]!]!.map((version) => ({ version })),
            },
          ],
        },
      };
    }
    return { status: 404, json: { errors: ["Not Found"] } };
  }

  private repoFor(owner: string, name: string): FakeRepo | null {
    for (const r of [this.customer, this.template]) if (r.owner === owner && r.name === name) return r;
    return null;
  }

  private resolve(repo: FakeRepo, ref: string): Commit | null {
    const sha = repo.refs.get(ref) ?? ref;
    return repo.commits.get(sha) ?? null;
  }

  private github(method: string, url: URL, body: any): Reply {
    const p = url.pathname;
    const notFound: Reply = { status: 404, json: { message: "Not Found" } };

    const token = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p);
    if (token && method === "POST") {
      this.writes.tokenRequests.push(body);
      const scope = body?.permissions?.contents === "write" ? "write" : "read";
      return { status: 201, json: { token: `ghs_fake_${scope}`, expires_at: new Date(Date.now() + 3600_000).toISOString() } };
    }

    const m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(p);
    if (!m) return notFound;
    const repo = this.repoFor(decodeURIComponent(m[1]!), decodeURIComponent(m[2]!));
    if (!repo) return notFound;
    const rest = m[3] ?? "";

    if (rest === "" && method === "GET") return { json: { default_branch: repo.defaultBranch, full_name: `${repo.owner}/${repo.name}` } };

    let x: RegExpExecArray | null;
    if ((x = /^\/commits\/(.+)$/.exec(rest)) && method === "GET") {
      const c = this.resolve(repo, decodeURIComponent(x[1]!));
      return c ? { json: { sha: c.sha, commit: { tree: { sha: c.treeSha } } } } : notFound;
    }
    if ((x = /^\/git\/trees\/([0-9a-f]+)$/.exec(rest)) && method === "GET") {
      const c = repo.commits.get(x[1]!) ?? [...repo.commits.values()].find((k) => k.treeSha === x![1]);
      return c ? { json: { sha: c.treeSha, truncated: false, tree: treeEntries(c.files) } } : notFound;
    }
    if ((x = /^\/git\/blobs\/([0-9a-f]+)$/.exec(rest)) && method === "GET") {
      const content = this.blobs.get(x[1]!);
      return content === undefined ? notFound : { json: { sha: x[1], encoding: "base64", content: b64(content) } };
    }
    if ((x = /^\/contents\/(.+)$/.exec(rest)) && method === "GET") {
      const path = x[1]!.split("/").map(decodeURIComponent).join("/");
      const c = this.resolve(repo, url.searchParams.get("ref") ?? repo.defaultBranch);
      const content = c?.files[path];
      return content === undefined
        ? notFound
        : { json: { type: "file", path, sha: gitBlobSha(content), encoding: "base64", content: b64(content) } };
    }
    if (rest === "/git/matching-refs/tags/v" && method === "GET") {
      return { json: [...repo.refs.keys()].filter((r) => r.startsWith("v")).map((t) => ({ ref: `refs/tags/${t}` })) };
    }
    if ((x = /^\/git\/commits\/([0-9a-f]+)$/.exec(rest)) && method === "GET") {
      const c = repo.commits.get(x[1]!);
      return c ? { json: { sha: c.sha, tree: { sha: c.treeSha } } } : notFound;
    }
    if (rest === "/git/trees" && method === "POST") {
      this.writes.trees.push(body);
      return { status: 201, json: { sha: sha1(`newtree:${JSON.stringify(body)}`) } };
    }
    if (rest === "/git/commits" && method === "POST") {
      this.writes.commits.push(body);
      const sha = sha1(`newcommit:${JSON.stringify(body)}`);
      repo.commits.set(sha, { sha, treeSha: body.tree, files: {} });
      return { status: 201, json: { sha } };
    }
    if ((x = /^\/git\/ref\/heads\/(.+)$/.exec(rest)) && method === "GET") {
      const branch = x[1]!.split("/").map(decodeURIComponent).join("/");
      const sha = repo.refs.get(branch);
      return sha ? { json: { ref: `refs/heads/${branch}`, object: { sha } } } : notFound;
    }
    if (rest === "/git/refs" && method === "POST") {
      this.writes.refs.push(body);
      repo.refs.set(String(body.ref).replace(/^refs\/heads\//, ""), body.sha);
      return { status: 201, json: { ref: body.ref, object: { sha: body.sha } } };
    }
    if ((x = /^\/git\/refs\/heads\/(.+)$/.exec(rest)) && method === "PATCH") {
      this.writes.refs.push({ ...body, patch: x[1] });
      return { json: { object: { sha: body.sha } } };
    }
    if (rest === "/pulls" && method === "GET") {
      const head = url.searchParams.get("head") ?? "";
      return { json: this.existingPulls.filter((pr) => `${repo.owner}:${pr.head}` === head) };
    }
    if (rest === "/pulls" && method === "POST") {
      this.writes.pulls.push(body);
      const number = 40 + this.writes.pulls.length;
      const pr = { number, html_url: `https://github.com/${repo.owner}/${repo.name}/pull/${number}`, head: body.head };
      this.existingPulls.push(pr);
      return { status: 201, json: pr };
    }
    return notFound;
  }
}

// ---------- requests ----------

export function apiGet(path: string): Request {
  return new Request(`${BASE}${path}`);
}

export function apiPost(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CFLZ-Request": "1", Origin: BASE, ...headers },
    body: JSON.stringify(body),
  });
}

/** ExecutionContext that collects waitUntil promises. */
export function makeCtx() {
  const waits: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => void waits.push(p),
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext;
  return { ctx, settle: () => Promise.all(waits) };
}
