// One deployment per customer. Copy this repo per customer (template) and fill in the REPLACE values.
// This file is the only deployment config: the Cloudflare Vite plugin (v2) and `cf deploy` read it.
// Wrangler does not. See docs/SETUP.md.
import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig((ctx) => {
  // `vite dev` passes .dev.vars values to secret bindings only; text bindings keep the values below.
  // So in development the settings you may need to change locally are declared as secrets and come
  // from .dev.vars (unset ones are undefined). Builds for deployment use the text values.
  const dev = ctx.mode === "development";
  const setting = (value: string) => (dev ? bindings.secret() : bindings.text(value));

  return {
    worker: {
      name: "cflz-ui-manager",
      compatibilityDate: "2026-12-01",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint: "./src/worker/index.ts",

      // Access must be the only way in: no workers.dev, no preview URLs, one custom domain.
      workersDev: false,
      previewUrls: false,
      domains: ["REPLACE.example.com"],

      assets: {
        notFoundHandling: "single-page-application",
        runWorkerFirst: ["/api/*"],
      },

      triggers: [triggers.scheduled({ schedule: "*/30 * * * *" })],

      observability: { enabled: true },

      env: {
        CACHE: bindings.kv({ id: "REPLACE" }),
        // Schema: migrations/ (applied by the deploy workflow with `cf d1 migrations apply <id>`).
        DB: bindings.d1({ name: "cflz-ui-manager", id: "REPLACE" }),
        ASSETS: bindings.assets(),

        // Cloudflare Access
        ACCESS_TEAM_DOMAIN: bindings.text("REPLACE.cloudflareaccess.com"),
        ACCESS_AUD: bindings.text("REPLACE"),
        // Roles: comma-separated IdP group IDs/names (Entra ID object IDs or Google Workspace group emails) and emails.
        // Admin wins over reader. If both READ_* are empty, anyone Access lets in is a reader.
        ADMIN_GROUPS: setting(""),
        ADMIN_EMAILS: setting(""),
        READ_GROUPS: setting(""),
        READ_EMAILS: setting(""),

        // Customer management repo (a copy of CloudflareLandingZone/cflz-management)
        GITHUB_OWNER: setting("REPLACE"),
        GITHUB_REPO: setting("REPLACE"),
        GITHUB_APP_ID: setting("REPLACE"),
        GITHUB_INSTALLATION_ID: setting("REPLACE"),
        // PKCS#8 PEM. Uploaded by the deploy workflow with `cf deploy --secrets-file`.
        GITHUB_APP_PRIVATE_KEY: bindings.secret(),

        // Upstream
        UPSTREAM_ORG: bindings.text("CloudflareLandingZone"),
        TEMPLATE_REPO: bindings.text("cflz-management"),
        REGISTRY_NAMESPACE: bindings.text("CloudflareLandingZone"),
        REGISTRY_PROVIDER: bindings.text("cloudflare"),

        // Local development only: skip Access and sign in as this email. Declared only in development,
        // so it can never exist in a deployed Worker (which would ignore it off localhost anyway).
        ...(dev ? { DEV_AUTH_EMAIL: bindings.secret() } : {}),
      },
    },
  };
});
