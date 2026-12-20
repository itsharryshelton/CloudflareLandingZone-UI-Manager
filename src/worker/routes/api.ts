/**
 * The Worker's Hono app: /api routes (contract in src/shared/api.ts), auth, CSRF, JSON errors.
 */
import { Hono } from "hono";
import type { ApiError, Me } from "../../shared/api";
import { listAudit, writeAudit } from "../audit";
import { csrfGuard, requireAccess, requireAdmin } from "../auth/middleware";
import type { AppEnv } from "../hono-env";
import { buildOverview, buildTemplateDiff, createServices, ensureCatalog, refreshAll } from "../services/deps";
import { badRequest, toApiError } from "../services/errors";
import { runUpdates } from "../services/updates";

export function createApp() {
  const app = new Hono<AppEnv>();

  // API responses are per user and never cached.
  app.use("/api/*", async (c, next) => {
    await next();
    c.res.headers.set("Cache-Control", "no-store");
  });
  app.use("/api/*", requireAccess());
  app.use("/api/*", csrfGuard());

  app.get("/api/me", (c) => c.json<Me>(c.var.user));

  app.get("/api/overview", async (c) => {
    const svc = createServices(c.env);
    const catalog = await ensureCatalog(svc);
    return c.json(await buildOverview(svc, catalog));
  });

  app.get("/api/template/diff", async (c) => {
    return c.json(await buildTemplateDiff(createServices(c.env)));
  });

  app.post("/api/refresh", requireAdmin(), async (c) => {
    const { overview } = await refreshAll(createServices(c.env));
    await writeAudit(c.env.DB, {
      email: c.var.user.email,
      action: "refresh",
      detail: { commitSha: overview.commitSha, catalogRefreshedAt: overview.catalogRefreshedAt },
    });
    return c.json({ ok: true as const });
  });

  app.post("/api/updates", requireAdmin(), async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw badRequest("Body must be valid JSON");
    }
    return c.json(await runUpdates(createServices(c.env), c.var.user, body));
  });

  app.get("/api/audit", requireAdmin(), async (c) => c.json(await listAudit(c.env.DB)));

  app.notFound((c) => {
    if (new URL(c.req.url).pathname.startsWith("/api/") || new URL(c.req.url).pathname === "/api") {
      const body: ApiError = { error: "Not found", code: "bad_request" };
      return c.json(body, 404);
    }
    // Static assets normally answer before the Worker runs; pass anything else through to them.
    if (c.env?.ASSETS) return c.env.ASSETS.fetch(c.req.raw);
    return c.text("Not found", 404);
  });

  app.onError((err, c) => {
    const { status, body } = toApiError(err);
    if (status >= 500) console.error(`api: ${c.req.method} ${new URL(c.req.url).pathname} failed`, err);
    else console.warn(`api: ${c.req.method} ${new URL(c.req.url).pathname} -> ${status}: ${body.error}`);
    const res = c.json(body, status);
    res.headers.set("Cache-Control", "no-store");
    return res;
  });

  return app;
}

export const app = createApp();
