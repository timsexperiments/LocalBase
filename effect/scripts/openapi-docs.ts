// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Writes docs/api-reference.md from assets/openapi.json. The same document always gives the same page.
 *
 *   bun effect/scripts/openapi-docs.ts          # write the page
 *   bun effect/scripts/openapi-docs.ts --check  # exit 1 if it is out of date
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { isObject } from "../src/shared/guards.ts"
import { publish, REPO } from "./generated.ts"

const DOCUMENT = "effect/assets/openapi.json"
const PAGE = "docs/api-reference.md"
const SCRIPT = "effect/scripts/openapi-docs.ts"
const METHODS = ["get", "head", "post", "put", "patch", "delete"]

type Json = { readonly [key: string]: unknown }

const object = (v: unknown): Json => (isObject(v) ? v : {})
const list = (v: unknown): ReadonlyArray<unknown> => (Array.isArray(v) ? v : [])
const text = (o: Json, key: string): string => (typeof o[key] === "string" ? o[key] : "")
const keys = (o: Json): Array<string> => Object.keys(o).sort()
const code = (v: unknown): string => `\`${String(v)}\``
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** Text that is safe in a table cell or a list item. */
const oneLine = (s: string): string => s.split(/\s+/).join(" ").trim().replaceAll("|", "\\|")

const table = (columns: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>): string =>
  [columns, ...rows]
    .map((row) => `| ${row.join(" | ")} |`)
    .toSpliced(1, 0, `|${"---|".repeat(columns.length)}`)
    .join("\n")

const typeOf = (schema: Json): string => {
  const ref = text(schema, "$ref")
  if (ref !== "") return ref.slice(ref.lastIndexOf("/") + 1)
  if ("const" in schema) return code(schema["const"])
  if (Array.isArray(schema["enum"])) return schema["enum"].map(code).join(", ")
  const variants = schema["oneOf"] ?? schema["anyOf"]
  if (Array.isArray(variants)) return variants.map((v) => typeOf(object(v))).join(" or ")
  const names = [schema["type"] ?? []].flat().map(String)
  const items = schema["items"]
  if (names[0] === "array" && isObject(items)) names[0] = `list of ${typeOf(items)}`
  return names.join(" or ") || "any"
}

/** The const field that tells one variant of a request from another. */
const discriminator = (variant: Json): { readonly field: string; readonly label: string } | undefined => {
  const properties = object(variant["properties"])
  const field = keys(properties).find((key) => "const" in object(properties[key]))
  return field === undefined
    ? undefined
    : { field, label: code(`${field}: ${String(object(properties[field])["const"])}`) }
}

const permission = (operation: Json): string => {
  const needed = text(operation, "x-localbase-permission")
  if (needed === "") return ""
  const codes = (key: string) => [operation[key] ?? []].flat().map(code)
  const either = [code(needed), ...codes("x-localbase-or-permission")].join(" or ")
  return `**Needs:** ${[either, ...codes("x-localbase-also-requires")].join(", and also ")}.`
}

/** The page for one OpenAPI document. */
export const renderReference = (source: string): string => {
  const root = object(JSON.parse(source))

  const resolve = (value: unknown): Json => {
    let at = object(value)
    for (let ref = text(at, "$ref"); ref !== ""; ref = text(at, "$ref")) {
      at = object(
        ref
          .replace("#/", "")
          .split("/")
          .reduce<unknown>((o, part) => object(o)[part], root)
      )
    }
    return at
  }

  const fields = (schema: Json): string => {
    const properties = object(schema["properties"])
    const required = list(schema["required"])
    const rows = keys(properties).map((name) => {
      const property = object(properties[name])
      const about = text(property, "description") || text(resolve(property), "description")
      return [code(name), oneLine(typeOf(property)), required.includes(name) ? "yes" : "", oneLine(about)]
    })
    return rows.length === 0 ? "" : table(["Field", "Type", "Required", "About"], rows)
  }

  const parameters = (path: Json, operation: Json): string => {
    const declared = [...list(path["parameters"]), ...list(operation["parameters"])].map(resolve)
    const place = (p: Json) => `${text(p, "in")} ${text(p, "name")}`
    const rows = [...new Map(declared.map((p) => [place(p), p]))]
      .sort(([a], [b]) => byText(a, b))
      .map(([, p]) => [
        code(text(p, "name")),
        text(p, "in"),
        oneLine(typeOf(object(p["schema"]))),
        p["required"] === true ? "yes" : "",
        oneLine(text(p, "description"))
      ])
    return rows.length === 0 ? "" : `**Parameters:**\n\n${table(["Name", "In", "Type", "Required", "About"], rows)}`
  }

  const variant = (value: unknown): string => {
    const schema = resolve(value)
    const kind = discriminator(schema)
    const required = list(schema["required"])
    const others = keys(object(schema["properties"]))
      .filter((name) => name !== kind?.field)
      .map((name) => code(name) + (required.includes(name) ? " (required)" : ""))
    return `- ${kind?.label ?? "One of"}${others.length === 0 ? "" : `: ${others.join(", ")}`}`
  }

  const requests = (operation: Json): Array<string> => {
    const body = resolve(operation["requestBody"])
    const content = object(body["content"])
    const about = oneLine(text(body, "description"))
    return keys(content).flatMap((media) => {
      const schema = resolve(object(content[media])["schema"])
      const variants = schema["oneOf"]
      return [
        `**Request:** ${code(media)}.${about === "" ? "" : ` ${about}`}`,
        Array.isArray(variants) ? variants.map(variant).join("\n") : fields(schema)
      ]
    })
  }

  const responses = (operation: Json): string => {
    const declared = object(operation["responses"])
    const lines = keys(declared).map((status) => {
      const about = oneLine(text(resolve(declared[status]), "description"))
      return `- ${code(status)}${about === "" ? "" : `: ${about}`}`
    })
    return lines.length === 0 ? "" : `**Responses:**\n\n${lines.join("\n")}`
  }

  const paths = object(root["paths"])
  const operations = keys(paths).flatMap((path) => {
    const item = object(paths[path])
    return METHODS.filter((method) => isObject(item[method])).map((method) => {
      const operation = object(item[method])
      const summary = oneLine(text(operation, "summary"))
      return {
        tag: String(list(operation["tags"])[0] ?? "Other"),
        blocks: [
          `### ${code(`${method.toUpperCase()} ${path}`)}`,
          summary === "" ? "" : `${summary}.`,
          text(operation, "description").trim(),
          permission(operation),
          parameters(item, operation),
          ...requests(operation),
          responses(operation)
        ]
      }
    })
  })

  const tags = list(root["tags"]).map(object)
  const about = new Map(tags.map((tag) => [text(tag, "name"), oneLine(text(tag, "description"))]))
  const sections = [...new Set([...about.keys(), ...operations.map((o) => o.tag).sort()])].flatMap((tag) => {
    const inTag = operations.filter((o) => o.tag === tag)
    return inTag.length === 0 ? [] : [`## ${tag}`, about.get(tag) ?? "", ...inTag.flatMap((o) => o.blocks)]
  })

  const errorCode = object(object(object(root["components"])["schemas"])["ErrorCode"])
  const codes = list(errorCode["enum"]).map(String).sort()

  return (
    [
      "# API reference",
      `<!-- Generated from ${DOCUMENT}. Do not edit this page: change the document, then run \`bun ${SCRIPT}\`. -->`,
      text(object(root["info"]), "description").trim(),
      "A running gateway serves this API's description at `GET /openapi.json`, and this page is generated from it.",
      "For how to use it, see the [API overview](api.md).",
      ...sections,
      ...(codes.length === 0
        ? []
        : ["## Error codes", oneLine(text(errorCode, "description")), codes.map((c) => `- ${code(c)}`).join("\n")])
    ]
      .filter((block) => block !== "")
      .join("\n\n") + "\n"
  )
}

if (import.meta.main) publish(SCRIPT, { [PAGE]: renderReference(readFileSync(join(REPO, DOCUMENT), "utf8")) })
