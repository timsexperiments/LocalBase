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
- [ ] Protect the `release` environment and move the signing secrets into it, as [below](#the-release-environment).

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

### The `release` environment

A repository secret can be read by any workflow on any branch that someone with write access pushes. A secret in a protected environment can only be read by a job that names the environment, from an allowed branch or tag, after a reviewer approves.

Every job that signs, notarizes or syncs a runtime manifest already names `environment: release`. If the environment doesn't exist, GitHub creates it **without protection** the first time one of them runs, and the repository secrets keep working. To protect them, in this order:

- [ ] Settings → Environments: create `release`, or open it if GitHub already made it.
- [ ] Limit deployments to the `main` branch and `v*` tags.
- [ ] Add yourself as required reviewer. Leave **Prevent self-review** off, or a sole maintainer can't approve a release.
- [ ] Add `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASS`, `APPLE_ID`, `APPLE_ID_PASSWORD` and `RELEASE_AUTOMATION_PRIVATE_KEY` to it, then **delete the repository secrets of the same names**. Until then any branch can still read them.
- [ ] Leave `APPLE_TEAM_ID` a repository secret. It isn't confidential, and the jobs that test signed runtimes read it without the environment.

### The credentials

- [ ] Give the GitHub App behind `RELEASE_AUTOMATION_PRIVATE_KEY` only what the manifest sync needs, on this repository alone.
- [ ] Use an app-specific password for notarizing, not the account's password. See [install](install.md#signing-setup-for-maintainers).
- [ ] Replace the certificate and that password when a maintainer leaves, or if a job that holds them ran something it shouldn't have.
