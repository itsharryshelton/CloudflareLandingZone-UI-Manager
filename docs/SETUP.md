# Setting up a customer deployment

Each customer gets their own copy of this repo and their own Worker, D1 database, KV namespace, Access application and GitHub App. Nothing is shared between customers. Follow these steps once per customer.

You need:

- Admin rights on the customer's GitHub organisation.
- A Cloudflare account for the customer with Zero Trust set up and a zone for the app's hostname (for example `cflz.customer.example`).
- Admin rights in the customer's identity provider (Entra ID or Google Workspace) if you use groups for roles.
- Node.js 24 and `openssl` on your machine.

## 1. Create the repo from this template

1. On GitHub, use **Use this template** to create a private repo in the customer's organisation (or in yours, if you deploy on the customer's behalf).
2. Clone it. All later file edits happen in this copy.

## 2. Check the customer's management repo

The app opens pull requests on the customer's copy of `CloudflareLandingZone/cflz-management`. Before you connect it, make sure that repo has:

- **Branch protection on `main`** with at least one required review. The app's pull requests must never merge without a person approving them.
- **Plan environments limited to `main`** (deployment branch policy), so a branch the app pushes can't run applies.

The app never pushes to `main` and has no permission to change workflows.

## 3. Create the GitHub App

The app is private to the customer's organisation and has exactly the permissions in [`github-app-manifest.json`](../github-app-manifest.json): contents write, pull requests write, metadata read, no webhook and no events.

1. In the customer organisation go to **Settings > Developer settings > GitHub Apps > New GitHub App**.
2. Fill it in to match the manifest:
   - **GitHub App name:** `CFLZ UI Manager (<customer>)`. Names are global on GitHub, so include the customer.
   - **Homepage URL:** `https://<your hostname>`.
   - **Webhook:** clear **Active**. The app doesn't use webhooks.
   - **Repository permissions:** Contents **Read and write**, Pull requests **Read and write**, Metadata **Read-only** (set automatically). Leave everything else at **No access**. In particular, don't grant Workflows or Actions.
   - **Where can this GitHub App be installed?** **Only on this account**.
3. Select **Create GitHub App**.
4. Note the **App ID** at the top of the app's settings page.

If you prefer GitHub's manifest flow, post `github-app-manifest.json` (with the placeholders replaced) to `https://github.com/organizations/<org>/settings/apps/new` as described in [Registering a GitHub App from a manifest](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest). The result is the same app.

## 4. Install the app on the management repo only

1. In the app's settings choose **Install App**, then the customer organisation.
2. Pick **Only select repositories** and select the management repo. Nothing else.
3. After installing, the browser is on a URL ending in `/settings/installations/<number>`. That number is the **Installation ID**.

## 5. Create and convert the private key

1. In the app's settings, under **Private keys**, select **Generate a private key**. GitHub downloads a `.pem` file.
2. GitHub's key is PKCS#1 (`BEGIN RSA PRIVATE KEY`). The Worker needs PKCS#8 (`BEGIN PRIVATE KEY`). Convert it:

   ```sh
   openssl pkcs8 -topk8 -nocrypt -in app.pem -out app.pkcs8.pem
   ```

3. Keep `app.pkcs8.pem` for step 10 and then delete both files from your machine. `*.pem` is in `.gitignore`; never commit a key.

## 6. Protect the hostname with Cloudflare Access

The Worker rejects any request without a valid Access token, so Access must be in front of the hostname before anyone can use it.

1. Connect the customer's identity provider in **Zero Trust > Integrations > Identity providers** if it isn't already, and enable group information:
   - **Entra ID:** edit the provider and turn on **Support groups**. In Entra, the app registration needs the delegated Microsoft Graph permissions `Directory.Read.All` and `GroupMember.Read.All` (plus `email`, `offline_access`, `openid`, `profile`, `User.Read`) with admin consent. See [Entra ID](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/entra-id/).
   - **Google Workspace:** enable the **Admin SDK API** in the Google Cloud project used for the integration, and authorise Access to view group information when you set it up. See [Google Workspace](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/google-workspace/).
   - Test the provider and check that the result lists the user's groups.
2. In **Zero Trust > Access > Applications**, add a **Self-hosted** application for the app's hostname. Allow only the customer's identity provider.
3. Add two **Allow** policies:
   - **admins**: the people who may refresh and open update pull requests.
   - **readers**: everyone else who may look.

   Use Entra ID group **object IDs** (Azure Groups selector), Google Workspace **group emails**, or individual emails.
4. Save the application and copy its **Application Audience (AUD) tag** from the application's overview.
5. Note your team domain, `<team name>.cloudflareaccess.com`. The team name is in the Zero Trust settings, and the domain is also the host of the Access login page.

Access decides who gets in. The Worker decides who is an admin, from the same groups or emails, in step 8. Keep the two in step.

## 7. Create the D1 database and KV namespace

In the Cloudflare dashboard, for the customer's account:

1. **Storage & Databases > D1 > Create database**, named `cflz-ui-manager`. Copy its **database ID**.
2. **Storage & Databases > Workers KV > Create namespace**, for example `cflz-ui-manager-cache`. Copy its **namespace ID**.

The deploy workflow applies the D1 schema; you don't need to run migrations yourself.

## 8. Fill in `cloudflare.config.ts`

`cloudflare.config.ts` is the deployment's only config file. The Cloudflare Vite plugin (v2) builds from it and the deploy workflow ships that build with `cf deploy`. There is no `wrangler.jsonc`: Wrangler can't read this file or deploy a v2 build.

Replace every `REPLACE` value (the deploy workflow refuses to run while any are left):

| Key | Value |
|---|---|
| `domains` | The app's hostname, for example `cflz.customer.example`. It is attached as a Worker custom domain; the zone must be in the same account. |
| `env.CACHE` `bindings.kv({ id })` | KV namespace ID from step 7. |
| `env.DB` `bindings.d1({ id })` | D1 database ID from step 7. |
| `ACCESS_TEAM_DOMAIN` | Team domain from step 6, without `https://`. |
| `ACCESS_AUD` | AUD tag from step 6. |
| `ADMIN_GROUPS` / `ADMIN_EMAILS` | Comma-separated group IDs or group emails and user emails that get the admin role. |
| `READ_GROUPS` / `READ_EMAILS` | Same, for readers. If both are empty, everyone Access lets in can read. |
| `GITHUB_OWNER` / `GITHUB_REPO` | The customer's management repo, for example `customer-org` and `cflz-management`. |
| `GITHUB_APP_ID` | App ID from step 3. |
| `GITHUB_INSTALLATION_ID` | Installation ID from step 4. |

The values live under `env`, as `bindings.text("...")` or `setting("...")` (a text value in deployed builds; see Local development for why). Don't add `DEV_AUTH_EMAIL` here; it belongs only in a local `.dev.vars`. Commit and push the changes on a branch and merge them like any other change.

## 9. Create the API token for deploys

In the Cloudflare dashboard, **My Profile > API Tokens > Create Token > Custom token**, scoped to the customer's account (and the app's zone for routes):

- Account: **Workers Scripts: Edit**
- Account: **D1: Edit**
- Account: **Workers KV Storage: Edit**
- Zone (the app's zone only): **Workers Routes: Edit**

Nothing else. If the first deploy fails because it can't read the zone, add **Zone: Read** for that one zone.

## 10. Set the GitHub secrets

In the repo created in step 1, go to **Settings > Environments**, create an environment called `production`, and:

1. Add **Required reviewers** (recommended) so every deploy needs a person's approval.
2. Under **Deployment branches and tags**, allow only `main`.
3. Add these **environment secrets**:

   | Secret | Value |
   |---|---|
   | `CLOUDFLARE_API_TOKEN` | Token from step 9. |
   | `CLOUDFLARE_ACCOUNT_ID` | The customer's Cloudflare account ID. |
   | `GITHUB_APP_PRIVATE_KEY` | The whole contents of `app.pkcs8.pem` from step 5, including the `BEGIN`/`END` lines. |

Then delete the `.pem` files from your machine.

## 11. Deploy

Run the **Deploy** workflow (**Actions > Deploy > Run workflow**), or merge to `main`. It installs dependencies, runs the checks, builds with Vite, checks that no `REPLACE` values are left, applies D1 migrations (`cf d1 migrations apply <database id>`), and deploys the build with `cf deploy --prebuilt`, uploading `GITHUB_APP_PRIVATE_KEY` with the new version (`--secrets-file`).

Then open `https://<hostname>`, sign in through Access and check:

- The header shows the management repo and your role.
- The template card shows a version, and the modules table fills in. The first load scans the repo and can take a few seconds.
- As an admin, **Refresh** works and the **Audit log** lists it.

The Worker refreshes the upstream catalogue every 30 minutes on its own.

## Local development

1. `npm ci`
2. Copy `.dev.vars.example` to `.dev.vars` in the repo root (it is in `.gitignore`), and restart `npm run dev` whenever you change it. Without it, every API call on localhost returns 401, because nothing stands in for Access. The minimum is:

   ```sh
   DEV_AUTH_EMAIL=you@example.com
   ADMIN_EMAILS=you@example.com
   ```

   `DEV_AUTH_EMAIL` skips Access and signs you in as that email. The Worker honours it only when the request host is `localhost` or `127.0.0.1`, and `cloudflare.config.ts` declares it only in development mode, so it never exists in a deployed Worker. The email needs a role, so add it to `ADMIN_EMAILS` or `READ_EMAILS`.

   In `vite dev` the Vite plugin passes `.dev.vars` values only to bindings declared as secrets, so `cloudflare.config.ts` declares the role and GitHub settings as secrets in development mode. Locally they come from `.dev.vars`, not from the `REPLACE` values; unset ones are empty and `vite dev` lists them in a "Missing required secrets" warning, which is fine for the ones you don't need.
3. To talk to a real repo, also put `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_APP_ID`, `GITHUB_INSTALLATION_ID` and `GITHUB_APP_PRIVATE_KEY` (the PKCS#8 key) in `.dev.vars`. Use a test repo: the app can open pull requests on it.
4. `npm run dev` and open the URL it prints.

To work on the UI without a backend or GitHub at all, open the app with `?mock=1`. It serves fixtures that cover every drift and presence state. Add `&role=reader` to see the reader view, `&fail=401` or `&fail=403` for the error screens, and `&empty=1` for a repo with no module calls.

Checks before you push: `npm run typecheck`, `npm test`, `npm run build`.
