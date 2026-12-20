import type { Env } from "./env";
import type { Me } from "../shared/api";

/** Hono environment for the Worker app: bindings plus the authenticated user set by requireAccess(). */
export type AppEnv = { Bindings: Env; Variables: { user: Me } };
