import { describe, expect, it } from "vitest";
import { GitHubClient, GitHubError, parseLinkHeader } from "../../src/worker/github/client";
import { mockFetch } from "./mock-fetch";

async function failure(p: Promise<unknown>): Promise<GitHubError> {
  try {
    await p;
  } catch (e) {
    return e as GitHubError;
  }
  throw new Error("expected the request to fail");
}

describe("GitHubClient", () => {
  it("sends the standard headers and bearer token", async () => {
    const m = mockFetch().on("GET", "/repos/o/r", { json: { default_branch: "main" } });
    const c = new GitHubClient({ token: "tok", fetch: m.fetch });
    await c.get("/repos/o/r");
    expect(m.calls[0]!.url).toBe("https://api.github.com/repos/o/r");
    expect(m.calls[0]!.headers).toMatchObject({
      authorization: "Bearer tok",
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "cflz-ui-manager",
    });
  });

  it("sends no Authorization header in anonymous mode", async () => {
    const m = mockFetch().on("GET", "/repos/o/r", { json: {} });
    const c = new GitHubClient({ token: null, fetch: m.fetch });
    expect(c.isAnonymous).toBe(true);
    await c.get("/repos/o/r");
    expect(m.calls[0]!.headers.authorization).toBeUndefined();
  });

  it("resolves a token provider per request", async () => {
    const m = mockFetch().on("GET", "/x", { json: {} });
    let n = 0;
    const c = new GitHubClient({ token: async () => `t${++n}`, fetch: m.fetch });
    await c.get("/x");
    await c.get("/x");
    expect(m.calls.map((x) => x.headers.authorization)).toEqual(["Bearer t1", "Bearer t2"]);
  });

  it("throws GitHubError with rate-limit details on a 403 rate limit", async () => {
    const m = mockFetch().on("GET", "/repos/o/r", {
      status: 403,
      json: { message: "API rate limit exceeded for 1.2.3.4.", documentation_url: "https://docs.github.com/x" },
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1766145600" },
    });
    const c = new GitHubClient({ token: "secret-token", fetch: m.fetch });
    const err = await failure(c.get("/repos/o/r"));
    expect(err).toBeInstanceOf(GitHubError);
    expect(err.status).toBe(403);
    expect(err.rateLimitRemaining).toBe(0);
    expect(err.rateLimitReset).toBe(1766145600);
    expect(err.githubMessage).toBe("API rate limit exceeded for 1.2.3.4.");
    expect(err.documentationUrl).toBe("https://docs.github.com/x");
    expect(err.isRateLimited).toBe(true);
    expect(err.message).toContain("403");
    expect(err.message).not.toContain("secret-token");
  });

  it("a plain 403 is not a rate limit", async () => {
    const m = mockFetch().on("GET", "/x", {
      status: 403,
      json: { message: "Resource not accessible by integration" },
      headers: { "x-ratelimit-remaining": "4990" },
    });
    const err = await failure(new GitHubClient({ fetch: m.fetch }).get("/x"));
    expect(err.isRateLimited).toBe(false);
    expect(err.rateLimitRemaining).toBe(4990);
  });

  it("includes validation error details", async () => {
    const m = mockFetch().on("POST", "/x", {
      status: 422,
      json: { message: "Validation Failed", errors: [{ message: "A pull request already exists" }] },
    });
    const err = await failure(new GitHubClient({ fetch: m.fetch }).post("/x", {}));
    expect(err.githubMessage).toBe("Validation Failed (A pull request already exists)");
  });

  it("paginates via the Link header", async () => {
    const m = mockFetch()
      .on("GET", "/items?per_page=100", {
        json: [1, 2],
        headers: {
          link: '<https://api.github.com/items?per_page=100&page=2>; rel="next", <https://api.github.com/items?per_page=100&page=3>; rel="last"',
        },
      })
      .on("GET", "/items?per_page=100&page=2", {
        json: [3, 4],
        headers: { link: '<https://api.github.com/items?per_page=100&page=3>; rel="next"' },
      })
      .on("GET", "/items?per_page=100&page=3", { json: [5] });
    const items = await new GitHubClient({ fetch: m.fetch }).paginate<number>("/items");
    expect(items).toEqual([1, 2, 3, 4, 5]);
    expect(m.calls).toHaveLength(3);
  });

  it("refuses to follow a Link to another host", async () => {
    const m = mockFetch().on("GET", "/items?per_page=100", {
      json: [1],
      headers: { link: '<https://evil.example.com/items?page=2>; rel="next"' },
    });
    await expect(new GitHubClient({ token: "t", fetch: m.fetch }).paginate("/items")).rejects.toThrow(/non-GitHub/);
  });

  it("parseLinkHeader handles missing and multiple rels", () => {
    expect(parseLinkHeader(null)).toEqual({});
    expect(parseLinkHeader('<a>; rel="next", <b>; rel="prev first"')).toEqual({ next: "a", prev: "b", first: "b" });
  });
});
