# Versioning and deprecation

LocalBase follows [Semantic Versioning](https://semver.org/). Before 1.0, a breaking change raises the minor version (0.1 to 0.2), and patch releases break nothing.

## What's stable before 1.0

| Stable | Promise |
| --- | --- |
| `/v1` HTTP API | Existing routes, fields and error codes keep working within a minor version. New optional fields can appear |
| CLI commands and flags | Existing names and `--json` shapes keep working within a minor version. New ones can appear |
| Data directory | A patch release opens data from the same minor version. A minor release may need a new data directory, and the changelog says so |

LocalBase refuses a database that an incompatible or newer version wrote, and leaves it unchanged.

## What isn't

- `/_localbase/` admin routes, `/app/` routes and page layouts.
- Log event names and the contents of diagnostics bundles.
- The built-in catalog. Models can be added or dropped.
- Runtime versions, which change independently.
- Anything marked experimental or preview, and platforms that aren't [first-class](../README.md#platforms-and-hardware).

`GET /openapi.json` on a running gateway marks which routes are stable.

## Deprecation

When something stable has to change:

1. It's marked deprecated in the changelog and docs, and in CLI output where practical.
2. It keeps working for at least one minor release.
3. It's removed in a later minor release, listed under **Removed** in the changelog.

Security fixes can skip this if keeping the old behaviour would leave people exposed. After 1.0, removals wait for a major version.

## Releases

Only the latest release gets fixes. Tags are `vX.Y.Z`. Runtime packages have their own tags, such as `whisper-v0.0.2`, and their own versions.
