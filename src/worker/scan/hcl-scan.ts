/**
 * Line scanner for `module "x" { ... }` blocks in Terraform files. Not a full HCL parser:
 * it tracks brace depth outside strings, comments and heredocs, and reads the quoted
 * `source` and `version` attributes at the top level of each module block.
 */
import type { ModuleCall, SourceStyle } from "../../shared/api";
import { compareSemver, normaliseVersion, parseSemver } from "../../shared/semver";

export interface ScanOptions {
  /** Registry namespace, e.g. "CloudflareLandingZone" (matched case-insensitively). */
  registryNamespace: string;
  /** Registry provider, e.g. "cloudflare". */
  registryProvider: string;
}

// ---------- lexer ----------

/** One physical line, with comments, heredoc bodies and block comments removed from `code`. */
export interface LexedLine {
  /** Code text: strings kept as written, comments dropped. Empty for heredoc bodies and comment-only lines. */
  code: string;
  /** Brace depth (outside strings) before the line. */
  depthStart: number;
  /** Brace depth (outside strings) after the line. */
  depthEnd: number;
}

type Frame = { kind: "str" } | { kind: "interp"; braces: number };

const HEREDOC_OPEN = /^<<(-?)([A-Za-z_][A-Za-z0-9_-]*)[ \t]*$/;

/** Split text into lines (CRLF or LF) and lex each one, carrying state across lines. */
export function lexLines(text: string): LexedLine[] {
  const lines = text.split(/\r?\n/);
  const out: LexedLine[] = [];
  let depth = 0;
  let inBlockComment = false;
  let heredoc: string | null = null;
  let stack: Frame[] = [];

  for (const line of lines) {
    const depthStart = depth;

    if (heredoc !== null) {
      if (line.trim() === heredoc) heredoc = null;
      out.push({ code: "", depthStart, depthEnd: depth });
      continue;
    }

    let code = "";
    let i = 0;
    while (i < line.length) {
      const ch = line[i]!;
      const next = line[i + 1];

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          i += 2;
        } else i++;
        continue;
      }

      const top = stack[stack.length - 1];
      if (top?.kind === "str") {
        code += ch;
        if (ch === "\\") {
          if (next !== undefined) code += next;
          i += 2;
        } else if ((ch === "$" || ch === "%") && next === ch && line[i + 2] === "{") {
          // $${ and %%{ are literal, not interpolation.
          code += next + "{";
          i += 3;
        } else if ((ch === "$" || ch === "%") && next === "{") {
          code += next;
          stack.push({ kind: "interp", braces: 1 });
          i += 2;
        } else {
          if (ch === '"') stack.pop();
          i++;
        }
        continue;
      }

      // Code: top level (stack empty) or inside a template interpolation.
      if (ch === "#" || (ch === "/" && next === "/")) break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i += 2;
        continue;
      }
      if (ch === '"') {
        stack.push({ kind: "str" });
        code += ch;
        i++;
        continue;
      }
      if (ch === "<" && next === "<" && top === undefined) {
        const m = HEREDOC_OPEN.exec(line.slice(i));
        if (m) {
          heredoc = m[2]!;
          code += line.slice(i).trimEnd();
          break;
        }
      }
      if (top?.kind === "interp") {
        if (ch === "{") top.braces++;
        else if (ch === "}" && --top.braces === 0) stack.pop();
      } else if (ch === "{") depth++;
      else if (ch === "}") depth = Math.max(0, depth - 1);
      code += ch;
      i++;
    }

    // A quoted string cannot span lines; drop an unterminated one so one bad line can't poison the file.
    if (stack.some((f) => f.kind === "str")) stack = [];
    out.push({ code, depthStart, depthEnd: depth });
  }
  return out;
}

// ---------- module blocks ----------

export interface BlockAttribute {
  name: string;
  /** Unquoted string value (escapes left as written). */
  value: string;
  /** 0-based line index. */
  lineIndex: number;
}

export interface ModuleBlock {
  label: string;
  /** 0-based line index of the `module "x" {` opener. */
  lineIndex: number;
  /** Top-level `source` attributes with a quoted string value. */
  sources: BlockAttribute[];
  /** Top-level `version` attributes with a quoted string value. */
  versions: BlockAttribute[];
}

const MODULE_OPEN = /^\s*module\s+"([^"]+)"\s*\{/;
const STRING_ATTR = /^\s*(source|version)\s*=\s*"((?:[^"\\]|\\.)*)"\s*$/;

/** Every top-level module block in the text, outside comments and heredocs. */
export function findModuleBlocks(text: string): ModuleBlock[] {
  const lexed = lexLines(text);
  const blocks: ModuleBlock[] = [];
  let current: ModuleBlock | null = null;

  lexed.forEach((l, idx) => {
    if (current === null) {
      if (l.depthStart !== 0) return;
      const m = MODULE_OPEN.exec(l.code);
      if (!m) return;
      current = { label: m[1]!, lineIndex: idx, sources: [], versions: [] };
      // Attributes written on the opener line itself (`module "x" { source = "..." }`).
      const rest = l.code.slice(m[0].length).replace(/\}\s*$/, "");
      const a = STRING_ATTR.exec(rest);
      if (a) (a[1] === "source" ? current.sources : current.versions).push({ name: a[1]!, value: a[2]!, lineIndex: idx });
      if (l.depthEnd === 0) {
        blocks.push(current);
        current = null;
      }
      return;
    }

    const block: ModuleBlock = current;
    if (l.depthStart === 1) {
      const a = STRING_ATTR.exec(l.code);
      if (a) (a[1] === "source" ? block.sources : block.versions).push({ name: a[1]!, value: a[2]!, lineIndex: idx });
    }
    if (l.depthEnd === 0) {
      blocks.push(block);
      current = null;
    }
  });
  if (current !== null) blocks.push(current);
  return blocks;
}

// ---------- sources ----------

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const NAME = "([a-z0-9]+(?:[-_][a-z0-9]+)*)";
const GIT_REPO = new RegExp(`(?:^|[/:])terraform-cloudflare-lz-${NAME}(?:\\.git)?(?:/{2}[^?]*)?(?:\\?(.*))?$`, "i");

/**
 * Upstream module short name for a module source, or null when it isn't an upstream CFLZ module.
 * Registry: `<ns>/lz-<name>/<provider>` (optionally `registry.terraform.io/` first, `//subdir` after).
 * Git: any source naming the repo `terraform-cloudflare-lz-<name>`, with optional `.git`, `//subdir`, `?ref=`.
 */
export function moduleNameFromSource(
  source: string,
  opts: ScanOptions,
): { module: string; style: SourceStyle; ref: string | null } | null {
  const s = source.trim();
  if (s === "" || s.startsWith("./") || s.startsWith("../")) return null;

  const registry = new RegExp(
    `^(?:registry\\.terraform\\.io/)?${escapeRegExp(opts.registryNamespace)}/lz-${NAME}/${escapeRegExp(opts.registryProvider)}(?:/{2}.*)?$`,
    "i",
  );
  const r = registry.exec(s);
  if (r) return { module: r[1]!.toLowerCase(), style: "registry", ref: null };

  const g = GIT_REPO.exec(s);
  if (g) {
    let ref: string | null = null;
    if (g[2] !== undefined) {
      for (const pair of g[2].split("&")) {
        const eq = pair.indexOf("=");
        if (eq > 0 && pair.slice(0, eq) === "ref") {
          ref = decodeURIComponent(pair.slice(eq + 1));
        }
      }
    }
    return { module: g[1]!.toLowerCase(), style: "git", ref };
  }
  return null;
}

// ---------- scan ----------

const EXACT = /^\d+\.\d+\.\d+$/;

/** Module calls to upstream CFLZ modules in one .tf file. Blocks without a recognised source are left out. */
export function scanModuleCalls(path: string, text: string, layer: string, opts: ScanOptions): ModuleCall[] {
  const calls: ModuleCall[] = [];
  for (const block of findModuleBlocks(text)) {
    let parsed: ReturnType<typeof moduleNameFromSource> = null;
    let source: BlockAttribute | undefined;
    for (const s of block.sources) {
      parsed = moduleNameFromSource(s.value, opts);
      if (parsed) {
        source = s;
        break;
      }
    }
    if (!parsed || !source) continue;

    const base = {
      module: parsed.module,
      blockName: block.label,
      layer,
      file: path,
      line: block.lineIndex + 1,
      style: parsed.style,
      source: source.value,
    };

    if (parsed.style === "git") {
      const normalised = normaliseVersion(parsed.ref);
      calls.push({
        ...base,
        version: normalised ?? parsed.ref,
        exact: normalised !== null,
        rewritable: false,
        reason: "git-style sources are read-only in v1",
      });
      continue;
    }

    const raw = block.versions.length === 1 ? block.versions[0]!.value.trim() : null;
    const exact = raw !== null && EXACT.test(raw);
    let reason: string | undefined;
    if (block.sources.length !== 1) reason = `module block has ${block.sources.length} source attributes`;
    else if (block.versions.length === 0) reason = "no version pin: Terraform uses the newest published release";
    else if (block.versions.length > 1) reason = `module block has ${block.versions.length} version attributes`;
    else if (!exact) reason = `version "${raw}" is a constraint, not an exact X.Y.Z pin`;

    calls.push({
      ...base,
      version: raw,
      exact,
      rewritable: reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
    });
  }
  return calls;
}

/** module -> highest exact pinned version across the calls. */
export function extractPins(calls: ModuleCall[]): Record<string, string> {
  const pins: Record<string, string> = {};
  for (const c of calls) {
    if (!c.exact) continue;
    const v = normaliseVersion(c.version);
    if (!v) continue;
    const prev = pins[c.module];
    if (prev === undefined || compareSemver(parseSemver(v)!, parseSemver(prev)!) > 0) pins[c.module] = v;
  }
  return pins;
}

/** module -> layer calling it; when several layers do, the alphabetically first. */
export function extractModuleLayers(calls: ModuleCall[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of calls) {
    const prev = out[c.module];
    if (prev === undefined || c.layer < prev) out[c.module] = c.layer;
  }
  return out;
}
