// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Importing `id` as a chat model from a test's own source. */
export const planOptions = (source: string, id: string) => ({
  ...{ source: `${source}/${id}.gguf`, id, task: "chat", allowHttp: true, allowPrivate: true, confirmed: true }
})
