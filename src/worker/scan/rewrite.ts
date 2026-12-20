/**
 * Pin rewriter: changes the quoted value of one module block's `version` attribute and
 * nothing else. Ported from the Release Manager's SourceRewriter.psm1: only the quoted
 * value changes, so indentation, the `=` alignment terraform fmt gave the attribute run,
 * comments and each line's own ending (CRLF or LF) stay byte-for-byte as they were.
 */
import type { ModuleCall } from "../../shared/api";
import { normaliseVersion } from "../../shared/semver";
import { findModuleBlocks } from "./hcl-scan";

const EXACT = /^\d+\.\d+\.\d+$/;
const VERSION_LINE = /^([ \t]*version[ \t]*=[ \t]*")((?:[^"\\]|\\.)*)(".*)$/;

/**
 * Set the `version` of the module block `call.blockName` opened at `call.line` (1-based) to `newVersion`.
 * Throws when that block isn't there, or doesn't have exactly one quoted top-level `version`.
 */
export function rewriteModuleVersion(
  text: string,
  call: Pick<ModuleCall, "blockName" | "line">,
  newVersion: string,
): string {
  if (!EXACT.test(newVersion)) throw new Error(`Not an exact X.Y.Z version: "${newVersion}"`);

  const block = findModuleBlocks(text).find((b) => b.lineIndex === call.line - 1);
  if (!block || block.label !== call.blockName) {
    throw new Error(`module "${call.blockName}" not found at line ${call.line}`);
  }
  if (block.versions.length !== 1) {
    throw new Error(
      `module "${call.blockName}" at line ${call.line} has ${block.versions.length} version attributes; expected exactly one`,
    );
  }

  // Split keeping each line's own terminator, so mixed endings survive too.
  const parts = text.split(/(\r?\n)/);
  const partIndex = block.versions[0]!.lineIndex * 2;
  const line = parts[partIndex];
  const m = line === undefined ? null : VERSION_LINE.exec(line);
  if (!m) throw new Error(`module "${call.blockName}" at line ${call.line}: version line is not a plain quoted string`);
  parts[partIndex] = m[1]! + newVersion + m[3]!;
  return parts.join("");
}

/**
 * Rewrite the pins of every call whose module has a target version.
 * `files` maps path -> current content; returns path -> new content for changed files only.
 * Throws if a call that needs changing isn't rewritable or its file is missing, so a
 * partial update is never produced.
 */
export function applyUpdates(
  files: Record<string, string>,
  calls: ModuleCall[],
  targets: Record<string, string>,
): Record<string, string> {
  const work = new Map<string, string>();
  for (const call of calls) {
    const target = targets[call.module];
    if (target === undefined) continue;
    if (normaliseVersion(call.version) === normaliseVersion(target) && call.exact) continue;
    if (!call.rewritable) {
      throw new Error(`${call.file}:${call.line} module "${call.blockName}" can't be rewritten: ${call.reason ?? "not rewritable"}`);
    }
    const current = work.get(call.file) ?? files[call.file];
    if (current === undefined) throw new Error(`File not provided: ${call.file}`);
    work.set(call.file, rewriteModuleVersion(current, call, target));
  }

  const changed: Record<string, string> = {};
  for (const [path, content] of work) {
    if (content !== files[path]) changed[path] = content;
  }
  return changed;
}
