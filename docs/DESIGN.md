# CFLZ UI Manager: design (v1)

A web UI that shows one customer how far their Cloudflare Landing Zone management repo has drifted from upstream, and opens pull requests for safe module bumps.

## Decisions

| Topic | Decision |
|---|---|
| Tenancy | One deployment per customer: its own Worker, D1, KV, Access app and GitHub App. No shared credentials between customers. |
| Hosting | Cloudflare Worker (Hono API under `/api`) + React SPA served by Workers Static Assets. `workers_dev` and preview URLs off. |
| Login | Cloudflare Access in front of the hostname. The Worker validates `Cf-Access-Jwt-Assertion` on every `/api` request and fails closed. |
| Roles | `admin` / `reader`, from IdP groups (Entra ID object IDs or Google Workspace group emails) or emails in the deployment's vars. Groups come from Access `get-identity`, because the JWT does not carry them. |
| GitHub | A private GitHub App per customer, installed on the customer org and limited to the management repo. Permissions: metadata read, contents write, pull requests write. No `workflows`, no `actions`. |
| Unit of update | Template first. Main view = template version drift. Below it, per-module drift against the template's pin and against the newest upstream. |
| Write actions (v1) | Patch/minor module bumps as a PR. Majors are blocked and point at a template upgrade. |
| Template upgrade (v1) | Read-only: drift, changed files, upstream compare link. No PR. |
| Deploy (v1) | Read-only: shows missing-layer / missing-module / not-enabled / not-in-template, with a manual checklist. |
| Shipping | This repo is a template. Each customer gets a copy with its own `cloudflare.config.ts` values and a deploy workflow. Config is `cloudflare.config.ts` (Cloudflare Vite plugin v2); the workflow deploys the Vite build with `cf deploy --prebuilt`. Wrangler can't deploy v2 builds and isn't used. |

## Upstream facts the code relies on

- Modules: `CloudflareLandingZone/terraform-cloudflare-lz-<name>`, Registry `CloudflareLandingZone/lz-<name>/cloudflare`. Strict `vX.Y.Z` tags, no GitHub Releases.
- Template: `CloudflareLandingZone/cflz-management`, tagged `vX.Y.Z` (currently v2.0.0, v1.0.2, ...). v2 is a breaking layout change.
- Customer copies call modules in `deployment/layers/<layer>/*.tf`:
  ```hcl
  module "dns_records" {
    source  = "CloudflareLandingZone/lz-dns-records/cloudflare"
    version = "1.0.0"
  ```
  or `source = "git::https://github.com/<owner>/terraform-cloudflare-lz-<name>.git?ref=vX.Y.Z"` (private forks; read-only in v1).
- Several modules per layer (rules.tf has five). Local sources (`./modules/schema`) and `.tftest.hcl` files are ignored. Commented blocks are ignored.
- A layer runs in an account only where `deployment/accounts/<account>[/<env>]/<layer>.tfvars` exists. `scope.tf` limits where.
- Customers are meant to edit `.tfvars` only; layer code and pins arrive with template releases. A module bump PR is therefore an explicit, labelled deviation until the next template upgrade.
- The template's pin is the tested target. It can lag the newest module tag (template v2.0.0 pins lz-tunnel 2.0.0 while 2.0.1 exists).
- Customer repo `ci.yml` tags the repo on merge from `#major`/`#minor`/`#patch` in commit messages. Bump PR commits carry `#patch`.

## Template version

1. `.cflz-template.json` at the customer repo root: `{ "template": "CloudflareLandingZone/cflz-management", "version": "2.0.0" }`. Source `marker`. (Upstream change to write this at tag time is proposed separately; not part of this repo.)
2. Otherwise infer: compare the customer's file blob SHAs under `deployment/layers` and `.github` and module pins with each template release; pick the best score. Source `inferred` with a confidence 0..1.
3. Otherwise `unknown`.

## Data flow

- **Cron (every 30 min) and `POST /api/refresh`:** build the `Catalog`:
  - modules and versions from the Terraform Registry API (`/v1/modules/<namespace>` paged, then `/v1/modules/<ns>/<name>/<provider>/versions`), no auth;
  - template tags from the upstream template repo, each `TemplateRelease` read once and cached in KV forever (tags are immutable);
  - the catalog itself in KV under `catalog:v1`.
  Then scan the customer repo (`RepoScan`, cached in KV keyed by commit sha) and store the `Overview` in KV under `overview:v1`.
- **`GET /api/overview`:** serve the cached Overview; if missing or the default-branch head moved, rescan.
- **`POST /api/updates`:** re-validate every item server-side against a fresh scan and catalog (target must be in `updateTargets`), rewrite the pins, open or reuse PR on branch `cflz-ui/bump-<module>-<version>` (one item) or `cflz-ui/bump-<hash of items>` (several). PR body names the acting email, from -> to, and a link to the upstream compare. Audit to D1.

## Security

- Access JWT: header only, remote JWKS (`https://<team>/cdn-cgi/access/certs`), `iss` = `https://<team>` (no trailing slash), `aud` = the app's AUD tag. Missing or invalid -> 401. Service tokens (no email) -> 403.
- Dev bypass: `DEV_AUTH_EMAIL` honoured only when the request host is `localhost`/`127.0.0.1`.
- CSRF: every POST needs `Content-Type: application/json`, `X-CFLZ-Request: 1`, and `Origin` equal to the request origin. No CORS headers.
- Authorisation: every mutating route requires `admin`. Inputs are checked against the catalog; nothing from the client becomes a path or a ref without validation.
- GitHub App key: PKCS#8 PEM in a Worker secret; installation tokens minted per use with `repositories=[repo]` and only the needed permissions, cached in KV until 5 minutes before expiry.
- Preconditions documented for customers: branch protection with required review on `main`; plan environments limited to `main`.

## Layout

```
src/shared/api.ts         API + domain types (contract)
src/shared/ports.ts       RepoReader / PullRequestWriter interfaces
src/shared/semver.ts      semver parse/compare/drift
src/worker/env.ts         bindings
src/worker/index.ts       Hono app, routes, scheduled handler, audit
src/worker/auth/          Access JWT, identity groups, roles, CSRF middleware
src/worker/github/        App JWT + installation token, REST client, RepoReader, PullRequestWriter
src/worker/scan/          HCL module-call scanner, pin rewriter, repo scan
src/worker/catalog/       Registry client, template releases, inference, drift/overview, refresh
src/web/                  React SPA
index.html                SPA entry (Vite)
migrations/               D1 schema (audit)
test/                     vitest unit tests + fixtures
docs/SETUP.md             per-customer setup
```

## Out of scope for v1

Deploy/Deploy all write actions, template upgrade PRs, plan/apply dispatch, git-style private-fork bumps, a PR/run tracker (link to GitHub's PR filter instead).
