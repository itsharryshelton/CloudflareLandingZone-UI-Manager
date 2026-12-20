/**
 * Minimal GitHub REST client over fetch. No SDK: Workers want a small bundle and we use a dozen endpoints.
 *
 * Tokens are only ever placed in the Authorization header; they never appear in errors or logs.
 */

export const GITHUB_API_BASE = "https://api.github.com";
export const GITHUB_API_VERSION = "2022-11-28";
export const USER_AGENT = "cflz-ui-manager";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** A fixed token, a provider (e.g. installation-token minting), or null/undefined for anonymous. */
export type TokenSource = string | (() => Promise<string>) | null | undefined;

export interface GitHubClientOptions {
  token?: TokenSource;
  /** Injectable for tests. Defaults to the global fetch. */
  fetch?: FetchLike;
  baseUrl?: string;
}

export interface RequestOptions {
  /** JSON body; serialised with JSON.stringify. */
  body?: unknown;
  /** Query parameters appended to the path. Undefined values are skipped. */
  query?: Record<string, string | number | boolean | undefined>;
  /** Overrides the default `application/vnd.github+json`. */
  accept?: string;
}

/** A non-2xx GitHub response. */
export class GitHubError extends Error {
  readonly status: number;
  readonly method: string;
  /** Request path (no host, no token). */
  readonly path: string;
  /** GitHub's own `message` field, when the body had one. */
  readonly githubMessage: string | null;
  readonly documentationUrl: string | null;
  /** `x-ratelimit-remaining`, when present. */
  readonly rateLimitRemaining: number | null;
  /** `x-ratelimit-reset` as epoch seconds, when present. */
  readonly rateLimitReset: number | null;
  /** `retry-after` in seconds (secondary rate limits), when present. */
  readonly retryAfter: number | null;

  constructor(init: {
    status: number;
    method: string;
    path: string;
    githubMessage: string | null;
    documentationUrl?: string | null;
    rateLimitRemaining: number | null;
    rateLimitReset: number | null;
    retryAfter?: number | null;
  }) {
    const detail = init.githubMessage ? `: ${init.githubMessage}` : "";
    super(`GitHub ${init.method} ${init.path} failed with ${init.status}${detail}`);
    this.name = "GitHubError";
    this.status = init.status;
    this.method = init.method;
    this.path = init.path;
    this.githubMessage = init.githubMessage;
    this.documentationUrl = init.documentationUrl ?? null;
    this.rateLimitRemaining = init.rateLimitRemaining;
    this.rateLimitReset = init.rateLimitReset;
    this.retryAfter = init.retryAfter ?? null;
  }

  /** Primary (remaining=0) or secondary (retry-after / message) rate limit. */
  get isRateLimited(): boolean {
    if (this.status === 429) return true;
    if (this.status !== 403) return false;
    if (this.rateLimitRemaining === 0 || this.retryAfter !== null) return true;
    return /rate limit/i.test(this.githubMessage ?? "");
  }
}

export function isGitHubError(e: unknown, ...statuses: number[]): e is GitHubError {
  return e instanceof GitHubError && (statuses.length === 0 || statuses.includes(e.status));
}

/** Encode each path segment but keep `/` separators (for file paths and refs like `cflz-ui/x`). */
export function encodePath(p: string): string {
  return p.split("/").map(encodeURIComponent).join("/");
}

function numHeader(h: Headers, name: string): number | null {
  const v = h.get(name);
  if (v === null || v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Parse an RFC 8288 Link header into rel -> url. */
export function parseLinkHeader(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(",")) {
    const m = /<([^>]+)>\s*;\s*(.*)/.exec(part.trim());
    if (!m) continue;
    const url = m[1]!;
    const relMatch = /rel\s*=\s*"?([^";]+)"?/i.exec(m[2]!);
    if (!relMatch) continue;
    for (const rel of relMatch[1]!.trim().split(/\s+/)) out[rel] = url;
  }
  return out;
}

export class GitHubClient {
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;
  private readonly token: TokenSource;

  constructor(opts: GitHubClientOptions = {}) {
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.baseUrl = (opts.baseUrl ?? GITHUB_API_BASE).replace(/\/+$/, "");
    this.token = opts.token;
  }

  get isAnonymous(): boolean {
    return this.token === null || this.token === undefined || this.token === "";
  }

  private buildUrl(path: string, query?: RequestOptions["query"]): string {
    let url: URL;
    if (/^https?:\/\//i.test(path)) {
      url = new URL(path);
      // Only ever follow URLs on our API host (Link headers), never send the token elsewhere.
      if (url.origin !== new URL(this.baseUrl).origin) {
        throw new Error(`Refusing to call non-GitHub URL ${url.origin}`);
      }
    } else {
      url = new URL(this.baseUrl + (path.startsWith("/") ? path : `/${path}`));
    }
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) url.searchParams.set(k, String(v));
      }
    }
    return url.toString();
  }

  private async resolveToken(): Promise<string | null> {
    if (typeof this.token === "function") return this.token();
    return this.token ? this.token : null;
  }

  /** Raw request: returns the Response for 2xx, throws GitHubError otherwise. */
  async raw(method: string, path: string, opts: RequestOptions = {}): Promise<Response> {
    const url = this.buildUrl(path, opts.query);
    const headers: Record<string, string> = {
      Accept: opts.accept ?? "application/vnd.github+json",
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      "User-Agent": USER_AGENT,
    };
    const token = await this.resolveToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const res = await this.fetchImpl(url, { method, headers, body });
    if (res.ok) return res;

    let githubMessage: string | null = null;
    let documentationUrl: string | null = null;
    try {
      const text = await res.text();
      try {
        const j = JSON.parse(text) as { message?: unknown; documentation_url?: unknown; errors?: unknown };
        if (typeof j.message === "string") githubMessage = j.message;
        if (Array.isArray(j.errors) && j.errors.length > 0) {
          const details = j.errors
            .map((e) => (typeof e === "string" ? e : (e as { message?: string; code?: string })?.message ?? (e as { code?: string })?.code))
            .filter((x): x is string => typeof x === "string");
          if (details.length) githubMessage = `${githubMessage ?? ""} (${details.join("; ")})`.trim();
        }
        if (typeof j.documentation_url === "string") documentationUrl = j.documentation_url;
      } catch {
        if (text) githubMessage = text.slice(0, 200);
      }
    } catch {
      // body unreadable: keep status only
    }
    const u = new URL(url);
    throw new GitHubError({
      status: res.status,
      method,
      path: u.pathname + u.search,
      githubMessage,
      documentationUrl,
      rateLimitRemaining: numHeader(res.headers, "x-ratelimit-remaining"),
      rateLimitReset: numHeader(res.headers, "x-ratelimit-reset"),
      retryAfter: numHeader(res.headers, "retry-after"),
    });
  }

  async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const res = await this.raw(method, path, opts);
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  get<T>(path: string, opts: Omit<RequestOptions, "body"> = {}): Promise<T> {
    return this.request<T>("GET", path, opts);
  }

  post<T>(path: string, body: unknown, opts: Omit<RequestOptions, "body"> = {}): Promise<T> {
    return this.request<T>("POST", path, { ...opts, body });
  }

  patch<T>(path: string, body: unknown, opts: Omit<RequestOptions, "body"> = {}): Promise<T> {
    return this.request<T>("PATCH", path, { ...opts, body });
  }

  /**
   * GET every page of a list endpoint by following `Link: rel="next"`.
   * `maxPages` guards against runaway loops (default 50 pages of 100 = 5000 items).
   */
  async paginate<T>(path: string, opts: Omit<RequestOptions, "body"> & { maxPages?: number } = {}): Promise<T[]> {
    const { maxPages = 50, ...rest } = opts;
    const items: T[] = [];
    let next: string | null = path;
    let first = true;
    for (let page = 0; next && page < maxPages; page++) {
      const res = await this.raw("GET", next, first ? { ...rest, query: { per_page: 100, ...rest.query } } : { accept: rest.accept });
      first = false;
      const text = await res.text();
      const data = (text ? JSON.parse(text) : []) as unknown;
      if (Array.isArray(data)) items.push(...(data as T[]));
      next = parseLinkHeader(res.headers.get("link")).next ?? null;
    }
    return items;
  }
}
