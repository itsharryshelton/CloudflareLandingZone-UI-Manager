# Proposal: a template marker file in cflz-management

Status: proposal for `CloudflareLandingZone/cflz-management`. Nothing in that repo changes because of this document.

## Problem

A customer's management repo is a copy of the template at some tag. Nothing in the copy records which tag. This app works it out by comparing file hashes and module pins with every template release, which gives a best guess with a confidence score. The guess gets worse the more a customer has edited their copy, and it can't tell apart two releases that changed only files the customer has since replaced.

## Proposal

At tag time, cflz-management writes a file at the repo root:

```json
{
  "template": "CloudflareLandingZone/cflz-management",
  "version": "2.0.0"
}
```

- File name: `.cflz-template.json`.
- `template`: the upstream repo, `owner/name`. Lets forks of the template identify themselves.
- `version`: bare semver of the release tag (no `v`).

This app reads it first. When it is present and valid, the template version shows as "Read from .cflz-template.json" with no confidence score.

## How upstream writes it

The tag is created by the repo's CI from `#major` / `#minor` / `#patch` in commit messages, so the marker can't be committed before the version is known. Two options:

1. **Commit then tag (recommended).** In the release job, after computing the next version and before creating the tag, write `.cflz-template.json`, commit it to `main` with a message that carries no bump keyword (so it doesn't trigger another release), and tag that commit. The tagged tree then contains the right version. This needs the release job to be allowed to push to `main` (a bypass for the release bot in branch protection, or a ruleset exception).
2. **Tag first, marker in the release archive only.** Leave `main` alone and add the file only to the release archive or template-copy instructions. Simpler, but copies made with "Use this template" from `main` wouldn't get it, so option 1 is better.

Whichever is chosen, the file in the tagged tree must say the tag's own version. A test in the release job can check this: read the file at the new tag and compare.

## Existing customer copies

Customers who copied the template before the marker existed don't have it. Ways to add it:

- **On the next template upgrade.** The upgrade brings the file along with the other template files, set to the version being upgraded to. This is the normal path and needs nothing extra.
- **By hand now.** If the customer knows which release they copied, they add `.cflz-template.json` with that version in a normal pull request.
- **From this app's guess.** When this app infers the version with high confidence, an admin can confirm it and add the file by hand with that version. (This app doesn't write the file in v1; a later version could open a pull request for it.)

Customers should treat the file as template-owned: don't edit it except as part of a template upgrade, the same as layer code.
