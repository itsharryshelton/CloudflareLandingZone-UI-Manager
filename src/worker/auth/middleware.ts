import type { Context, MiddlewareHandler } from "hono";
import { CSRF_HEADER, type ApiError, type Me } from "../../shared/api";
import type { AppEnv } from "../hono-env";
import { ACCESS_JWT_HEADER, AccessError, verifyAccessJwt, type VerifyOptions } from "./access";
import { getIdentity } from "./identity";
import { parseList, resolveRole } from "./roles";

const DEV_HOSTS = new Set(["localhost", "127.0.0.1"]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function deny(c: Context<AppEnv>, status: 401 | 403, code: ApiError["code"], error: string) {
  const body: ApiError = { error, code };
  return c.json(body, status);
}

/** True only for a request whose URL host is exactly localhost or 127.0.0.1. */
export function isLocalDevRequest(url: string): boolean {
  try {
    return DEV_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Authenticates the request with Cloudflare Access and sets `c.var.user`.
 * 401 when the Access header is missing or invalid; 403 for service tokens or users with no role.
 *
 * Dev bypass: when DEV_AUTH_EMAIL is set and the request host is localhost/127.0.0.1, the JWT is
 * skipped and that email is used (no groups). On any other host the bypass is ignored.
 */
export function requireAccess(options: VerifyOptions = {}): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const env = c.env;
    const devEmail = env.DEV_AUTH_EMAIL?.trim();

    if (devEmail && isLocalDevRequest(c.req.url)) {
      let role = resolveRole(devEmail, [], env);
      if (!role && parseList(env.ADMIN_EMAILS).size === 0) role = "admin";
      if (!role) return deny(c, 403, "forbidden", "DEV_AUTH_EMAIL has no role");
      const user: Me = { email: devEmail, role, groups: [] };
      c.set("user", user);
      return next();
    }
    if (devEmail) {
      console.warn("auth: DEV_AUTH_EMAIL is set but ignored for non-local host");
    }

    let identity;
    try {
      identity = await verifyAccessJwt(c.req.header(ACCESS_JWT_HEADER), env, options);
    } catch (err) {
      if (err instanceof AccessError && err.code === "forbidden") {
        return deny(c, 403, "forbidden", err.message);
      }
      if (!devEmail && isLocalDevRequest(c.req.url)) {
        return deny(
          c,
          401,
          "unauthenticated",
          "Local development has no Cloudflare Access in front of it. Set DEV_AUTH_EMAIL (and ADMIN_EMAILS) in .dev.vars, then restart npm run dev. See .dev.vars.example.",
        );
      }
      return deny(c, 401, "unauthenticated", "missing or invalid Cloudflare Access token");
    }

    const info = await getIdentity(identity.token, env, identity.email);
    const role = resolveRole(identity.email, info.groups, env);
    if (!role) return deny(c, 403, "forbidden", "you do not have access to this application");

    const user: Me = { email: identity.email, role, groups: info.groups };
    if (info.name) user.name = info.name;
    c.set("user", user);
    return next();
  };
}

/** 403 unless requireAccess() resolved the user as admin. */
export function requireAdmin(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const user = c.get("user") as Me | undefined;
    if (!user) return deny(c, 401, "unauthenticated", "not authenticated");
    if (user.role !== "admin") return deny(c, 403, "forbidden", "admin role required");
    return next();
  };
}

/**
 * CSRF guard for state-changing requests: JSON content type, the X-CFLZ-Request: 1 header,
 * and an Origin equal to the request's own origin. Never sets CORS headers.
 */
export function csrfGuard(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (SAFE_METHODS.has(c.req.method.toUpperCase())) return next();

    const contentType = (c.req.header("Content-Type") ?? "").trim().toLowerCase();
    if (!contentType.startsWith("application/json")) {
      return deny(c, 403, "forbidden", "Content-Type must be application/json");
    }
    if (c.req.header(CSRF_HEADER) !== "1") {
      return deny(c, 403, "forbidden", `missing ${CSRF_HEADER} header`);
    }
    const origin = c.req.header("Origin");
    if (!origin || origin !== new URL(c.req.url).origin) {
      return deny(c, 403, "forbidden", "cross-origin request refused");
    }
    return next();
  };
}
