// Reads a Word document, as it looks with all its tracked changes accepted. Headings, lists, tables and
// footnotes become Markdown. Text boxes come after the paragraph they are fixed to, and headers, footers
// and comments after the document. Hidden text is left out, as Word doesn't show it either.
import { coded } from "./document-worker.js";
import { clean, counter, table } from "./office.js";

const on = (attribute) => !/^(0|false|off|none)$/.test(attribute("*:val") ?? "1");

/** A Word document is one section: where its pages break is known only to Word. */
export async function openWord(file, main) {
  const relations = await file.relations(main);
  const part = (type) => relations.ofType(type).find(({ path }) => file.has(path))?.path;
  const styles = await readStyles(file, part("styles"));
  const lists = await readNumbering(file, part("numbering"));

  return {
    count: 1,
    async read(_, room) {
      const { take } = counter(room);
      const found = { notes: new Set(), partial: false };
      const references = { footnote: new Map(), endnote: new Map(), comment: new Map() };
      const headers = new Set();
      const options = { take, found, references, headers, styles, lists: lists.counters() };
      let share = 0;
      try {
        const body = blocks(options);
        await file.read(main, { child: (name) => (name === "body" ? body.handler : undefined) }, (at) => (share = at));
        share = 1;
        const texts = [body.text()];

        for (const [kind, type, title] of [["footnote", "footnotes", ""], ["endnote", "endnotes", ""], ["comment", "comments", "Comments:"]]) {
          const path = part(type), wanted = references[kind];
          if (!wanted.size || !path) continue;
          const notes = new Map();
          await file.read(path, {
            child: (name, attribute) => {
              if (name !== kind) return;
              const id = attribute("*:id");
              if (!wanted.has(id) || notes.has(id)) return null;
              const author = kind === "comment" ? attribute("*:author") ?? "" : "";
              take(author);
              const note = blocks({ ...options, references: undefined });
              return { ...note.handler, end: () => notes.set(id, `${author && `${author}: `}${note.text()}`) };
            },
          });
          const lines = [...wanted].filter(([id]) => notes.get(id)?.trim()).map(([id, mark]) => `${mark}${kind === "comment" ? "" : ":"} ${notes.get(id)}`);
          if (lines.length) texts.push([title, ...lines].filter(Boolean).join("\n\n"));
        }

        const edges = new Set();
        for (const id of headers) {
          const path = relations.byId(id)?.path;
          if (!path || !file.has(path)) continue;
          const edge = blocks({ ...options, references: undefined });
          await file.read(path, { child: (name) => (name === "hdr" || name === "ftr" ? edge.handler : undefined) });
          if (/[^\s\d]/.test(edge.text())) edges.add(edge.text()); // not just the page's number
        }
        if (edges.size) texts.push(["Headers and footers:", ...edges].join("\n\n"));
        return { text: clean(texts.filter(Boolean).join("\n\n")), partial: found.partial, notes: [...found.notes] };
      } catch (e) {
        if (e?.code === "tooMuchText") e.detail = { share };
        throw e;
      }
    },
  };
}

// blocks reads paragraphs and tables. handler is for what holds them, and text gives them together.
function blocks(options) {
  const done = [];
  let joined = null; // a paragraph whose end was deleted goes on in the next one
  const add = (text, list = false) => {
    if (!text.trim()) return;
    options.take(2);
    done.push({ text, list });
  };
  const settle = () => {
    if (joined) for (const text of [joined.text, ...joined.boxes]) add(text);
    joined = null;
  };
  const handler = {
    child(name, attribute) {
      switch (name) {
        case "p": {
          const before = joined;
          joined = null;
          return paragraph(options, before, {
            goOn: (state) => (joined = state),
            finish: ({ text, list, boxes }) => {
              add(text, list);
              for (const box of boxes) add(box);
            },
          });
        }
        case "tbl":
          settle();
          return wordTable(options, add);
        case "sectPr": return edges(options);
        case "altChunk": case "subDoc":
          options.found.partial = true; // another document inside this one
          return null;
        case "del": case "moveFrom": return null;
      }
    },
  };
  return {
    handler,
    text: () => {
      settle();
      return done.map(({ text, list }, i) => `${i ? (list && done[i - 1].list ? "\n" : "\n\n") : ""}${text}`).join("");
    },
  };
}

const edges = ({ headers }) => ({
  child: (name, attribute) => {
    if ((name === "headerReference" || name === "footerReference") && headers.size < 1000) headers.add(attribute("*:id"));
  },
});

function paragraph(options, before, { goOn, finish }) {
  const { take, found, references, styles, lists } = options;
  const state = before ?? { text: "", boxes: [], style: undefined, list: {}, level: undefined };
  let removed = false; // the paragraph's end was deleted
  const fields = []; // open fields, true while in one's code, which isn't text
  const put = (text) => {
    if (fields.includes(true)) return;
    take(text);
    state.text += text;
  };

  const properties = {
    child(name, attribute) {
      switch (name) {
        case "pStyle": state.style ??= attribute("*:val"); return;
        case "outlineLvl": state.level ??= Number(attribute("*:val")); return;
        case "ilvl": state.list.level ??= Number(attribute("*:val")); return;
        case "numId": state.list.id ??= attribute("*:val"); return;
        case "del": case "moveFrom": removed = true; return;
        case "sectPr": return edges(options);
        case "pPrChange": return null; // as it was before a change
      }
    },
  };

  const refer = (kind, attribute, mark) => {
    const wanted = references?.[kind], id = attribute("*:id");
    if (!wanted || id === undefined || fields.includes(true)) return;
    if (!wanted.has(id)) wanted.set(id, mark(wanted.size + 1));
    put(kind === "comment" ? ` ${wanted.get(id)}` : wanted.get(id));
  };

  // A run's text is put when it ends, because its properties may hide it.
  const run = () => {
    let text = "", hidden = false;
    const flush = () => {
      if (!hidden) put(text);
      text = "";
    };
    const words = { text: (more) => {
      text += more;
      if (text.length > 4096) flush();
    } };
    const inside = {
      end: flush,
      child(name, attribute) {
        switch (name) {
          case "rPr": return { child: (name, attribute) => {
            if (name === "vanish") hidden = on(attribute);
            else if (name === "rPrChange") return null;
          } };
          case "t": return words;
          case "tab": case "ptab": text += "\t"; return null;
          case "br": case "cr": text += "\n"; return null;
          case "noBreakHyphen": text += "-"; return null;
          case "sym": text += symbol(attribute); return null;
          case "fldChar": {
            flush();
            const type = attribute("*:fldCharType");
            if (type === "begin") {
              if (fields.length > 200) throw coded("odd");
              fields.push(true);
            } else if (type === "separate" && fields.length) fields[fields.length - 1] = false;
            else if (type === "end") fields.pop();
            return;
          }
          case "footnoteReference": flush(); refer("footnote", attribute, (n) => `[^${n}]`); return null;
          case "endnoteReference": flush(); refer("endnote", attribute, (n) => `[^e${n}]`); return null;
          case "commentReference": flush(); refer("comment", attribute, (n) => `[comment ${n}]`); return null;
          case "delText": case "instrText": case "delInstrText": case "rt": return null;
          case "graphicData":
            if (/\/(chart|chartex|diagram)$/i.test(attribute("uri") ?? "")) found.notes.add("charts");
            return;
          case "txbxContent": {
            const box = blocks(options);
            return { ...box.handler, end: () => state.boxes.push(box.text()) };
          }
          case "ruby":
            flush();
            return { child: (name) => (name === "rt" || name === "rubyPr" ? null : name === "r" ? run() : undefined) };
        }
      },
    };
    return inside;
  };

  return {
    child(name) {
      switch (name) {
        case "pPr": return properties;
        case "r": return run();
        case "del": case "moveFrom": case "sdtPr": return null;
      }
    },
    end() {
      if (removed) return goOn(state);
      const style = styles.get(state.style);
      const text = clean(state.text);
      const level = state.level ?? style?.level;
      const id = state.list.id ?? style?.list?.id;
      const marked = text ? lists.next(id, state.list.level ?? style?.list?.level ?? 0) : null;
      const heading = level >= 0 && level < 9;
      const indent = "  ".repeat(marked?.level ?? 0);
      take((heading ? level + 2 : 0) + (marked ? marked.mark.length + (indent.length + 2) * text.split("\n").length : 0));
      let line = text;
      if (heading) line = `${"#".repeat(Math.min(6, level + 1))} ${marked && marked.mark !== "-" ? `${marked.mark} ` : ""}${text.replace(/\s*\n\s*/g, " ")}`;
      else if (marked) line = `${indent}${marked.mark} ${text.replace(/\n/g, `\n${indent}  `)}`;
      finish({ text: text ? line : "", list: !!marked && !heading, boxes: state.boxes });
    },
  };
}

// Word's ticked and empty boxes are often in a font of pictures.
const SYMBOLS = { fe: "☒", fd: "☒", 52: "☑", a8: "☐", "6f": "☐", fc: "✓", fb: "✗", e0: "→" };
const symbol = (attribute) => {
  const code = parseInt(attribute("*:char") ?? "", 16);
  if (/^wingdings$/i.test(attribute("*:font") ?? "")) return SYMBOLS[(code & 0xff).toString(16)] ?? "";
  // Other fonts keep theirs where no characters are.
  return code >= 32 && (code < 0xd800 || (code > 0xf8ff && code < 0xfffe)) ? String.fromCharCode(code) : "";
};

function wordTable(options, add) {
  const rows = table(options.take);
  return {
    child(name) {
      if (name === "tblPr" || name === "tblGrid") return null;
      if (name === "del" || name === "moveFrom") return null;
      if (name !== "tr") return;
      rows.row();
      let deleted = false;
      return {
        child(name) {
          if (name === "trPr") return { child: (name) => { if (name === "del") deleted = true; } };
          if (name !== "tc") return;
          let span = 1, gone = false;
          const inside = blocks(options);
          return {
            child(name, attribute) {
              if (name === "tcPr") return { child: (name, attribute) => {
                if (name === "gridSpan") span = Number(attribute("*:val"));
                else if (name === "vMerge") gone = attribute("*:val") !== "restart";
                else if (name === "cellDel") gone = true;
                else if (name === "tcPrChange") return null;
              } };
              return inside.handler.child(name, attribute);
            },
            end: () => rows.cell(gone ? "" : inside.text(), span),
          };
        },
        end: () => { if (deleted) rows.dropRow(); },
      };
    },
    end: () => add(rows.text()),
  };
}

// readStyles gives each paragraph style's heading level and list, its own or that of the style it is based on.
async function readStyles(file, path) {
  const styles = new Map();
  if (path) {
    await file.read(path, {
      child(name, attribute) {
        if (name === "docDefaults" || name === "latentStyles") return null;
        if (name !== "style") return;
        const id = attribute("*:styleId") ?? "";
        const style = {};
        file.keep(2 * id.length + 200);
        styles.set(id, style);
        return {
          child(name, attribute) {
            const value = attribute("*:val");
            switch (name) {
              case "name": {
                const [, n] = /^heading ([1-9])$/i.exec(value ?? "") ?? [];
                if (n) style.level = n - 1;
                else if (/^title$/i.test(value ?? "")) style.level = 0;
                return;
              }
              case "basedOn": style.base = value; file.keep(2 * (value?.length ?? 0)); return;
              case "outlineLvl": style.level ??= Number(value); return;
              case "ilvl": (style.list ??= {}).level = Number(value); return;
              case "numId": (style.list ??= {}).id = value; return;
              case "rPr": case "tblStylePr": case "pPrChange": return null;
            }
          },
        };
      },
    });
  }
  const chain = (id, key) => {
    for (let depth = 0, style = styles.get(id); style && depth < 20; depth++, style = styles.get(style.base)) if (style[key] !== undefined) return style[key];
  };
  return { get: (id) => (id === undefined ? undefined : { level: chain(id, "level"), list: chain(id, "list") }) };
}

// readNumbering reads what the lists look like. counters gives a new count of all of them.
async function readNumbering(file, path) {
  const shapes = new Map(), lists = new Map(), linked = new Map();
  const levelsInto = (levels, { child } = {}) => ({
    child(name, attribute) {
      if (name !== "lvl") return child?.(name, attribute);
      const level = { start: 1, format: "decimal", text: "" };
      file.keep(200);
      levels.set(Number(attribute("*:ilvl")), level);
      return {
        child(name, attribute) {
          const value = attribute("*:val") ?? "";
          if (name === "start") level.start = Number(value) || 0;
          else if (name === "numFmt") level.format = value;
          else if (name === "lvlText") level.text = value.slice(0, 40);
          else return null;
        },
      };
    },
  });
  if (path) {
    await file.read(path, {
      child(name, attribute) {
        if (name === "abstractNum") {
          const shape = { levels: new Map() };
          file.keep(200);
          shapes.set(attribute("*:abstractNumId"), shape);
          return levelsInto(shape.levels, {
            child: (name, attribute) => {
              if (name === "styleLink") linked.set(attribute("*:val"), shape);
              else if (name === "numStyleLink") shape.link = attribute("*:val");
            },
          });
        }
        if (name === "num") {
          const list = { levels: new Map(), starts: new Map() };
          file.keep(200);
          lists.set(attribute("*:numId"), list);
          return {
            child(name, attribute) {
              if (name === "abstractNumId") list.shape = attribute("*:val");
              if (name !== "lvlOverride") return;
              const n = Number(attribute("*:ilvl"));
              return levelsInto(list.levels, {
                child: (name, attribute) => { if (name === "startOverride" && n >= 0 && n < 9) list.starts.set(n, Number(attribute("*:val")) || 0); },
              });
            },
          };
        }
      },
    });
  }
  return {
    counters() {
      const counts = new Map(); // lists of one shape count on together, until one says where it starts
      const begun = new Set();
      return {
        /** The mark of a list's next item, or null when it isn't in one. */
        next(id, level) {
          const list = lists.get(id);
          if (!list || !(level >= 0 && level < 9)) return null;
          let shape = shapes.get(list.shape);
          if (shape?.link) shape = linked.get(shape.link) ?? shape;
          const at = (n) => list.levels.get(n) ?? shape?.levels.get(n);
          let count = counts.get(shape);
          if (!count) counts.set(shape, (count = []));
          if (!begun.has(id)) {
            begun.add(id);
            count.length = Math.min(count.length, ...list.starts.keys());
          }
          const start = (n) => list.starts.get(n) ?? at(n)?.start ?? 1;
          for (let n = 0; n < level; n++) count[n] ??= start(n);
          count[level] = count[level] === undefined ? start(level) : count[level] + 1;
          count.length = level + 1;
          const { format = "bullet", text = "" } = at(level) ?? {};
          if (format === "bullet") return { mark: "-", level };
          const mark = clean(text.replace(/%([1-9])/g, (_, n) => numeral(count[n - 1] ?? 1, at(n - 1)?.format)));
          return mark && format !== "none" ? { mark, level } : null;
        },
      };
    },
  };
}

const ROMAN = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
export function numeral(n, format) {
  if (n > 0 && n < 4000) {
    if (format === "decimalZero") return String(n).padStart(2, "0");
    if (/Letter$/.test(format)) {
      const letters = String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.ceil(n / 26)); // a … z, aa, bb …
      return format === "upperLetter" ? letters.toUpperCase() : letters;
    }
    if (/Roman$/.test(format)) {
      let left = n, roman = "";
      for (const [value, letters] of ROMAN) for (; left >= value; left -= value) roman += letters;
      return format === "upperRoman" ? roman.toUpperCase() : roman;
    }
  }
  return String(n);
}
