// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The catalog judges URLs as Go 1.26 url.Parse does, not as WHATWG URL does. Each row was produced by
 * the Go build: [url, FeedURLProblem, whatwgURL, HuggingFaceRepoOf, FeedURLForDiagnostics].
 */
import { expect, test } from "bun:test"
import { huggingFaceRepoOf, whatwgUrl } from "../../src/catalog/annotations.ts"
import { feedUrlProblem } from "../../src/catalog/feed.ts"
import { feedUrlForDiagnostics } from "../../src/catalog/scheduler.ts"

const cases: ReadonlyArray<readonly [string, string, boolean, string, string]> = [
  ["https://example.com/%zz", "is not a URL", false, "", "<invalid>"],
  ["https://ex%41mple.com/f", "is not a URL", false, "", "<invalid>"],
  ["https://example.com:99999/f", "", true, "", "https://example.com:99999/f"],
  ["http://127.1/", "must use https:// (plain http:// is allowed only for localhost)", true, "", "http://127.1/"],
  [
    "http://0x7f000001/feed.json",
    "must use https:// (plain http:// is allowed only for localhost)",
    true,
    "",
    "http://0x7f000001/feed.json"
  ],
  ["http://LOCALHOST:8080/x", "", true, "", "http://LOCALHOST:8080/x"],
  ["http://[::1]:80/", "", true, "", "http://[::1]:80/"],
  ["http://::1/", "is not a URL", false, "", "<invalid>"],
  ["https://u@h/", "must not contain credentials", true, "", "https://h/"],
  ["https://:@h/", "", true, "", "https://h/"],
  ["https://@h/", "", true, "", "https://h/"],
  ["https://%3A@h/", "must not contain credentials", true, "", "https://h/"],
  ["https://h/a b", "", true, "", "https://h/a%20b"],
  ["https://h/a%2Fb?x#y", "", true, "", "https://h/a%2Fb"],
  ["https://h", "", true, "", "https://h/"],
  ["https:h", "is not a URL", false, "", "<invalid>"],
  ["http:/h", "is not a URL", false, "", "<invalid>"],
  ["ftp://", "is not a URL", false, "", "<invalid>"],
  ["foo:bar", "must use https:// (plain http:// is allowed only for localhost)", true, "", "<invalid>"],
  ["not a url", "is not a URL", false, "", "<invalid>"],
  ["", "is not a URL", false, "", "<invalid>"],
  ["HTTPS://Huggingface.co/Org/Repo/x", "", true, "Org/Repo", "https://Huggingface.co/Org/Repo/x"],
  ["https://huggingface.co/a%20b/c", "", true, "", "https://huggingface.co/a%20b/c"],
  ["https://huggingface.co:443/o/r", "", true, "o/r", "https://huggingface.co:443/o/r"],
  ["https://h/é", "", true, "", "https://h/%C3%A9"],
  ["https://hé/x", "", true, "", "https://h%C3%A9/x"],
  ["https://h/a!b", "", true, "", "https://h/a!b"],
  ["https://[fe80::1%25en0]/x", "", true, "", "https://[fe80::1%25en0]/x"],
  ["https://h/%e9", "", true, "", "https://h/%e9"],
  ["https://h/\u0001", "is not a URL", false, "", "<invalid>"],
  ["https://h/a?b#%zz", "is not a URL", false, "", "<invalid>"],
  ["https://a b/", "is not a URL", false, "", "<invalid>"],
  ["http://a:b:80/", "is not a URL", false, "", "<invalid>"],
  ["ftp://a:b:80/", "must use https:// (plain http:// is allowed only for localhost)", true, "", "ftp://a:b:80/"],
  ["http://[127.0.0.1]/", "is not a URL", false, "", "<invalid>"],
  ["http://x[::1]/", "is not a URL", false, "", "<invalid>"],
  ["http://[zz]/", "is not a URL", false, "", "<invalid>"],
  [
    "http://[::ffff:1.2.3.4]/",
    "must use https:// (plain http:// is allowed only for localhost)",
    true,
    "",
    "http://[::ffff:1.2.3.4]/"
  ],
  ["http://[::1]", "", true, "", "http://[::1]/"],
  [
    "http://[::1%25lo0]:80/x",
    "must use https:// (plain http:// is allowed only for localhost)",
    true,
    "",
    "http://[::1%25lo0]:80/x"
  ],
  ["https://h:/x", "", true, "", "https://h:/x"],
  ["https://u:p@[::1]/", "must not contain credentials", true, "", "https://[::1]/"],
  ["//h/x", "is not a URL", false, "", "<invalid>"],
  ["///x", "is not a URL", false, "", "<invalid>"],
  ["https://h/../a/./b", "", true, "", "https://h/../a/./b"],
  ["HTTP://h/x", "must use https:// (plain http:// is allowed only for localhost)", true, "", "http://h/x"],
  ["https://h?x", "", true, "", "https://h/"],
  ["https://h#f", "", true, "", "https://h/"],
  ["https://user@huggingface.co/o/r", "must not contain credentials", true, "o/r", "https://huggingface.co/o/r"],
  ["https://huggingface.co/o%2Fr/x", "", true, "o/r", "https://huggingface.co/o%2Fr/x"],
  ["https://h/%41", "", true, "", "https://h/%41"]
]

test.each(cases)("Go url verdicts %j", (raw, problem, whatwg, repo, diagnostics) => {
  expect([feedUrlProblem(raw), whatwgUrl(raw), huggingFaceRepoOf(raw), feedUrlForDiagnostics(raw)]).toEqual([
    problem,
    whatwg,
    repo,
    diagnostics
  ])
})
