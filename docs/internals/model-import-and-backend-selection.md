# Model imports and backend selection

How LocalBase imports a model from outside the catalog and decides what runs it. For how to use it, see [find and install models](../user-catalog.md#import-from-a-link-or-a-file).

**The main rule:** downloading a model and being able to run it are separate outcomes. An import can finish with no backend, and the person can choose one later. LocalBase never swaps in another model or falls back to the CPU without saying so.

## Three records

| Record | What it says | Code |
| --- | --- | --- |
| **Backend definition** | The engine, the architectures, formats and tasks it supports, the platforms it runs on and how to start it | `effect/src/backends/`, built in under `effect/assets/backends/` |
| **Model** | One model with its variants. Each variant has an architecture, a format, files and the assets it needs | `effect/src/models/` |
| **Source** | Where the files come from, their revision, sizes and checksums, and which auth profile to use | `effect/src/acquire/` |

A fact about a model keeps its evidence: pinned metadata, the file itself, what the author declared, or what the runtime showed. Missing or conflicting facts stay unknown. A `.gguf` extension says nothing about the architecture inside.

## Import

1. **Resolve** the source: which files, how large and which companions they need. A Hugging Face revision becomes a commit. A custom address isn't contacted until the person confirms it.
2. **Download** to a staging area. Check the size, and the checksum if there is one.
3. **Inspect** the files' headers, within fixed limits. Code from a repository is never run.
4. **Publish** the files and record the model in the store.
5. **Rate** every registered backend and pick one.

`effect/src/library/imports.ts` runs the job, and `effect/src/library/jobs.ts` tracks it. An interrupted import resumes if the source has a checksum, an ETag or a Last-Modified date. Otherwise it starts again, because joining two versions of a file wouldn't show.

## Choosing a backend

Each backend is rated `supported`, `likely`, `unknown` or `incompatible`, with the reason. Missing metadata means unknown, not incompatible. `effect/assets/backends/routing.json` orders the plausible ones for each platform. If none is plausible, the choice stays blank.

- **Automatic** recomputes the choice for this computer.
- **Manual** keeps what the person chose, even if detection disagrees. The runtime then reports real errors, such as a missing file or an unsupported operator. A manual choice skips no integrity or memory check.
- **A backend that was removed** stays recorded as unavailable. LocalBase asks for another rather than picking one.
- **The choice belongs to the computer.** `models export` leaves it out.

A custom backend runs a command as the user, so only the CLI can register one, and it runs only for a model someone set it on. Downloading a model never installs a backend.

## Private downloads

An auth profile holds headers and the origins they may go to. Definitions, logs and errors name the profile, never its values. Headers aren't sent to another origin on a redirect unless the profile lists it. The downloader sets its own `Range` and protocol headers.

Downloads connect only to public addresses unless this computer's settings or the CLI allow private ones, and that is checked when the connection is made.
