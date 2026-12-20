/** Worker bindings. Keep in step with cloudflare.config.ts. */
export interface Env {
  ASSETS: Fetcher;
  CACHE: KVNamespace;
  DB: D1Database;

  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  ADMIN_GROUPS: string;
  ADMIN_EMAILS: string;
  READ_GROUPS: string;
  READ_EMAILS: string;

  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_APP_ID: string;
  GITHUB_INSTALLATION_ID: string;
  /** Secret. PKCS#8 PEM ("BEGIN PRIVATE KEY"), converted from GitHub's PKCS#1 download. */
  GITHUB_APP_PRIVATE_KEY: string;

  UPSTREAM_ORG: string;
  TEMPLATE_REPO: string;
  REGISTRY_NAMESPACE: string;
  REGISTRY_PROVIDER: string;

  /** Dev only: honoured only when the request host is localhost/127.0.0.1. */
  DEV_AUTH_EMAIL?: string;
}
