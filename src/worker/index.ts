/**
 * Worker entry: the Hono API (src/worker/routes/api.ts) and the cron that keeps the catalog and
 * overview warm. Only a default export here: named exports on the entry module are treated as entrypoints.
 */
import type { Env } from "./env";
import { app } from "./routes/api";
import { runScheduled } from "./services/scheduled";

export default {
  fetch: app.fetch,
  scheduled(_controller, env, ctx) {
    ctx.waitUntil(runScheduled(env));
  },
} satisfies ExportedHandler<Env>;
