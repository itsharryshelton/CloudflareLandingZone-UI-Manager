import { describe, expect, it } from "vitest";
import { GitHubClient } from "../../src/worker/github/client";
import { createPullRequestWriter } from "../../src/worker/github/pr-writer";
import { mockFetch } from "./mock-fetch";

const BASE = "a".repeat(40);
const BASE_TREE = "b".repeat(40);
const NEW_TREE = "c".repeat(40);
const NEW_COMMIT = "d".repeat(40);
const HEAD = "e".repeat(40);
const R = "/repos/acme/mgmt";
const BRANCH = "cflz-ui/bump-dns-records-1.0.1";

const input = (over: Partial<Parameters<ReturnType<typeof createPullRequestWriter>["openPullRequest"]>[0]> = {}) => ({
  branch: BRANCH,
  baseSha: BASE,
  title: "Bump dns-records 1.0.0 -> 1.0.1",
  body: "body",
  commitMessage: "Bump dns-records to 1.0.1 #patch",
  changes: [{ path: "deployment/layers/dns/main.tf", content: 'version = "1.0.1" # ✓\n' }],
  ...over,
});

function server(opts: { openPr?: boolean; branchExists?: boolean; headTree?: string }) {
  const m = mockFetch()
    .on("GET", `${R}/git/commits/${BASE}`, { json: { sha: BASE, tree: { sha: BASE_TREE } } })
    .on("POST", `${R}/git/trees`, { status: 201, json: { sha: NEW_TREE } })
    .on("GET", /\/pulls\?/, {
      json: opts.openPr ? [{ number: 7, html_url: "https://github.com/acme/mgmt/pull/7" }] : [],
    })
    .on(
      "GET",
      `${R}/git/ref/heads/${BRANCH}`,
      opts.branchExists ? { json: { object: { sha: HEAD } } } : { status: 404, json: { message: "Not Found" } },
    )
    .on("GET", `${R}/git/commits/${HEAD}`, { json: { sha: HEAD, tree: { sha: opts.headTree ?? "f".repeat(40) } } })
    .on("POST", `${R}/git/commits`, { status: 201, json: { sha: NEW_COMMIT } })
    .on("POST", `${R}/git/refs`, { status: 201, json: {} })
    .on("PATCH", `${R}/git/refs/heads/${BRANCH}`, { json: {} })
    .on("GET", R, { json: { default_branch: "main" } })
    .on("POST", `${R}/pulls`, { status: 201, json: { number: 9, html_url: "https://github.com/acme/mgmt/pull/9" } });
  const writer = createPullRequestWriter(new GitHubClient({ token: "t", fetch: m.fetch }), "acme", "mgmt");
  return { m, writer };
}

describe("createPullRequestWriter", () => {
  it("creates tree, commit, branch and PR for a new branch", async () => {
    const { m, writer } = server({});
    const res = await writer.openPullRequest(input());
    expect(res).toEqual({ prUrl: "https://github.com/acme/mgmt/pull/9", prNumber: 9, reused: false });

    expect(m.callsTo("POST", `${R}/git/trees`)[0]!.body).toEqual({
      base_tree: BASE_TREE,
      tree: [{ path: "deployment/layers/dns/main.tf", mode: "100644", type: "blob", content: 'version = "1.0.1" # ✓\n' }],
    });
    expect(m.callsTo("POST", `${R}/git/commits`)[0]!.body).toEqual({
      message: "Bump dns-records to 1.0.1 #patch",
      tree: NEW_TREE,
      parents: [BASE],
    });
    expect(m.callsTo("POST", `${R}/git/refs`)[0]!.body).toEqual({ ref: `refs/heads/${BRANCH}`, sha: NEW_COMMIT });
    expect(m.callsTo("GET", /\/pulls\?/)[0]!.path).toBe(
      `${R}/pulls?head=acme%3Acflz-ui%2Fbump-dns-records-1.0.1&state=open&per_page=10`,
    );
    expect(m.callsTo("POST", `${R}/pulls`)[0]!.body).toEqual({
      title: "Bump dns-records 1.0.0 -> 1.0.1",
      body: "body",
      head: BRANCH,
      base: "main",
    });
    expect(m.callsTo("PATCH", /refs/)).toHaveLength(0);
  });

  it("reuses an open PR without pushing when the branch already has the same tree", async () => {
    const { m, writer } = server({ openPr: true, branchExists: true, headTree: NEW_TREE });
    const res = await writer.openPullRequest(input());
    expect(res).toEqual({ prUrl: "https://github.com/acme/mgmt/pull/7", prNumber: 7, reused: true });
    expect(m.callsTo("POST", `${R}/git/commits`)).toHaveLength(0);
    expect(m.callsTo("PATCH", /refs/)).toHaveLength(0);
    expect(m.callsTo("POST", /refs|pulls$/)).toHaveLength(0);
  });

  it("force-updates the branch and reuses the PR when content differs", async () => {
    const { m, writer } = server({ openPr: true, branchExists: true, headTree: "9".repeat(40) });
    const res = await writer.openPullRequest(input());
    expect(res).toEqual({ prUrl: "https://github.com/acme/mgmt/pull/7", prNumber: 7, reused: true });
    expect(m.callsTo("PATCH", `${R}/git/refs/heads/${BRANCH}`)[0]!.body).toEqual({ sha: NEW_COMMIT, force: true });
    expect(m.callsTo("POST", `${R}/pulls`)).toHaveLength(0);
  });

  it("force-updates an existing branch with no open PR and opens a new PR", async () => {
    const { m, writer } = server({ branchExists: true });
    const res = await writer.openPullRequest(input());
    expect(res.reused).toBe(false);
    expect(m.callsTo("PATCH", `${R}/git/refs/heads/${BRANCH}`)).toHaveLength(1);
    expect(m.callsTo("POST", `${R}/git/refs`)).toHaveLength(0);
  });

  it.each(["main", "feature/x", "cflz-ui/", "cflz-ui/../main", "cflz-ui/a b", "xcflz-ui/a"])(
    "refuses branch %j before calling GitHub",
    async (branch) => {
      const { m, writer } = server({});
      await expect(writer.openPullRequest(input({ branch }))).rejects.toThrow(/cflz-ui\/|Invalid branch/);
      expect(m.calls).toHaveLength(0);
    },
  );

  it("refuses changes under .github/workflows before calling GitHub", async () => {
    const { m, writer } = server({});
    await expect(
      writer.openPullRequest(input({ changes: [{ path: ".github/workflows/ci.yml", content: "x" }] })),
    ).rejects.toThrow(/workflows/);
    await expect(
      writer.openPullRequest(input({ changes: [{ path: ".GitHub/Workflows/ci.yml", content: "x" }] })),
    ).rejects.toThrow(/workflows/);
    expect(m.calls).toHaveLength(0);
  });

  it("refuses unsafe paths, empty changes and a bad base sha", async () => {
    const { m, writer } = server({});
    await expect(writer.openPullRequest(input({ changes: [] }))).rejects.toThrow(/No file changes/);
    await expect(writer.openPullRequest(input({ changes: [{ path: "../x", content: "" }] }))).rejects.toThrow(/Invalid file path/);
    await expect(writer.openPullRequest(input({ changes: [{ path: "/abs", content: "" }] }))).rejects.toThrow(/Invalid file path/);
    await expect(writer.openPullRequest(input({ baseSha: "main" }))).rejects.toThrow(/Invalid base sha/);
    expect(m.calls).toHaveLength(0);
  });

  it("treats a concurrent 'PR already exists' as reuse", async () => {
    const m = mockFetch()
      .on("GET", `${R}/git/commits/${BASE}`, { json: { sha: BASE, tree: { sha: BASE_TREE } } })
      .on("POST", `${R}/git/trees`, { status: 201, json: { sha: NEW_TREE } })
      .on("GET", /\/pulls\?/, { json: [] }, 1)
      .on("GET", /\/pulls\?/, { json: [{ number: 11, html_url: "u11" }] })
      .on("GET", /git\/ref\/heads/, { status: 404, json: {} })
      .on("POST", `${R}/git/commits`, { status: 201, json: { sha: NEW_COMMIT } })
      .on("POST", `${R}/git/refs`, { status: 201, json: {} })
      .on("GET", R, { json: { default_branch: "main" } })
      .on("POST", `${R}/pulls`, { status: 422, json: { message: "Validation Failed" } });
    const writer = createPullRequestWriter(new GitHubClient({ fetch: m.fetch }), "acme", "mgmt");
    expect(await writer.openPullRequest(input())).toEqual({ prUrl: "u11", prNumber: 11, reused: true });
  });
});
