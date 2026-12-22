# Recommended repository settings

For the repository owner. Checked boxes were verified on 2026-12-21 or earlier.

## Description and topics

- **Description:** `Self-hosted, OpenAI-compatible gateway for local AI models: chat, speech, images and video, with memory-safe model loading.`
- **Topics:** `local-ai`, `self-hosted`, `openai-compatible`, `llm`, `llama-cpp`, `whisper`, `stable-diffusion`, `typescript`, `bun`, `effect`
- **Social preview:** a 1280×640 image, under Settings → General.

## The `main` ruleset

- [x] Require a pull request, with squash the only merge method. A rebase merge stamps your profile name as committer.
- [x] Block force pushes and deletions.
- [ ] Require `checks`, from `ci.yml`, and remove any older required check. It passes only when every job that should run has passed. A check must exist on `main` before you require it, or nothing can merge.
- [ ] Don't require jobs from workflows that run only for some paths, such as `release.yml`. A required check that doesn't run blocks the merge.
- [ ] Turn off merge commits and rebase merging in Settings → General, to match.

## Release tags

A `v*` tag starts a release.

- [x] A tag ruleset for `refs/tags/v*` restricts creation, updates and deletion, and blocks force pushes. Repository admins can bypass it. Runtime tags such as `whisper-v0.0.2` don't match.
- [ ] Consider immutable releases, so published files and their tag can't change. Everything must then be in the draft before it's published.

## Security

- [x] Private vulnerability reporting, which `SECURITY.md` relies on.
- [x] Secret scanning and push protection.
- [ ] Dependabot alerts and security updates. Version updates are already configured.

## Actions

- [x] Read-only workflow permissions by default. Workflows ask for more per job.
- [x] Approval to run workflows for first-time contributors.
- [x] Actions can't approve pull requests.
- [ ] Allow selected actions only, and require full-length commit SHAs. Allow GitHub's own actions plus `fsfe/reuse-action` and `oven-sh/setup-bun`.
- [ ] Add a `release` environment with you as required reviewer, limited to `v*` tags and `main`. Keep `prevent_self_review` off, or a sole maintainer can't approve a release. Add `environment: release` to every job that reads the signing secrets **before** moving the secrets into it, or releases fail.

## General

- [ ] Delete head branches on merge.
- [ ] Turn on Discussions if you want a place for questions, and link it from `SUPPORT.md`.
- [ ] Turn off the Wiki and Projects if unused.
- [ ] Create the labels proposed in [labels](labels.md).

## Documentation site

The site is built on every docs change but not published. To publish it to `https://timsexperiments.github.io/LocalBase/`:

- [ ] Settings → Pages: set the source to **GitHub Actions**.
- [ ] Settings → Secrets and variables → Actions → Variables: set `DOCS_PAGES_ENABLED` to `true`.
- [ ] Run the **Docs site** workflow from `main`, or push a docs change.

## Release credentials

- [ ] Put `RELEASE_AUTOMATION_PRIVATE_KEY` in the `release` environment too. Give that GitHub App only what the manifest sync needs, on this repository alone.
- [ ] Use an app-specific password for notarizing, not the account's password. See [install](install.md#signing-setup-for-maintainers).
- [ ] Replace the certificate and that password when a maintainer leaves, or if a job that holds them ran something it shouldn't have.
