// Reads an Excel workbook: each sheet, in the workbook's order, as a Markdown table with Excel's own
// letters and row numbers, so that an answer can name a cell. Rows and columns with nothing in them are
// left out. Formulas are read as the results that were saved with them.
import { coded } from "./document-worker.js";
import { cell, clean, counter, utf8Length } from "./office.js";
import { shifted, withSymbols } from "./office-marks.js";

const COLUMNS = 16_384, ROWS = 1_048_576;

export async function openExcel(file, main) {
  const relations = await file.relations(main);
  const sheets = [];
  let from1904 = false;
  await file.read(main, {
    child(name, attribute) {
      if (name === "workbookPr") from1904 = /^(1|true)$/.test(attribute("date1904") ?? "");
      if (name !== "sheet") return;
      const label = clean(attribute("name") ?? "").replace(/\s+/g, " ").slice(0, 60);
      const id = attribute("*:id");
      if (id === "") return; // a module of macros from an old workbook, which Excel lists with the sheets
      const { path, type } = relations.byId(id) ?? {};
      file.keep(300);
      sheets.push({ name: label || `${sheets.length + 1}`, hidden: /hidden$/i.test(attribute("state") ?? ""), path, type });
    },
  });
  const part = (type) => relations.ofType(type).find(({ path }) => file.has(path))?.path;
  const formats = await readFormats(file, part("styles"));
  const strings = await readStrings(file, part("sharedStrings"));

  return {
    count: sheets.length,
    names: sheets.map(({ name }) => name),
    hidden: sheets.flatMap(({ hidden }, i) => (hidden ? [i + 1] : [])),
    async read(n, room) {
      const { path, type } = sheets[n - 1];
      if (type === "chartsheet") return { text: "", notes: ["charts"] };
      if (!path) throw coded("damaged");
      const cells = await readCells(file, path, { formats, strings, from1904, room });
      const notes = cells.unsaved ? ["unsaved"] : [];
      if (await hasCharts(file, path, cells.drawing)) notes.push("charts");
      return { text: tableOf(cells, room), partial: cells.missing, notes };
    },
  };
}

async function hasCharts(file, sheet, id) {
  const drawing = id && (await file.relations(sheet)).byId(id)?.path;
  if (!drawing) return false;
  const inside = await file.relations(drawing);
  return ["chart", "chartEx", "diagramData"].some((type) => inside.ofType(type).length);
}

const tooMuch = (row) => coded("tooMuchText", { row });

// readCells gives the cells with something in them, one after another, as { rows, columns, texts }. unsaved
// says that a formula had no result, missing that a cell's text wasn't there, and drawing where its pictures are.
async function readCells(file, path, { formats, strings, from1904, room }) {
  const rows = [], columns = [], texts = [];
  let row = 0, column = 0, unsaved = false, missing = false, drawing;
  let unplaced = false; // the row doesn't say which it is, so its first cell does
  const { take } = counter(room);
  const counted = (text) => {
    try {
      take(text);
    } catch {
      throw tooMuch(row);
    }
  };

  const one = (attribute) => {
    const [, letters, digits] = /^([A-Z]{1,3})([0-9]+)$/i.exec(attribute("r") ?? "") ?? [];
    if (digits && unplaced) row = rowNumber(digits);
    unplaced = false;
    column = letters ? columnNumber(letters) : column + 1;
    if (column > COLUMNS) throw coded("damaged");
    const type = attribute("t") ?? "n", style = attribute("s");
    let value = "", formula = null;
    // More than fits is refused, so there is no need to put more together.
    const words = { text: (more) => {
      if (value.length <= room) value += more;
    } };
    const inline = richText({ take: () => {}, most: room, add: words.text });
    return {
      child(name) {
        if (name === "v") return words;
        if (name === "is") return inline;
        if (name === "f") {
          formula = "";
          return { text: (more) => { if (formula.length < 200) formula += more.slice(0, 200); } };
        }
        return null;
      },
      end() {
        let text = value;
        if (value === "") {
          if (formula === null || type === "str") return;
          text = formula ? `=${formula} (no saved result)` : "(no saved result)";
          unsaved = true;
        } else if (type === "s") {
          text = /^\s*[0-9]+\s*$/.test(value) ? strings[Number(value)] : undefined;
          if (text === undefined) {
            text = "(missing text)";
            missing = true;
          }
        }
        else if (type === "b") text = value.trim() === "0" ? "FALSE" : "TRUE";
        else if (type === "d") text = value.trim().replace(/T00:00:00(\.0+)?Z?$/, "").replace("T", " ");
        else if (type === "n") text = shown(value, formats[style ?? 0], from1904);
        else if (type === "str" || type === "inlineStr") text = unescaped(value);
        if (!text.trim()) return;
        counted(3);
        counted(text);
        rows.push(row);
        columns.push(column);
        texts.push(text);
      },
    };
  };

  await file.read(path, {
    child(name, attribute) {
      if (name === "row") {
        row = rowNumber(attribute("r") ?? row + 1);
        unplaced = attribute("r") === undefined;
        column = 0;
        return;
      }
      if (name === "c") return one(attribute);
      if (name === "drawing") drawing = attribute("*:id");
      if (name !== "worksheet" && name !== "sheetData") return null;
    },
  });
  return { rows, columns, texts, unsaved, missing, drawing };
}

function rowNumber(said) {
  const row = Number(said);
  if (!(row >= 1 && row <= ROWS)) throw coded("damaged");
  return row;
}

// Text with formatting in it, of which only raised, lowered and symbol text count. Past `most` it is let go.
function richText({ take, most = Infinity, add }, done) {
  const marks = shifted(take, add);
  let length = 0, shift = 0, font;
  const words = { text: (more) => {
    length += more.length;
    if (length <= most + 4096) marks.put(withSymbols(more, font), shift);
  } };
  return {
    child(name, attribute) {
      if (name === "t") return words;
      if (name === "rPh") return null;
      if (name === "r") {
        shift = 0;
        font = undefined;
      } else if (name === "vertAlign") shift = { superscript: 1, subscript: -1 }[attribute("val")] ?? 0;
      else if (name === "rFont") font = attribute("val");
    },
    end() {
      marks.end();
      done?.();
    },
  };
}

// tableOf writes the cells as a table, or one by one where a table would be mostly empty.
function tableOf({ rows, columns, texts }, room) {
  if (!texts.length) return "";
  const used = [...new Set(columns)].sort((a, b) => a - b);
  const place = new Map(used.map((column, i) => [column, i]));
  const letters = used.map(columnLetters);
  let lines = 0;
  for (let i = 0; i < rows.length; i++) if (rows[i] !== rows[i - 1]) lines++;
  const asTable = lines * used.length <= 4 * texts.length + 100;

  const { take } = counter(room);
  const out = [];
  const put = (line, row) => {
    try {
      take(utf8Length(line) + 1);
    } catch {
      throw tooMuch(row);
    }
    out.push(line);
  };
  if (asTable) {
    put(`| | ${letters.join(" | ")} |`, rows[0]);
    put(`| ---${" | ---".repeat(used.length)} |`, rows[0]);
  }
  for (let i = 0; i < rows.length;) {
    const row = rows[i], filled = asTable ? Array(used.length).fill("") : [];
    for (; i < rows.length && rows[i] === row; i++) {
      if (asTable) filled[place.get(columns[i])] = cell(texts[i]);
      else filled.push(`${letters[place.get(columns[i])]}${row}: ${cell(texts[i])}`);
    }
    put(asTable ? `| ${row} | ${filled.join(" | ")} |` : filled.join("; "), row);
  }
  return out.join("\n");
}

const columnNumber = (letters) => [...letters.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
export function columnLetters(n) {
  let letters = "";
  for (; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return letters;
}

// Excel writes characters that XML can't hold as _x000D_.
const unescaped = (text) => (text.includes("_x") ? text.replace(/_x([0-9a-f]{4})_/gi, (_, code) => String.fromCharCode(parseInt(code, 16))) : text);

async function readStrings(file, path) {
  const strings = [];
  if (!path) return strings;
  await file.read(path, {
    child(name) {
      if (name === "sst") return;
      if (name !== "si") return null;
      let text = "";
      const keep = (count) => file.keep(2 * count);
      return richText({ take: keep, add: (more) => {
        keep(more.length);
        text += more;
      } }, () => {
        file.keep(40);
        strings.push(unescaped(text));
      });
    },
  });
  return strings;
}

// --- what numbers look like ------------------------------------------------------------

/** What each cell style shows of a number: undefined, "percent", { zeros } or { date, time, elapsed, digits }. */
async function readFormats(file, path) {
  const codes = new Map(), formats = [], known = new Map();
  if (!path) return formats;
  let ids = 0;
  await file.read(path, {
    child(name, attribute) {
      if (name === "styleSheet" || name === "numFmts") return;
      if (name === "numFmt") {
        const code = (attribute("formatCode") ?? "").slice(0, 1000);
        file.keep(2 * code.length + 100);
        codes.set(attribute("numFmtId"), code);
        return;
      }
      if (name !== "cellXfs") return null;
      return {
        child: (name, attribute) => {
          if (name !== "xf") return null;
          file.keep(16);
          const id = attribute("numFmtId") ?? "0";
          if (!known.has(id)) {
            if (++ids > 100_000) throw coded("swollen");
            known.set(id, codes.has(id) ? formatOf(codes.get(id)) : builtIn(Number(id)));
          }
          formats.push(known.get(id));
          return null;
        },
      };
    },
  });
  return formats;
}

const DATE = { date: true }, TIME = { time: true }, BOTH = { date: true, time: true }, TENTHS = { time: true, digits: 1 };
function builtIn(id) {
  if (id === 9 || id === 10) return "percent";
  if (id === 22) return BOTH;
  if ((id >= 14 && id <= 17) || (id >= 27 && id <= 31) || id === 36 || (id >= 50 && id <= 58)) return DATE; // 27 on are East Asian
  if ((id >= 18 && id <= 21) || (id >= 32 && id <= 35) || id === 45) return TIME;
  if (id === 47) return TENTHS;
  if (id === 46) return { time: true, elapsed: true };
}

export function formatOf(code) {
  // Only the first part counts, for numbers above zero, without its literal text, colors and conditions.
  const [first] = code.replace(/\\.|"[^"]*"?|[_*]./g, "").split(";");
  const elapsed = /\[(h+|m+|s+)\]/i.test(first);
  const bare = first.replace(/\[[^[\]]*\]/g, "").replace(/general/i, "");
  const time = elapsed || /[hs]/i.test(bare);
  const date = !elapsed && (/[yd]/i.test(bare) || (!time && /m/i.test(bare)));
  if (date || time) return { date, time, elapsed, digits: Math.min(3, /s\]?\.(0+)/i.exec(first)?.[1].length ?? 0) };
  if (bare.includes("%")) return "percent";
  if (/^\s*0{2,30}\s*$/.test(bare)) return { zeros: bare.trim().length }; // 01234, as postal codes are kept
}

export function shown(value, format, from1904) {
  const number = Number(value);
  if (!Number.isFinite(number) || value.trim() === "") return value;
  if (format === "percent") return `${precise(number * 100)}%`;
  if (format?.zeros) return Number.isInteger(number) && Math.abs(number) < 1e15 ? `${number < 0 ? "-" : ""}${`${Math.abs(number)}`.padStart(format.zeros, "0")}` : precise(number);
  if (format) return dateOf(number, format, from1904) ?? precise(number);
  return precise(number);
}

// Excel shows 15 digits, and saves up to 17: 0.1 + 0.2 is saved as 0.30000000000000004.
const precise = (number) => String(Number(number.toPrecision(15)));

const two = (n) => String(n).padStart(2, "0");
// digits is how many the format shows of a second's fraction.
function dateOf(number, { date, time, elapsed, digits = 0 }, from1904) {
  const second = 10 ** digits;
  const clockOf = (total, short) => {
    const seconds = Math.floor(total / second), rest = seconds % 60;
    const tail = short && !rest && !digits ? "" : `:${two(rest)}${digits ? `.${String(total % second).padStart(digits, "0")}` : ""}`;
    return [Math.floor(seconds / 3600), `${two(Math.floor(seconds / 60) % 60)}${tail}`];
  };
  if (elapsed) return `${number < 0 ? "-" : ""}${clockOf(Math.round(Math.abs(number) * 86_400 * second)).join(":")}`;
  let left = Math.round(number * 86_400 * second);
  let day = Math.floor(left / (86_400 * second));
  if (day < 0 || day > 2_958_465) return;
  left -= day * 86_400 * second;
  const [hours, rest] = clockOf(left, true);
  const clock = `${two(hours)}:${rest}`;
  if (!date || (day === 0 && !from1904)) return time || left ? clock : undefined;
  let written;
  if (from1904) written = new Date(Date.UTC(1904, 0, 1 + day));
  else if (day === 60) written = "1900-02-29"; // a day that never was, which Excel has
  else written = new Date(Date.UTC(1899, 11, (day > 60 ? 30 : 31) + day));
  if (typeof written !== "string") written = written.toISOString().slice(0, 10);
  return time ? `${written} ${clock}` : written;
}
