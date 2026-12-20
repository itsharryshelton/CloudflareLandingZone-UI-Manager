/**
 * Narrow interfaces between worker modules, so scan/catalog code can be tested
 * without GitHub and the GitHub client can be swapped for fixtures.
 */

export interface TreeEntry {
  path: string;
  type: "blob" | "tree" | "commit";
  sha: string;
}

export interface RepoTree {
  ref: string;
  commitSha: string;
  treeSha: string;
  entries: TreeEntry[];
  /** GitHub sets this when the recursive tree was cut short. */
  truncated: boolean;
}

/** Read-only access to one repository. Implemented over the GitHub API in src/worker/github. */
export interface RepoReader {
  readonly owner: string;
  readonly repo: string;
  getDefaultBranch(): Promise<string>;
  /** Full recursive tree at a branch, tag or sha. */
  getTree(ref: string): Promise<RepoTree>;
  /** UTF-8 text of a blob by sha. */
  getBlobText(sha: string): Promise<string>;
  /** UTF-8 text of a file at a ref, or null when absent. */
  getFileText(path: string, ref: string): Promise<string | null>;
  /** Strict vX.Y.Z tags as bare semver, highest first. */
  listSemverTags(): Promise<string[]>;
}

export interface FileChange {
  path: string;
  /** Full new file content (UTF-8). */
  content: string;
}

/** Write access to the customer repo. Implemented in src/worker/github/pr-writer.ts. */
export interface PullRequestWriter {
  /**
   * Create (or reuse) branch `branch` from the default branch head, commit all changes in one commit,
   * and open (or reuse) a PR. Idempotent on `branch`: if an open PR exists for it with the same file
   * contents, return it with reused=true; if the branch is stale, recreate it from the current head.
   */
  openPullRequest(input: {
    branch: string;
    baseSha: string;
    title: string;
    body: string;
    commitMessage: string;
    changes: FileChange[];
  }): Promise<{ prUrl: string; prNumber: number; reused: boolean }>;
}
