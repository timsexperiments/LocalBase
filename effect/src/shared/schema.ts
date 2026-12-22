// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { type Schema, SchemaIssue } from "effect"

const format = SchemaIssue.makeFormatterStandardSchemaV1()

const reword = (message: string) =>
  message === "Expected no excess property" ? "unknown field" : message === "Missing key" ? "is required" : message

/** The first problem a schema found, as "field.path: what is wrong". */
export const describeSchemaError = (error: Schema.SchemaError): string => {
  const issue = format(error.issue).issues[0]
  if (issue === undefined) return error.message
  const path = (issue.path ?? []).map((p) => String(typeof p === "object" ? p.key : p)).join(".")
  return path === "" ? reword(issue.message) : `${path}: ${reword(issue.message)}`
}
