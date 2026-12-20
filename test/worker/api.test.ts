import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiError, AuditEntry, Me, Overview, TemplateDiff, UpdateResult } from "../../src/shared/api";
import { GitHubClient } from "../../src/worker/github/client";
import { createPullRequestWriter, PullRequestInputError } from "../../src/worker/github/pr-writer";
import worker from "../../src/worker/index";
import { toApiError } from "../../src/worker/services/errors";
import { branchFor } from "../../src/worker/services/updates";
import { loadFixtureFiles, templateFixtureDir } from "../helpers/fake-reader";
import { ADMIN, apiGet, apiPost, BASE, FakeNetwork, makeCtx, makeEnv, READER, type TestEnv } from "./harness";

const RULES = "deployment/layers/rules/rules.tf";
const GATEWAY = "deployment/layers/gateway/gateway.tf";

/** Customer = template v2.0.0, but gateway pinned one minor behind the template. */
function customerFiles(extra: Record<string, string> = {}): Record<string, string> {
  const files = loadFixtureFiles(templateFixtureDir("v2.0.0"));
  files[GATEWAY] = files[GATEWAY]!.replace(/(lz-gateway\/cloudflare"\r?\n\s*version = )"1\.1\.0"/, '$1"1.0.0"');
  expect(files[GATEWAY]).toContain('version = "1.0.0"');
  return { ...files, ...extra };
}

let net: FakeNetwork;
let t: TestEnv;

async function call(req: Request, env = t.env): Promise<Response> {
  const { ctx } = makeCtx();
  return worker.fetch!(req as Request<unknown, IncomingRequestCfProperties>, env, ctx);
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

beforeEach(() => {
  net = new FakeNetwork({ customerFiles: customerFiles() });
  vi.stubGlobal("fetch", net.fetch);
  t = makeEnv();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("auth and routing", () => {
  it("GET /api/me returns the dev user with the admin role", async () => {
    const res = await call(apiGet("/api/me"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await json<Me>(res)).toEqual({ email: ADMIN, role: "admin", groups: [] });
  });

  it("the dev bypass is ignored off localhost: no Access token -> 401", async () => {
    const res = await call(new Request("https://cflz.example.com/api/me"));
    expect(res.status).toBe(401);
    expect(await json<ApiError>(res)).toMatchObject({ code: "unauthenticated" });
  });

  it("unknown /api paths are a JSON 404", async () => {
    const res = await call(apiGet("/api/nope"));
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await json<ApiError>(res)).toEqual({ error: "Not found", code: "bad_request" });
  });

  it("a reader can read but is forbidden from every POST and from the audit log", async () => {
    const env = makeEnv({ DEV_AUTH_EMAIL: READER }).env;
    expect(await json<Me>(await call(apiGet("/api/me"), env))).toMatchObject({ role: "reader" });

    for (const req of [apiPost("/api/refresh", {}), apiPost("/api/updates", { items: [{ module: "gateway", targetVersion: "1.1.0" }] })]) {
      const res = await call(req, env);
      expect(res.status).toBe(403);
      expect(await json<ApiError>(res)).toMatchObject({ code: "forbidden" });
    }
    expect((await call(apiGet("/api/audit"), env)).status).toBe(403);
    expect(net.githubCalls("POST")).toHaveLength(0);
  });

  it("CSRF: POST without the header, with another Origin, or as a form is refused", async () => {
    const body = { items: [{ module: "gateway", targetVersion: "1.1.0" }] };
    const cases = [
      apiPost("/api/updates", body, { "X-CFLZ-Request": "" }),
      apiPost("/api/updates", body, { Origin: "https://evil.example" }),
      apiPost("/api/updates", body, { "Content-Type": "application/x-www-form-urlencoded" }),
    ];
    for (const req of cases) {
      const res = await call(req);
      expect(res.status).toBe(403);
      expect(await json<ApiError>(res)).toMatchObject({ code: "forbidden" });
    }
    expect(net.calls).toHaveLength(0);
  });
});

describe("GET /api/overview", () => {
  it("builds the catalog inline on first use and reports drift", async () => {
    const res = await call(apiGet("/api/overview"));
    expect(res.status).toBe(200);
    const ov = await json<Overview>(res);

    expect(ov.repo).toEqual({ owner: "acme", name: "cflz-acme", defaultBranch: "main", url: "https://github.com/acme/cflz-acme" });
    expect(ov.commitSha).toBe(net.customerHead.sha);
    expect(ov.template).toMatchObject({ customerVersion: "2.0.0", source: "inferred", latest: "2.0.0", drift: "current" });

    const byName = new Map(ov.modules.map((m) => [m.module, m]));
    expect(byName.get("gateway")).toMatchObject({
      versionsInUse: ["1.0.0"],
      templatePinned: "1.1.0",
      vsTemplate: "minor",
      updateTargets: [{ version: "1.1.0", kind: "template", level: "minor" }],
    });
    expect(byName.get("cache-rules")).toMatchObject({
      templatePinned: "1.0.0",
      upstreamLatest: "1.1.0",
      updateTargets: [{ version: "1.1.0", kind: "upstream", level: "minor" }],
    });
    expect(byName.get("tunnel")!.updateTargets).toEqual([{ version: "2.0.1", kind: "upstream", level: "patch" }]);

    expect(t.kv.json("catalog:v1")).toBeTruthy();
    expect(t.kv.json("overview:v1")).toBeTruthy();
    // Reads only use the read-scoped installation token.
    expect(net.writes.tokenRequests.every((r) => r.permissions.contents === "read")).toBe(true);
  });

  it("serves the cached overview while the head is unchanged", async () => {
    await call(apiGet("/api/overview"));
    const registryCalls = net.calls.filter((c) => c.url.includes("registry.terraform.io")).length;
    const blobCalls = net.githubCalls().filter((c) => c.path.includes("/git/blobs/")).length;

    const res = await call(apiGet("/api/overview"));
    expect(res.status).toBe(200);
    expect(net.calls.filter((c) => c.url.includes("registry.terraform.io")).length).toBe(registryCalls);
    expect(net.githubCalls().filter((c) => c.path.includes("/git/blobs/")).length).toBe(blobCalls);
  });

  it("maps a GitHub 401 to a safe 502 upstream error", async () => {
    net.githubFailure = { status: 401, json: { message: "Bad credentials" } };
    const res = await call(apiGet("/api/overview"));
    expect(res.status).toBe(502);
    const body = await json<ApiError>(res);
    expect(body.code).toBe("upstream");
    expect(body.error).toMatch(/GitHub refused/);
    expect(JSON.stringify(body)).not.toMatch(/ghs_|Bearer|stack|at \w+ \(/);
  });

  it("says so when GitHub's rate limit is hit", async () => {
    net.githubFailure = {
      status: 403,
      json: { message: "API rate limit exceeded" },
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" },
    };
    const res = await call(apiGet("/api/overview"));
    expect(res.status).toBe(502);
    expect((await json<ApiError>(res)).error).toMatch(/rate limit/i);
  });

  it("maps a Registry outage to 502 upstream", async () => {
    net.registryDown = true;
    const res = await call(apiGet("/api/overview"));
    expect(res.status).toBe(502);
    expect(await json<ApiError>(res)).toMatchObject({ code: "upstream" });
  });

  it("a misconfigured deployment is a 500 that names the setting", async () => {
    const res = await call(apiGet("/api/overview"), makeEnv({ GITHUB_OWNER: "REPLACE" }).env);
    expect(res.status).toBe(500);
    expect(await json<ApiError>(res)).toEqual({ code: "internal", error: "Server misconfigured: GITHUB_OWNER is not set." });
  });
});

describe("GET /api/template/diff", () => {
  it("diffs the customer copy against the latest template", async () => {
    const res = await call(apiGet("/api/template/diff"));
    expect(res.status).toBe(200);
    const diff = await json<TemplateDiff>(res);
    expect(diff).toMatchObject({ from: "2.0.0", to: "2.0.0", compareUrl: null, touchesWorkflows: false });
    expect(diff.files).toEqual([{ path: GATEWAY, status: "customised", category: "layer" }]);
  });

  it("uses the marker version and links the upstream compare", async () => {
    net = new FakeNetwork({
      customerFiles: customerFiles({
        ".cflz-template.json": JSON.stringify({ template: "CloudflareLandingZone/cflz-management", version: "1.0.2" }),
      }),
    });
    vi.stubGlobal("fetch", net.fetch);
    const diff = await json<TemplateDiff>(await call(apiGet("/api/template/diff")));
    expect(diff.from).toBe("1.0.2");
    expect(diff.to).toBe("2.0.0");
    expect(diff.compareUrl).toBe("https://github.com/CloudflareLandingZone/cflz-management/compare/v1.0.2...v2.0.0");
    expect(diff.files.length).toBeGreaterThan(0);
  });
});

describe("POST /api/updates", () => {
  it("opens a PR that rewrites only the one pin, keeps alignment, and audits it", async () => {
    const before = net.customerHead.files[RULES]!;
    const res = await call(apiPost("/api/updates", { items: [{ module: "cache-rules", targetVersion: "1.1.0" }] }));
    expect(res.status).toBe(200);
    const result = await json<UpdateResult>(res);
    expect(result).toEqual({
      prUrl: "https://github.com/acme/cflz-acme/pull/41",
      prNumber: 41,
      branch: "cflz-ui/bump-cache-rules-1.1.0",
      reused: false,
      changedFiles: [RULES],
    });

    // The commit tree holds exactly one file: the rewritten layer file.
    expect(net.writes.trees).toHaveLength(1);
    const tree = net.writes.trees[0];
    expect(tree.base_tree).toBe(net.customerHead.treeSha);
    expect(tree.tree).toHaveLength(1);
    expect(tree.tree[0]).toMatchObject({ path: RULES, mode: "100644", type: "blob" });
    const after: string = tree.tree[0].content;

    const b = before.split("\n");
    const a = after.split("\n");
    expect(a).toHaveLength(b.length);
    const changed = b.flatMap((line, i) => (line === a[i] ? [] : [i]));
    expect(changed).toHaveLength(1);
    const i = changed[0]!;
    expect(b[i - 1]).toContain("lz-cache-rules/cloudflare");
    expect(b[i]).toBe('  version = "1.0.0"');
    expect(a[i]).toBe('  version = "1.1.0"');
    // The other four modules in rules.tf keep their pins.
    expect(after.match(/version = "1\.0\.0"/g)).toHaveLength(4);

    // One commit on the scanned head, tagged #patch for the customer's ci.yml.
    expect(net.writes.commits).toHaveLength(1);
    expect(net.writes.commits[0].parents).toEqual([net.customerHead.sha]);
    expect(net.writes.commits[0].message).toMatch(/^Bump lz-cache-rules to 1\.1\.0\n/);
    expect(net.writes.commits[0].message).toMatch(/#patch$/);
    expect(net.writes.refs[0]).toMatchObject({ ref: "refs/heads/cflz-ui/bump-cache-rules-1.1.0" });

    const pr = net.writes.pulls[0];
    expect(pr).toMatchObject({ title: "Bump lz-cache-rules to 1.1.0", head: "cflz-ui/bump-cache-rules-1.1.0", base: "main" });
    expect(pr.body).toContain("| lz-cache-rules | 1.0.0 | 1.1.0 | upstream (ahead of template) |");
    expect(pr.body).toContain(
      "https://github.com/CloudflareLandingZone/terraform-cloudflare-lz-cache-rules/compare/v1.0.0...v1.1.0",
    );
    expect(pr.body).toMatch(/deviates from the template/);
    expect(pr.body).toContain(`Requested by ${ADMIN} via CFLZ UI Manager`);

    // Writes used the write-scoped token; the PR writer never touched another repo.
    expect(net.writes.tokenRequests.some((r) => r.permissions.contents === "write" && r.permissions.pull_requests === "write")).toBe(true);
    for (const c of net.githubCalls().filter((c) => c.method !== "GET")) {
      if (c.path.startsWith("/repos/")) expect(c.path).toMatch(/^\/repos\/acme\/cflz-acme\//);
    }

    // Audit.
    expect(t.db.rows).toHaveLength(1);
    const row = t.db.rows[0]!;
    expect(row).toMatchObject({ email: ADMIN, action: "update", pr_url: result.prUrl });
    expect(JSON.parse(row.detail)).toMatchObject({
      items: [{ module: "cache-rules", from: "1.0.0", to: "1.1.0", kind: "upstream" }],
      branch: result.branch,
      changedFiles: [RULES],
      commitSha: net.customerHead.sha,
    });

    const audit = await json<AuditEntry[]>(await call(apiGet("/api/audit")));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ id: 1, email: ADMIN, action: "update", prUrl: result.prUrl });
    expect((audit[0]!.detail as { items: unknown[] }).items).toHaveLength(1);
  });

  it("bundles several modules on a hashed branch", async () => {
    const items = [
      { module: "gateway", targetVersion: "1.1.0" },
      { module: "cache-rules", targetVersion: "1.1.0" },
    ];
    const res = await call(apiPost("/api/updates", { items }));
    expect(res.status).toBe(200);
    const result = await json<UpdateResult>(res);
    expect(result.branch).toMatch(/^cflz-ui\/bump-[0-9a-f]{10}$/);
    expect(result.branch).toBe(await branchFor([...items].reverse()));
    expect(result.changedFiles).toEqual([GATEWAY, RULES]);
    expect(net.writes.trees[0].tree.map((e: { path: string }) => e.path).sort()).toEqual([GATEWAY, RULES]);
    expect(net.writes.pulls[0].title).toBe("Bump 2 CFLZ modules");
    expect(net.writes.pulls[0].body).toContain("| lz-gateway | 1.0.0 | 1.1.0 | template |");
  });

  it("reuses the open PR when the same change is requested again", async () => {
    const body = { items: [{ module: "cache-rules", targetVersion: "1.1.0" }] };
    const first = await json<UpdateResult>(await call(apiPost("/api/updates", body)));
    // The branch now points at the new commit, whose tree is the one just created.
    const commitSha = net.customer.refs.get(first.branch)!;
    const created = net.customer.commits.get(commitSha)!;
    const treeSha = created.treeSha;
    expect(treeSha).toBeTruthy();

    const second = await json<UpdateResult>(await call(apiPost("/api/updates", body)));
    expect(second).toMatchObject({ prUrl: first.prUrl, reused: true });
    expect(net.writes.pulls).toHaveLength(1);
  });

  it("rejects a target that isn't offered with 400, writes nothing, and audits the failure", async () => {
    for (const items of [
      [{ module: "tunnel", targetVersion: "3.0.0" }],
      [{ module: "gateway", targetVersion: "1.0.9" }],
      [{ module: "no-such-module", targetVersion: "1.0.0" }],
    ]) {
      const res = await call(apiPost("/api/updates", { items }));
      expect(res.status).toBe(400);
      expect(await json<ApiError>(res)).toMatchObject({ code: "bad_request" });
    }
    expect(net.githubCalls("POST").filter((c) => c.path.startsWith("/repos/"))).toHaveLength(0);
    expect(t.db.rows.map((r) => r.action)).toEqual(["update.failed", "update.failed", "update.failed"]);
    expect(JSON.parse(t.db.rows[0]!.detail)).toMatchObject({ items: [{ module: "tunnel", to: "3.0.0" }] });
  });

  it("rejects malformed bodies with 400 before touching GitHub", async () => {
    const bodies: unknown[] = [
      {},
      { items: [] },
      { items: "gateway" },
      { items: [{ module: "gateway" }] },
      { items: [{ module: "Gateway", targetVersion: "1.1.0" }] },
      { items: [{ module: "../.github/workflows/deploy", targetVersion: "1.1.0" }] },
      { items: [{ module: "gateway", targetVersion: "v1.1.0" }] },
      { items: [{ module: "gateway", targetVersion: "~> 1.1" }] },
    ];
    for (const body of bodies) {
      const res = await call(apiPost("/api/updates", body));
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const notJson = new Request(`${BASE}/api/updates`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CFLZ-Request": "1", Origin: BASE },
      body: "{",
    });
    expect((await call(notJson)).status).toBe(400);
    expect(net.calls).toHaveLength(0);
  });

  it("can never write under .github/workflows: the writer refuses before any GitHub call, mapped to 400", async () => {
    const writer = createPullRequestWriter(new GitHubClient({ token: "x", fetch: net.fetch }), "acme", "cflz-acme");
    const err = await writer
      .openPullRequest({
        branch: "cflz-ui/bump-x-1.0.0",
        baseSha: net.customerHead.sha,
        title: "t",
        body: "b",
        commitMessage: "m #patch",
        changes: [{ path: ".github/workflows/deploy.yml", content: "x" }],
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PullRequestInputError);
    expect(toApiError(err)).toMatchObject({ status: 400, body: { code: "bad_request" } });
    expect(net.calls).toHaveLength(0);
  });

  it("a failed audit write doesn't fail the update", async () => {
    t.db.fail = true;
    const res = await call(apiPost("/api/updates", { items: [{ module: "tunnel", targetVersion: "2.0.1" }] }));
    expect(res.status).toBe(200);
    expect(net.writes.pulls).toHaveLength(1);
  });

  it("a GitHub failure while writing is audited and returned as 502", async () => {
    // Let reads through, fail the first write.
    const orig = net.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
      if ((init.method ?? "GET") === "POST" && String(input).endsWith("/git/trees")) {
        return new Response(JSON.stringify({ message: "Resource not accessible by integration" }), { status: 403 });
      }
      return orig(input, init);
    });
    const res = await call(apiPost("/api/updates", { items: [{ module: "tunnel", targetVersion: "2.0.1" }] }));
    expect(res.status).toBe(502);
    expect(t.db.rows.map((r) => r.action)).toEqual(["update.failed"]);
    expect(JSON.parse(t.db.rows[0]!.detail).error).toMatch(/GitHub refused/);
  });
});

describe("POST /api/refresh and scheduled()", () => {
  it("refresh rebuilds catalog and overview, and is audited", async () => {
    const res = await call(apiPost("/api/refresh", {}));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(t.kv.json<Overview>("overview:v1")!.commitSha).toBe(net.customerHead.sha);
    expect(t.db.rows.map((r) => r.action)).toEqual(["refresh"]);
  });

  it("scheduled() refreshes catalog and overview", async () => {
    const { ctx, settle } = makeCtx();
    await worker.scheduled!({ cron: "*/30 * * * *", scheduledTime: Date.now(), type: "scheduled", noRetry() {} } as ScheduledController, t.env, ctx);
    await settle();
    expect(t.kv.json("catalog:v1")).toBeTruthy();
    expect(t.kv.json<Overview>("overview:v1")!.commitSha).toBe(net.customerHead.sha);
  });

  it("scheduled() logs and swallows failures", async () => {
    net.registryDown = true;
    const { ctx, settle } = makeCtx();
    await worker.scheduled!({ cron: "*/30 * * * *", scheduledTime: Date.now(), type: "scheduled", noRetry() {} } as ScheduledController, t.env, ctx);
    await expect(settle()).resolves.toEqual([false]);
    expect(console.error).toHaveBeenCalled();
    expect(t.kv.json("catalog:v1")).toBeUndefined();
  });
});
