# Why a model install failed

A failed install says why. `local-base models install` prints `Reason: …` after its message, and adds `error.reason` to its JSON error. The install operation carries the same value in `operation.error.reason`.

| Reason | When | What to do |
| --- | --- | --- |
| `network` | Connection refused or cut off, a short body, HTTP 429 or 5xx | Check your connection, then retry |
| `timeout` | A deadline or client timeout, HTTP 408 or 504 | Retry |
| `disk_full` | The free-space check, or the disk filled while writing | Free up space under the data directory |
| `checksum_mismatch` | Wrong hash or size, or a `Content-Length` that disagrees with the catalog, such as an HTML page answered with 200 | Retry. If it repeats, check for a proxy or captive portal, then report it |
| `check_failed` | A model file couldn't be checked. It is kept | See [below](#a-file-that-couldnt-be-checked) |
| `gated_or_auth_required` | HTTP 401 or 403 | Accept the model's terms at its source and set a token: `HF_TOKEN`, or an auth profile for a private host |
| `not_found` | HTTP 404 or 410 | The file moved. Update your catalog, or report it for a built-in model |
| `interrupted` | Cancelled, or the gateway stopped | Install again |
| `unknown` | Anything else, including other local file errors | Check `local-base logs --level error` |

## A file that couldn't be checked

The message after `check_failed` says which of these it was. To try again, run `local-base models install <modelId>`.

- **Reading it failed:** if it happens again, check the disk.
- **Two reads gave two different checksums:** this can be a sign of faulty memory, a faulty processor or a faulty disk. Test the computer before you rely on it.
- **Another LocalBase process is using the record of checked files:** let it finish first.
- **The record can't be opened or written:** with `ENOSPC` or `EDQUOT` the disk is full, so free up space. Otherwise check that you may write to the model's folder, `models/<kind>` in the data directory. `local-base logs --level error` has the full error. If it says that the file is not a database, delete `.checksums.json.lock.db` in that folder while LocalBase is stopped.

## Stopping an install

`local-base models cancel <modelId>` stops an install the running gateway is doing. The downloaded part is kept, so installing again continues from it. An install started with `local-base models install` stops with Ctrl-C in its terminal.
