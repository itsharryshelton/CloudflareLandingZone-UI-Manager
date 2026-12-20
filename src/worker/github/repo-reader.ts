import type { RepoReader, RepoTree, TreeEntry } from "../../shared/ports";
import { sortVersionsDesc } from "../../shared/semver";
import { getInstallationToken, type AppAuthEnv, type InstallationTokenOptions } from "./app-auth";
import { encodePath, GitHubClient, GitHubError, isGitHubError } from "./client";

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const STRICT_TAG_RE = /^v\d+\.\d+\.\d+$/;

/** Decode GitHub's base64 (with embedded newlines) to UTF-8 text, multibyte-safe. */
export function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8").decode(bytes);
}

function assertRef(ref: string): void {
  // Refs reach URL paths; refuse anything git would not accept as a ref name.
  if (
    !ref ||
    ref.length > 255 ||
    ref.includes("..") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    /[\x00-\x20\x7f~^:?*[\\]/.test(ref)
  ) {
    throw new Error(`Invalid git ref: ${JSON.stringify(ref)}`);
  }
}

function assertSha(sha: string): void {
  if (!SHA_RE.test(sha)) throw new Error(`Invalid git object sha: ${JSON.stringify(sha)}`);
}

function assertRepoPath(path: string): void {
  if (!path || path.startsWith("/") || path.split("/").some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`Invalid repository path: ${JSON.stringify(path)}`);
  }
}

interface RepoJson {
  default_branch: string;
}
interface CommitJson {
  sha: string;
  commit: { tree: { sha: string } };
}
interface TreeJson {
  sha: string;
  truncated: boolean;
  tree: { path: string; type: string; sha: string }[];
}
interface BlobJson {
  content: string;
  encoding: string;
}
interface ContentJson {
  type: string;
  sha: string;
  content?: string;
  encoding?: string;
}
interface RefJson {
  ref: string;
}

export function createRepoReader(client: GitHubClient, owner: string, repo: string): RepoReader {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  async function getBlobText(sha: string): Promise<string> {
    assertSha(sha);
    const blob = await client.get<BlobJson>(`${base}/git/blobs/${sha}`);
    if (blob.encoding === "base64") return decodeBase64Utf8(blob.content);
    if (blob.encoding === "utf-8") return blob.content;
    throw new Error(`Unsupported blob encoding ${blob.encoding}`);
  }

  return {
    owner,
    repo,

    async getDefaultBranch() {
      const r = await client.get<RepoJson>(base);
      return r.default_branch;
    },

    async getTree(ref: string): Promise<RepoTree> {
      assertRef(ref);
      // JSON form of the commit gives both the commit sha and its tree sha in one call.
      const commit = await client.get<CommitJson>(`${base}/commits/${encodePath(ref)}`);
      const tree = await client.get<TreeJson>(`${base}/git/trees/${commit.sha}`, { query: { recursive: 1 } });
      const entries: TreeEntry[] = tree.tree
        .filter((e) => e.type === "blob" || e.type === "tree" || e.type === "commit")
        .map((e) => ({ path: e.path, type: e.type as TreeEntry["type"], sha: e.sha }));
      return {
        ref,
        commitSha: commit.sha,
        treeSha: commit.commit.tree.sha,
        entries,
        truncated: Boolean(tree.truncated),
      };
    },

    getBlobText,

    async getFileText(path: string, ref: string): Promise<string | null> {
      assertRepoPath(path);
      assertRef(ref);
      let c: ContentJson | ContentJson[];
      try {
        c = await client.get<ContentJson | ContentJson[]>(`${base}/contents/${encodePath(path)}`, { query: { ref } });
      } catch (e) {
        if (isGitHubError(e, 404)) return null;
        throw e;
      }
      if (Array.isArray(c) || c.type !== "file") return null;
      if (c.encoding === "base64" && typeof c.content === "string") return decodeBase64Utf8(c.content);
      // Files over 1 MB come back with encoding "none" and no content: read the blob instead.
      return getBlobText(c.sha);
    },

    async listSemverTags(): Promise<string[]> {
      const refs = await client.paginate<RefJson>(`${base}/git/matching-refs/tags/v`);
      const tags = refs
        .map((r) => r.ref.replace(/^refs\/tags\//, ""))
        .filter((t) => STRICT_TAG_RE.test(t));
      return sortVersionsDesc(tags);
    },
  };
}

/**
 * Reader for the public upstream template repo (e.g. CloudflareLandingZone/cflz-management).
 *
 * Tries the customer's installation read token first (5,000 req/h per installation). If minting fails or
 * GitHub answers 401/403/404 for the repo, falls back to anonymous requests, which GitHub limits to
 * 60 req/h per source IP: on Workers that IP is shared, so anonymous mode can hit rate limits quickly.
 * Callers should cache what they read (tags are immutable).
 */
export function createUpstreamReader(
  env: AppAuthEnv,
  kv: KVNamespace,
  owner: string,
  repo: string,
  opts: InstallationTokenOptions = {},
): RepoReader {
  const authed = createRepoReader(
    new GitHubClient({ token: () => getInstallationToken(env, kv, "read", opts), fetch: opts.fetch }),
    owner,
    repo,
  );
  const anon = createRepoReader(new GitHubClient({ token: null, fetch: opts.fetch }), owner, repo);
  let useAnon = false;
  let probed = false;

  const shouldFallBack = (e: unknown) =>
    !(e instanceof GitHubError) || [401, 403, 404].includes(e.status);

  async function call<T>(fn: (r: RepoReader) => Promise<T>): Promise<T> {
    if (useAnon) return fn(anon);
    if (!probed) {
      // Probe access once, so a 404 on a single file is not mistaken for "no access".
      try {
        await authed.getDefaultBranch();
        probed = true;
      } catch (e) {
        if (!shouldFallBack(e)) throw e;
        useAnon = true;
        return fn(anon);
      }
    }
    try {
      return await fn(authed);
    } catch (e) {
      if (!isGitHubError(e, 401, 403) || (e as GitHubError).isRateLimited) throw e;
      useAnon = true;
      return fn(anon);
    }
  }

  return {
    owner,
    repo,
    getDefaultBranch: () => call((r) => r.getDefaultBranch()),
    getTree: (ref) => call((r) => r.getTree(ref)),
    getBlobText: (sha) => call((r) => r.getBlobText(sha)),
    getFileText: (path, ref) => call((r) => r.getFileText(path, ref)),
    listSemverTags: () => call((r) => r.listSemverTags()),
  };
}
