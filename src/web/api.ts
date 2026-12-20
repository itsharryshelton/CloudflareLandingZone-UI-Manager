import {
  CSRF_HEADER,
  type ApiError,
  type AuditEntry,
  type Me,
  type Overview,
  type TemplateDiff,
  type UpdateRequest,
  type UpdateResult,
} from "../shared/api";

/** A failed API call. `status` is the HTTP status (0 for network errors). */
export class ApiFailure extends Error {
  readonly status: number;
  readonly code: ApiError["code"] | "network";

  constructor(status: number, code: ApiFailure["code"], message: string) {
    super(message);
    this.name = "ApiFailure";
    this.status = status;
    this.code = code;
  }
}

export interface Api {
  me(): Promise<Me>;
  overview(): Promise<Overview>;
  templateDiff(): Promise<TemplateDiff>;
  refresh(): Promise<{ ok: true }>;
  updates(req: UpdateRequest): Promise<UpdateResult>;
  audit(): Promise<AuditEntry[]>;
}

const CODES: ReadonlySet<string> = new Set([
  "unauthenticated",
  "forbidden",
  "bad_request",
  "conflict",
  "upstream",
  "internal",
]);

function isApiError(value: unknown): value is ApiError {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.error === "string" && typeof v.code === "string" && CODES.has(v.code);
}

function codeForStatus(status: number): ApiError["code"] {
  if (status === 401) return "unauthenticated";
  if (status === 403) return "forbidden";
  if (status === 409) return "conflict";
  if (status === 502 || status === 504) return "upstream";
  if (status >= 400 && status < 500) return "bad_request";
  return "internal";
}

async function request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  const init: RequestInit = { method, headers, credentials: "same-origin", redirect: "manual" };
  if (method === "POST") {
    headers["Content-Type"] = "application/json";
    headers[CSRF_HEADER] = "1";
    init.body = JSON.stringify(body ?? {});
  }

  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiFailure(0, "network", "Could not reach the server. Check your connection and try again.");
  }

  // Access redirects an expired session to its login page; with redirect: "manual" that shows up as an opaque redirect.
  if (res.type === "opaqueredirect") {
    throw new ApiFailure(401, "unauthenticated", "Your Access session has expired.");
  }

  let payload: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (!res.ok) {
    if (isApiError(payload)) throw new ApiFailure(res.status, payload.code, payload.error);
    throw new ApiFailure(res.status, codeForStatus(res.status), `Request failed with status ${res.status}.`);
  }
  if (payload === null) {
    throw new ApiFailure(res.status, "internal", "The server returned an unreadable response.");
  }
  return payload as T;
}

export const httpApi: Api = {
  me: () => request<Me>("GET", "/api/me"),
  overview: () => request<Overview>("GET", "/api/overview"),
  templateDiff: () => request<TemplateDiff>("GET", "/api/template/diff"),
  refresh: () => request<{ ok: true }>("POST", "/api/refresh", {}),
  updates: (req) => request<UpdateResult>("POST", "/api/updates", req),
  audit: () => request<AuditEntry[]>("GET", "/api/audit"),
};

function isLocalHost(): boolean {
  return typeof location !== "undefined" && (location.hostname === "localhost" || location.hostname === "127.0.0.1");
}

/** Words for a failure, as the UI shows them. */
export function describeFailure(err: unknown): { title: string; detail: string; expired?: boolean } {
  if (err instanceof ApiFailure) {
    if (err.status === 401 || err.code === "unauthenticated") {
      if (isLocalHost()) {
        return { title: "Not signed in (local development)", detail: err.message };
      }
      return { title: "Access session expired", detail: "Reload the page to sign in again.", expired: true };
    }
    if (err.status === 403 || err.code === "forbidden") {
      return { title: "No access", detail: "Your account isn't in a group allowed to use this. Ask an administrator to add you." };
    }
    if (err.code === "upstream") {
      return { title: "GitHub or the Terraform Registry didn't answer", detail: err.message };
    }
    if (err.code === "conflict") {
      return { title: "Something changed in the repository", detail: err.message };
    }
    return { title: "Request failed", detail: err.message };
  }
  return { title: "Something went wrong", detail: err instanceof Error ? err.message : String(err) };
}
