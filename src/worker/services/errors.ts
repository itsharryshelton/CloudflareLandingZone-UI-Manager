/**
 * Maps anything thrown inside a route to a safe ApiError. Never returns stack traces, tokens or
 * raw upstream bodies; details go to the log.
 */
import type { ApiError } from "../../shared/api";
import { RegistryError } from "../catalog/registry";
import { GitHubError } from "../github/client";
import { PullRequestInputError } from "../github/pr-writer";

export type ApiStatus = 400 | 401 | 403 | 404 | 409 | 500 | 502;

/** An error whose message is safe to show to the user. */
export class ApiFailure extends Error {
  constructor(
    readonly status: ApiStatus,
    readonly code: ApiError["code"],
    message: string,
  ) {
    super(message);
    this.name = "ApiFailure";
  }
}

export const badRequest = (msg: string) => new ApiFailure(400, "bad_request", msg);
export const conflict = (msg: string) => new ApiFailure(409, "conflict", msg);

/** Config errors thrown by app-auth carry no key material and tell the operator what to fix. */
const CONFIG_ERROR = /^GITHUB_(APP_ID|APP_PRIVATE_KEY|INSTALLATION_ID)\b/;

function rateLimitMessage(e: GitHubError): string {
  let when = "";
  if (e.retryAfter !== null) when = ` Try again in ${e.retryAfter} s.`;
  else if (e.rateLimitReset !== null) when = ` It resets at ${new Date(e.rateLimitReset * 1000).toISOString()}.`;
  return `GitHub rate limit reached.${when}`;
}

export function toApiError(err: unknown): { status: ApiStatus; body: ApiError } {
  const out = (status: ApiStatus, code: ApiError["code"], error: string) => ({ status, body: { error, code } });

  if (err instanceof ApiFailure) return out(err.status, err.code, err.message);
  if (err instanceof PullRequestInputError) return out(400, "bad_request", err.message);
  if (err instanceof GitHubError) {
    if (err.isRateLimited) return out(502, "upstream", rateLimitMessage(err));
    if (err.status === 401 || err.status === 403) {
      return out(
        502,
        "upstream",
        "GitHub refused the app's credentials. Check the GitHub App installation, its repository access and permissions.",
      );
    }
    if (err.status === 404) {
      return out(502, "upstream", "GitHub could not find the repository or object. Check GITHUB_OWNER/GITHUB_REPO and the App installation.");
    }
    if (err.status === 409) return out(409, "conflict", "GitHub reported a conflict; the repository changed. Refresh and try again.");
    return out(502, "upstream", `GitHub request failed (HTTP ${err.status}).`);
  }
  if (err instanceof RegistryError) {
    return out(502, "upstream", `Terraform Registry request failed${err.status ? ` (HTTP ${err.status})` : ""}.`);
  }
  if (err instanceof Error && CONFIG_ERROR.test(err.message)) {
    return out(500, "internal", `Server misconfigured: ${err.message}`);
  }
  return out(500, "internal", "Internal error. See the Worker logs.");
}

/** Short, safe text for audit records and logs. */
export function safeMessage(err: unknown): string {
  return toApiError(err).body.error;
}
