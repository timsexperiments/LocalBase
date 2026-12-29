// Opens a Word, Excel or PowerPoint file, which is a ZIP archive of XML parts, and holds what their
// readers share. Runs in document-office-worker.js. Nothing outside the file is ever looked for.
import { coded } from "./document-worker.js";
import { openPowerPoint } from "./office-powerpoint.js";
import { openExcel } from "./office-excel.js";
import { openWord } from "./office-word.js";
import { readXml } from "./office-xml.js";
import { openZip } from "./office-zip.js";

// What may be kept until the file is done, in bytes: shared strings, styles, the list of sheets.
const KEPT = 256 * 1024 * 1024;

// By the outermost element of a file's main part.
const kinds = {
  document: { extension: "docx", open: openWord },
  workbook: { extension: "xlsx", open: openExcel },
  presentation: { extension: "pptx", open: openPowerPoint },
};

const startsWith = (bytes, start) => start.every((byte, i) => bytes[i] === byte);

// Office's old files, and new ones with a password, are in another container. Its directory names what
// is in it, each name at the start of 128 bytes.
function inOldContainer(bytes) {
  const named = (name) => {
    const wanted = [...name].flatMap((c) => [c.charCodeAt(0), 0]);
    for (let at = 512; at + 128 <= bytes.length; at += 128) if (bytes[at] === wanted[0] && startsWith(bytes.subarray(at, at + wanted.length), wanted)) return true;
    return false;
  };
  return named("EncryptedPackage") ? "locked" : "old";
}

/**
 * Opens a file that should be of the kind `extension` names. Gives { count, names, hidden, read(n, room) }:
 * the names of its sections if they have any, the numbers of the hidden ones, and what documents.js wants
 * of a reader. room is in bytes.
 */
export async function openOffice(bytes, extension) {
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) throw coded(inOldContainer(bytes));
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) throw coded("other", "pdf");
  const zip = openZip(bytes);

  let toKeep = KEPT;
  const file = {
    has: zip.has,
    /** Counts what is about to be kept. */
    keep: (count) => {
      toKeep -= count;
      if (toKeep < 0) throw coded("swollen");
    },
    /** Reads a part. onProgress gets how much of it has been read, from 0 to 1. */
    read: (path, root, onProgress) => readXml(zip.unpack(path, onProgress), root),
    /** What a part refers to within the file: { byId, ofType(type) }, of { id, type, path }. */
    relations: async (path) => {
      const slash = path.lastIndexOf("/") + 1;
      const all = new Map();
      const list = `${path.slice(0, slash)}_rels/${path.slice(slash)}.rels`;
      if (zip.has(list)) {
        await file.read(list, {
          child: (name, attribute) => {
            if (name !== "Relationship" || /^external$/i.test(attribute("TargetMode") ?? "")) return;
            const id = attribute("Id") ?? "", target = attribute("Target") ?? "";
            const type = (attribute("Type") ?? "").split("/").at(-1);
            file.keep(2 * (id.length + target.length + type.length) + 200);
            all.set(id, { id, type, path: resolved(path.slice(0, slash), target) });
          },
        });
      }
      return { byId: (id) => all.get(id), ofType: (type) => [...all.values()].filter((r) => r.type === type) };
    },
  };

  const main = (await file.relations("")).ofType("officeDocument")[0]?.path;
  if (!main || !zip.has(main)) throw coded("damaged");
  if (main.toLowerCase().endsWith(".bin")) throw coded("odd"); // .xlsb, which isn't XML
  let root;
  const found = {};
  await file.read(main, { child: (name) => { root = name; throw found; } }).catch((e) => { if (e !== found) throw e; });
  const kind = Object.hasOwn(kinds, root) ? kinds[root] : undefined;
  if (!kind) throw coded("damaged");
  if (kind.extension !== extension) throw coded("other", kind.extension);
  return kind.open(file, main);
}

function resolved(folder, target) {
  const parts = target.startsWith("/") ? [] : folder.split("/").filter(Boolean);
  for (const part of target.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

/** Counts the bytes of a section's text before it is made, up to its room. */
export function counter(room) {
  let used = 0;
  return {
    take(text) {
      used += typeof text === "number" ? text : utf8Length(text);
      if (used > room) throw coded("tooMuchText");
    },
  };
}

export function utf8Length(text) {
  let length = text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    // Each half of a pair counts two.
    if (c > 0x7f) length += c > 0x7ff && (c < 0xd800 || c > 0xdfff) ? 2 : 1;
  }
  return length;
}

/** Text without control characters and lines' trailing spaces. */
export const clean = (text) => text.replace(/\r\n?|[\u2028\u2029\x0b]/g, "\n").replace(/[\0-\x08\x0c-\x1f\x7f]/g, "")
  // A pattern for spaces before a line's end would try a long run of them again from each.
  .split("\n").map((line) => line.trimEnd()).join("\n").trim();

/** Several lines as one. */
export const oneLine = (text) => (text.includes("\n") ? text.split("\n").map((line) => line.trim()).filter(Boolean).join(" ") : text);

/** One cell of a Markdown table. A table within it loses its own marks. */
export const cell = (text) => oneLine(clean(text)
  .replace(/^\|( --- \|)+\n/gm, "")
  .replace(/^\| (.*) \|$/gm, (_, row) => row.split(" | ").join(", ")))
  .replace(/\\?\|/g, "\\|");

/**
 * Collects the rows of a table that is read as { child }, and gives it as Markdown. A table of one column
 * is only there for its looks, so its cells come as they are.
 */
export function table(take) {
  const rows = [];
  return {
    row: () => rows.push([]),
    dropRow: () => rows.pop(),
    /** Adds a cell that is `span` columns wide. */
    cell(text, span = 1) {
      const wide = Math.min(Math.max(1, span | 0), 100);
      take(3 * wide);
      rows.at(-1)?.push(text, ...Array(wide - 1).fill(""));
    },
    text() {
      const full = rows.filter((row) => row.some((text) => text.trim()));
      const width = Math.max(0, ...full.slice(0, 1000).map((row) => row.length));
      if (width <= 1) return full.map((row) => clean(row.join(" "))).join("\n\n");
      take(full.length * 3 + width * 6);
      const line = (row) => `| ${row.map(cell).join(" | ")} |`;
      return [line([...full[0], ...Array(Math.max(0, width - full[0].length)).fill("")]), `|${" --- |".repeat(width)}`, ...full.slice(1).map(line)].join("\n");
    },
  };
}
