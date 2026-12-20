import type { FileChange, PullRequestWriter } from "../../shared/ports";
import { encodePath, GitHubClient, isGitHubError } from "./client";

export const BRANCH_PREFIX = "cflz-ui/";

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Thrown before any GitHub call when the input is not something this app may write. */
export class PullRequestInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PullRequestInputError";
  }
}

function assertBranch(branch: string): void {
  if (typeof branch !== "string" || !branch.startsWith(BRANCH_PREFIX)) {
    throw new PullRequestInputError(
      `Refusing to write branch ${JSON.stringify(branch)}: this app only writes branches under ${BRANCH_PREFIX}`,
    );
  }
  const rest = branch.slice(BRANCH_PREFIX.length);
  if (
    !rest ||
    branch.length > 200 ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock") ||
    /[\x00-\x20\x7f~^:?*[\\]/.test(branch)
  ) {
    throw new PullRequestInputError(`Invalid branch name ${JSON.stringify(branch)}`);
  }
}

function assertChanges(changes: FileChange[]): void {
  if (!Array.isArray(changes) || changes.length === 0) {
    throw new PullRequestInputError("No file changes to commit.");
  }
  const seen = new Set<string>();
  for (const c of changes) {
    const p = c.path;
    if (
      typeof p !== "string" ||
      !p ||
      p.startsWith("/") ||
      p.includes("\\") ||
      p.split("/").some((s) => s === "" || s === "." || s === ".." || s.toLowerCase() === ".git")
    ) {
      throw new PullRequestInputError(`Invalid file path ${JSON.stringify(p)}`);
    }
    if (/^\.github\/workflows(\/|$)/i.test(p)) {
      throw new PullRequestInputError(
        `Cannot change ${p}: the GitHub App has no "workflows" permission, so changes under .github/workflows/ ` +
          "must be made by a person (or a token with workflow scope).",
      );
    }
    if (seen.has(p)) throw new PullRequestInputError(`Duplicate file path ${JSON.stringify(p)}`);
    seen.add(p);
    if (typeof c.content !== "string") throw new PullRequestInputError(`Missing content for ${p}`);
  }
}

interface ShaJson {
  sha: string;
}
interface CommitJson {
  sha: string;
  tree: { sha: string };
}
interface RefJson {
  object: { sha: string };
}
interface PullJson {
  number: number;
  html_url: string;
}

export function createPullRequestWriter(client: GitHubClient, owner: string, repo: string): PullRequestWriter {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  async function findOpenPr(branch: string): Promise<PullJson | null> {
    const prs = await client.get<PullJson[]>(`${base}/pulls`, {
      query: { head: `${owner}:${branch}`, state: "open", per_page: 10 },
    });
    return prs[0] ?? null;
  }

  async function getBranchHead(branch: string): Promise<string | null> {
    try {
      const ref = await client.get<RefJson>(`${base}/git/ref/heads/${encodePath(branch)}`);
      return ref.object.sha;
    } catch (e) {
      if (isGitHubError(e, 404)) return null;
      throw e;
    }
  }

  async function updateRef(branch: string, sha: string): Promise<void> {
    await client.patch(`${base}/git/refs/heads/${encodePath(branch)}`, { sha, force: true });
  }

  return {
    async openPullRequest(input) {
      const { branch, baseSha, title, body, commitMessage, changes } = input;
      // All validation happens before the first GitHub call.
      assertBranch(branch);
      if (!SHA_RE.test(baseSha)) throw new PullRequestInputError(`Invalid base sha ${JSON.stringify(baseSha)}`);
      assertChanges(changes);
      if (!title?.trim()) throw new PullRequestInputError("Pull request title is required.");
      if (!commitMessage?.trim()) throw new PullRequestInputError("Commit message is required.");

      // 1. Tree = base commit's tree + the changed files.
      const baseCommit = await client.get<CommitJson>(`${base}/git/commits/${baseSha}`);
      const newTree = await client.post<ShaJson>(`${base}/git/trees`, {
        base_tree: baseCommit.tree.sha,
        tree: changes.map((c) => ({ path: c.path, mode: "100644", type: "blob", content: c.content })),
      });

      // 2. Idempotency: an open PR whose branch already holds exactly this tree is reused as is.
      const existingPr = await findOpenPr(branch);
      const headSha = await getBranchHead(branch);
      if (existingPr && headSha) {
        const headCommit = await client.get<CommitJson>(`${base}/git/commits/${headSha}`);
        if (headCommit.tree.sha === newTree.sha) {
          return { prUrl: existingPr.html_url, prNumber: existingPr.number, reused: true };
        }
      }

      // 3. One commit on top of baseSha.
      const commit = await client.post<ShaJson>(`${base}/git/commits`, {
        message: commitMessage,
        tree: newTree.sha,
        parents: [baseSha],
      });

      // 4. Point the branch at it. Branches under cflz-ui/ belong to this app, so a force update is fine.
      if (headSha) {
        await updateRef(branch, commit.sha);
      } else {
        try {
          await client.post(`${base}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
        } catch (e) {
          // Created concurrently: fall back to updating it.
          if (!isGitHubError(e, 422)) throw e;
          await updateRef(branch, commit.sha);
        }
      }

      if (existingPr) return { prUrl: existingPr.html_url, prNumber: existingPr.number, reused: true };

      // 5. Open the PR against the default branch.
      const repoInfo = await client.get<{ default_branch: string }>(base);
      try {
        const pr = await client.post<PullJson>(`${base}/pulls`, {
          title,
          body,
          head: branch,
          base: repoInfo.default_branch,
        });
        return { prUrl: pr.html_url, prNumber: pr.number, reused: false };
      } catch (e) {
        // "A pull request already exists": opened concurrently.
        if (isGitHubError(e, 422)) {
          const pr = await findOpenPr(branch);
          if (pr) return { prUrl: pr.html_url, prNumber: pr.number, reused: true };
        }
        throw e;
      }
    },
  };
}
