/// <reference types="node" />
/**
 * In-memory RepoReader for tests. Blob SHAs are real git blob SHAs of the content, so a
 * fake built from a fixture copy of the template has the same SHAs as the upstream tag.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { RepoReader, RepoTree, TreeEntry } from "../../src/shared/ports";

export const FIXTURES_DIR = fileURLToPath(new URL("../fixtures/", import.meta.url));

/** Template fixture folder for a tag, e.g. templateFixtureDir("v2.0.0"). */
export function templateFixtureDir(tag: string): string {
  return join(FIXTURES_DIR, "cflz-management", tag);
}

/** git's blob id: sha1("blob <bytes>\0<content>"). */
export function gitBlobSha(content: string): string {
  const body = Buffer.from(content, "utf8");
  return createHash("sha1")
    .update(Buffer.concat([Buffer.from(`blob ${body.length}\0`, "utf8"), body]))
    .digest("hex");
}

/** Every file under `dir`, keyed by forward-slash path relative to it, read as UTF-8 (bytes kept, CRLF kept). */
export function loadFixtureFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out[relative(dir, full).split(sep).join("/")] = readFileSync(full, "utf8");
    }
  };
  walk(dir);
  return out;
}

export interface FakeReaderOptions {
  owner?: string;
  repo?: string;
  defaultBranch?: string;
  commitSha?: string;
  treeSha?: string;
  tags?: string[];
  truncated?: boolean;
  /** Milliseconds each getBlobText waits, to exercise concurrency limits. */
  blobDelayMs?: number;
}

export interface FakeRepoReader extends RepoReader {
  /** path -> content the fake serves. Mutate freely between calls. */
  files: Record<string, string>;
  calls: { getTree: number; getBlobText: number; getFileText: number };
  /** Highest number of getBlobText calls in flight at once. */
  maxConcurrentBlobs: number;
}

/** A RepoReader over `files` (path -> content). Every ref resolves to the same files. */
export function createFakeReader(files: Record<string, string>, opts: FakeReaderOptions = {}): FakeRepoReader {
  let inFlight = 0;
  const reader: FakeRepoReader = {
    owner: opts.owner ?? "acme",
    repo: opts.repo ?? "cflz-management",
    files,
    calls: { getTree: 0, getBlobText: 0, getFileText: 0 },
    maxConcurrentBlobs: 0,

    async getDefaultBranch() {
      return opts.defaultBranch ?? "main";
    },

    async getTree(ref: string): Promise<RepoTree> {
      reader.calls.getTree++;
      const entries: TreeEntry[] = [];
      const dirs = new Set<string>();
      for (const [path, content] of Object.entries(reader.files)) {
        entries.push({ path, type: "blob", sha: gitBlobSha(content) });
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
      }
      for (const d of dirs) entries.push({ path: d, type: "tree", sha: gitBlobSha(`tree:${d}`) });
      entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return {
        ref,
        commitSha: opts.commitSha ?? "c0ffee0000000000000000000000000000000000",
        treeSha: opts.treeSha ?? "7ree000000000000000000000000000000000000",
        entries,
        truncated: opts.truncated ?? false,
      };
    },

    async getBlobText(sha: string): Promise<string> {
      reader.calls.getBlobText++;
      inFlight++;
      reader.maxConcurrentBlobs = Math.max(reader.maxConcurrentBlobs, inFlight);
      try {
        if (opts.blobDelayMs) await new Promise((r) => setTimeout(r, opts.blobDelayMs));
        for (const content of Object.values(reader.files)) if (gitBlobSha(content) === sha) return content;
        throw new Error(`blob not found: ${sha}`);
      } finally {
        inFlight--;
      }
    },

    async getFileText(path: string): Promise<string | null> {
      reader.calls.getFileText++;
      return reader.files[path] ?? null;
    },

    async listSemverTags() {
      return opts.tags ?? [];
    },
  };
  return reader;
}

/** A fake reader serving a fixture folder, e.g. fakeReaderFromDir(templateFixtureDir("v2.0.0")). */
export function fakeReaderFromDir(dir: string, opts?: FakeReaderOptions): FakeRepoReader {
  return createFakeReader(loadFixtureFiles(dir), opts);
}
