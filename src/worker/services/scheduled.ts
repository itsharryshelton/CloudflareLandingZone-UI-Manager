import type { Env } from "../env";
import { createServices, refreshAll } from "./deps";
import { safeMessage } from "./errors";

/** Cron: refresh the catalog, then rebuild the overview. Logs and never throws. */
export async function runScheduled(env: Env): Promise<boolean> {
  const started = Date.now();
  try {
    const { catalog, overview } = await refreshAll(createServices(env));
    console.log(
      `cron: catalog ${catalog.template.latest.version} (${catalog.modules.length} modules), ` +
        `overview at ${overview.commitSha.slice(0, 7)} in ${Date.now() - started} ms`,
    );
    return true;
  } catch (err) {
    console.error(`cron: refresh failed (${safeMessage(err)})`, err);
    return false;
  }
}
