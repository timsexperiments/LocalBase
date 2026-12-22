// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * How a feed's address is read. Each row: the address, its problem, whether it is a URL at all, the
 * Hugging Face repository it names, and how diagnostics show it.
 */
import { expect, test } from "bun:test"
import { feedUrlProblem, huggingFaceRepoOf, whatwgUrl } from "../../src/catalog/annotations.ts"
import { feedUrlForDiagnostics } from "../../src/catalog/scheduler.ts"

const NOT_A_URL = ["is not a URL", false, "", "<invalid>"] as const
const PLAIN = "must use https:// (plain http:// is allowed only for localhost)"
const CREDENTIALS = "must not contain credentials"

test.each<readonly [string, string, boolean, string, string]>([
  ...[
    ...["", "not a url", "//h/x", "https:h", "http:/h", "ftp://", "https://h/\u0001", "https://a b/"],
    ...["https://example.com/%zz", "https://ex%41mple.com/f", "https://h/a?b#%zz"],
    ...["http://::1/", "http://a:b:80/", "http://[127.0.0.1]/", "http://x[::1]/", "http://[zz]/"]
  ].map((address) => [address, ...NOT_A_URL] as const),
  ["foo:bar", PLAIN, true, "", "<invalid>"],
  ["ftp://a:b:80/", PLAIN, true, "", "ftp://a:b:80/"],
  ["HTTP://h/x", PLAIN, true, "", "http://h/x"],
  ["http://127.1/", PLAIN, true, "", "http://127.1/"],
  ["http://0x7f000001/f", PLAIN, true, "", "http://0x7f000001/f"],
  ["http://[::ffff:1.2.3.4]/", PLAIN, true, "", "http://[::ffff:1.2.3.4]/"],
  ["http://[::1%25lo0]:80/x", PLAIN, true, "", "http://[::1%25lo0]:80/x"],
  ["http://LOCALHOST:8080/x", "", true, "", "http://LOCALHOST:8080/x"],
  ["http://[::1]", "", true, "", "http://[::1]/"],
  ["https://u@h/", CREDENTIALS, true, "", "https://h/"],
  ["https://%3A@h/", CREDENTIALS, true, "", "https://h/"],
  ["https://u:p@[::1]/", CREDENTIALS, true, "", "https://[::1]/"],
  ["https://user@huggingface.co/o/r", CREDENTIALS, true, "o/r", "https://huggingface.co/o/r"],
  ["https://:@h/", "", true, "", "https://h/"],
  ["https://h", "", true, "", "https://h/"],
  ["https://h:/x", "", true, "", "https://h:/x"],
  ["https://h/a%2Fb?token=x#y", "", true, "", "https://h/a%2Fb"],
  ["https://h/a b", "", true, "", "https://h/a%20b"],
  ["https://hé/é", "", true, "", "https://h%C3%A9/%C3%A9"],
  ["https://h/../a/./b", "", true, "", "https://h/../a/./b"],
  ["https://[fe80::1%25en0]/x", "", true, "", "https://[fe80::1%25en0]/x"],
  ["HTTPS://Huggingface.co/Org/Repo/tree/main", "", true, "Org/Repo", "https://Huggingface.co/Org/Repo/tree/main"],
  ["https://huggingface.co:443/o/r", "", true, "o/r", "https://huggingface.co:443/o/r"],
  ["https://huggingface.co/o%2Fr/x", "", true, "o/r", "https://huggingface.co/o%2Fr/x"],
  ["https://huggingface.co/a%20b/c", "", true, "", "https://huggingface.co/a%20b/c"],
  ["https://huggingface.co/org", "", true, "", "https://huggingface.co/org"],
  ["https://github.com/o/r", "", true, "", "https://github.com/o/r"]
])("the address %j", (address, problem, isUrl, repo, shown) => {
  const read = [feedUrlProblem(address), whatwgUrl(address), huggingFaceRepoOf(address), feedUrlForDiagnostics(address)]
  expect(read).toEqual([problem, isUrl, repo, shown])
})
