# CFLZ UI Manager

A small web app that shows one customer how far their Cloudflare Landing Zone management repo has drifted from upstream, and opens pull requests for safe module bumps.

It runs as a Cloudflare Worker behind Cloudflare Access, with a React UI served from the same Worker. Each customer gets their own deployment: their own Worker, database, Access application and GitHub App.

## What v1 does

- **Template drift.** Shows which release of `CloudflareLandingZone/cflz-management` the customer's repo was copied from (read from `.cflz-template.json`, or inferred), the latest release, and which files an upgrade would change. Read-only: template upgrades are done by hand.
- **Module drift.** For every upstream module the repo calls: the versions in use, the version the latest template pins, the newest published version, and how far behind each is.
- **Module bumps.** Admins can open a pull request that bumps patch or minor versions. Major bumps are blocked and point at a template upgrade instead. Every pull request needs a normal review before it merges.
- **Gaps.** Modules or layers that are in the template but not deployed (or the other way round), each with a checklist of manual steps. Read-only.
- **Audit log.** Every refresh and pull request started from the app, for admins.

Not in v1: deploying layers, template upgrade pull requests, running plan or apply, bumping modules called from private forks.

## Docs

- [docs/SETUP.md](docs/SETUP.md): setting up a deployment for a customer, and local development.
- [docs/DESIGN.md](docs/DESIGN.md): decisions, data flow and security model.
- [docs/upstream-template-marker.md](docs/upstream-template-marker.md): proposal for recording the template version in customer repos.

## Development

```sh
npm ci
npm run dev        # local Worker + UI
npm run typecheck
npm test
npm run build
```

Open the app with `?mock=1` to review the UI with sample data and no backend.
