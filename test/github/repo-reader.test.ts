import { beforeAll, describe, expect, it } from "vitest";
import { exportPKCS8, generateKeyPair } from "jose";
import { GitHubClient } from "../../src/worker/github/client";
import { createRepoReader, createUpstreamReader, decodeBase64Utf8 } from "../../src/worker/github/repo-reader";
import { b64, memoryKv, mockFetch } from "./mock-fetch";

const COMMIT = "a".repeat(40);
const TREE = "b".repeat(40);
const BLOB = "c".repeat(40);

function reader(m: ReturnType<typeof mockFetch>) {
  return createRepoReader(new GitHubClient({ token: "t", fetch: m.fetch }), "acme", "mgmt");
}

describe("createRepoReader", () => {
  it("getDefaultBranch", async () => {
    const m = mockFetch().on("GET", "/repos/acme/mgmt", { json: { default_branch: "trunk" } });
    expect(await reader(m).getDefaultBranch()).toBe("trunk");
  });

  it("getTree resolves the commit then reads the recursive tree", async () => {
    const m = mockFetch()
      .on("GET", "/repos/acme/mgmt/commits/main", { json: { sha: COMMIT, commit: { tree: { sha: TREE } } } })
      .on("GET", `/repos/acme/mgmt/git/trees/${COMMIT}?recursive=1`, {
        json: {
          sha: TREE,
          truncated: false,
          tree: [
            { path: "deployment", type: "tree", sha: "1".repeat(40), mode: "040000" },
            { path: "deployment/a.tf", type: "blob", sha: BLOB, mode: "100644", size: 3 },
            { path: "vendor", type: "commit", sha: "2".repeat(40), mode: "160000" },
          ],
        },
      });
    const t = await reader(m).getTree("main");
    expect(t).toEqual({
      ref: "main",
      commitSha: COMMIT,
      treeSha: TREE,
      truncated: false,
      entries: [
        { path: "deployment", type: "tree", sha: "1".repeat(40) },
        { path: "deployment/a.tf", type: "blob", sha: BLOB },
        { path: "vendor", type: "commit", sha: "2".repeat(40) },
      ],
    });
  });

  it("getTree keeps slashes in branch refs and reports truncation", async () => {
    const m = mockFetch()
      .on("GET", "/repos/acme/mgmt/commits/cflz-ui/bump-x", { json: { sha: COMMIT, commit: { tree: { sha: TREE } } } })
      .on("GET", /git\/trees/, { json: { sha: TREE, truncated: true, tree: [] } });
    expect((await reader(m).getTree("cflz-ui/bump-x")).truncated).toBe(true);
  });

  it("getTree rejects unsafe refs without calling GitHub", async () => {
    const m = mockFetch();
    await expect(reader(m).getTree("../../evil")).rejects.toThrow(/Invalid git ref/);
    await expect(reader(m).getTree("a b")).rejects.toThrow(/Invalid git ref/);
    expect(m.calls).toHaveLength(0);
  });

  it("getBlobText decodes multibyte UTF-8 split across base64 lines", async () => {
    const text = "# Zürich ✓ 日本語 🚀\n".repeat(10);
    const m = mockFetch().on("GET", `/repos/acme/mgmt/git/blobs/${BLOB}`, {
      json: { sha: BLOB, encoding: "base64", content: b64(text) },
    });
    expect(await reader(m).getBlobText(BLOB)).toBe(text);
  });

  it("decodeBase64Utf8 handles a 4-byte emoji", () => {
    expect(decodeBase64Utf8("8J+agA==\n")).toBe("🚀");
  });

  it("getBlobText rejects a non-sha", async () => {
    await expect(reader(mockFetch()).getBlobText("../x")).rejects.toThrow(/Invalid git object sha/);
  });

  it("getFileText reads via the contents API", async () => {
    const m = mockFetch().on("GET", "/repos/acme/mgmt/contents/.cflz-template.json?ref=main", {
      json: { type: "file", sha: BLOB, encoding: "base64", content: b64('{"version":"2.0.0","note":"é"}') },
    });
    expect(await reader(m).getFileText(".cflz-template.json", "main")).toBe('{"version":"2.0.0","note":"é"}');
  });

  it("getFileText returns null on 404 and for directories", async () => {
    const m = mockFetch()
      .on("GET", "/repos/acme/mgmt/contents/missing.json?ref=main", { status: 404, json: { message: "Not Found" } })
      .on("GET", "/repos/acme/mgmt/contents/deployment?ref=main", { json: [{ type: "file", sha: BLOB }] });
    expect(await reader(m).getFileText("missing.json", "main")).toBeNull();
    expect(await reader(m).getFileText("deployment", "main")).toBeNull();
  });

  it("getFileText falls back to the blob for files over 1 MB", async () => {
    const m = mockFetch()
      .on("GET", /\/contents\/big\.tf/, { json: { type: "file", sha: BLOB, encoding: "none", content: "" } })
      .on("GET", `/repos/acme/mgmt/git/blobs/${BLOB}`, { json: { encoding: "base64", content: b64("big") } });
    expect(await reader(m).getFileText("big.tf", "main")).toBe("big");
  });

  it("getFileText rethrows other errors", async () => {
    const m = mockFetch().on("GET", /contents/, { status: 500, json: { message: "boom" } });
    await expect(reader(m).getFileText("a.tf", "main")).rejects.toMatchObject({ status: 500 });
  });

  it("listSemverTags keeps strict vX.Y.Z, paginates and sorts highest first", async () => {
    const ref = (t: string) => ({ ref: `refs/tags/${t}`, object: { sha: COMMIT, type: "commit" } });
    const m = mockFetch()
      .on("GET", "/repos/acme/mgmt/git/matching-refs/tags/v?per_page=100", {
        json: [ref("v1.0.2"), ref("v2.0.0-rc1"), ref("v1.10.0"), ref("v1.2"), ref("very-old")],
        headers: { link: '<https://api.github.com/repos/acme/mgmt/git/matching-refs/tags/v?per_page=100&page=2>; rel="next"' },
      })
      .on("GET", "/repos/acme/mgmt/git/matching-refs/tags/v?per_page=100&page=2", {
        json: [ref("v2.0.0"), ref("v1.9.9"), ref("v01.x.0")],
      });
    expect(await reader(m).listSemverTags()).toEqual(["2.0.0", "1.10.0", "1.9.9", "1.0.2"]);
  });
});

describe("createUpstreamReader", () => {
  let env: { GITHUB_APP_ID: string; GITHUB_APP_PRIVATE_KEY: string; GITHUB_INSTALLATION_ID: string; GITHUB_REPO: string };
  beforeAll(async () => {
    const pair = await generateKeyPair("RS256", { extractable: true });
    env = {
      GITHUB_APP_ID: "42",
      GITHUB_APP_PRIVATE_KEY: await exportPKCS8(pair.privateKey),
      GITHUB_INSTALLATION_ID: "777",
      GITHUB_REPO: "mgmt",
    };
  });

  const tokenRoute = (m: ReturnType<typeof mockFetch>) =>
    m.on("POST", "/app/installations/777/access_tokens", {
      status: 201,
      json: { token: "ghs_inst", expires_at: new Date(Date.now() + 3600_000).toISOString() },
    });

  it("uses the installation token when it can read the repo", async () => {
    const m = tokenRoute(mockFetch()).on("GET", "/repos/CloudflareLandingZone/cflz-management", {
      json: { default_branch: "main" },
    });
    const r = createUpstreamReader(env, memoryKv().kv, "CloudflareLandingZone", "cflz-management", { fetch: m.fetch });
    expect(await r.getDefaultBranch()).toBe("main");
    const gets = m.callsTo("GET", /cflz-management/);
    expect(gets.every((c) => c.headers.authorization === "Bearer ghs_inst")).toBe(true);
  });

  it("falls back to anonymous on 404 for the repo", async () => {
    const m = tokenRoute(mockFetch())
      .on("GET", "/repos/CloudflareLandingZone/cflz-management", (c) =>
        c.headers.authorization ? { status: 404, json: { message: "Not Found" } } : { json: { default_branch: "main" } },
      )
      .on("GET", /matching-refs/, (c) =>
        c.headers.authorization ? { status: 500 } : { json: [{ ref: "refs/tags/v2.0.0" }] },
      );
    const r = createUpstreamReader(env, memoryKv().kv, "CloudflareLandingZone", "cflz-management", { fetch: m.fetch });
    expect(await r.listSemverTags()).toEqual(["2.0.0"]);
    expect(await r.getDefaultBranch()).toBe("main");
    const anon = m.calls.filter((c) => c.method === "GET" && !c.headers.authorization);
    expect(anon.length).toBe(2);
  });

  it("falls back to anonymous when the token cannot be minted", async () => {
    const m = mockFetch()
      .on("POST", /access_tokens/, { status: 401, json: { message: "Bad credentials" } })
      .on("GET", "/repos/CloudflareLandingZone/cflz-management", { json: { default_branch: "main" } });
    const r = createUpstreamReader(env, memoryKv().kv, "CloudflareLandingZone", "cflz-management", { fetch: m.fetch });
    expect(await r.getDefaultBranch()).toBe("main");
    expect(m.callsTo("GET", /cflz-management/)[0]!.headers.authorization).toBeUndefined();
  });

  it("a 404 for a single file after a successful probe is null, not a fallback", async () => {
    const m = tokenRoute(mockFetch())
      .on("GET", "/repos/CloudflareLandingZone/cflz-management", { json: { default_branch: "main" } })
      .on("GET", /contents/, { status: 404, json: { message: "Not Found" } });
    const r = createUpstreamReader(env, memoryKv().kv, "CloudflareLandingZone", "cflz-management", { fetch: m.fetch });
    expect(await r.getFileText("nope.json", "v2.0.0")).toBeNull();
    expect(m.calls.filter((c) => !c.headers.authorization)).toHaveLength(0);
  });
});
