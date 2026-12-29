// Reads a Word document, as it looks with all its tracked changes accepted. Headings, lists, tables and
// footnotes become Markdown. Text boxes come after the paragraph they are fixed to, and headers, footers
// and comments after the document. Hidden text is left out, as Word doesn't show it either.
import { coded } from "./document-worker.js";
import { clean, counter, oneLine, table } from "./office.js";
import { equation, LEFT_OUT, shifted, symbol, withSymbols } from "./office-marks.js";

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
        const body = story(options);
        await file.read(main, { child: (name) => (name === "body" ? body.handler : undefined) }, (at) => (share = at));
        share = 1;
        const texts = [body.text()];

        for (const [kind, type, title] of [["footnote", "footnotes", ""], ["endnote", "endnotes", ""], ["comment", "comments", "Comments:\n"]]) {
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
              const note = story({ ...options, references: undefined });
              return { ...note.handler, end: () => notes.set(id, `${author && `${author}: `}${note.text()}`) };
            },
          });
          const lines = [...wanted].filter(([id]) => notes.get(id)?.trim()).map(([id, mark]) => `${mark}${kind === "comment" ? "" : ":"} ${notes.get(id)}`);
          if (lines.length) texts.push(`${title}${lines.join("\n\n")}`);
        }

        const edges = new Set();
        for (const id of headers) {
          const path = relations.byId(id)?.path;
          if (!path || !file.has(path)) continue;
          const edge = story({ ...options, references: undefined, repeated: true, lists: lists.counters() });
          await file.read(path, { child: (name) => (name === "hdr" || name === "ftr" ? edge.handler : undefined) });
          const text = edge.text();
          if (!ONLY_PAGE.test(text)) edges.add(text);
        }
        if (edges.size) texts.push(`Headers and footers:\n${[...edges].join("\n\n")}`);
        return { text: clean(texts.filter(Boolean).join("\n\n")), partial: found.partial, notes: [...found.notes] };
      } catch (e) {
        if (e?.code === "tooMuchText") e.detail = { share };
        throw e;
      }
    },
  };
}

// story reads the document itself or something apart from it, such as a note. A field can go on over many
// paragraphs of one, but not into another.
function story(options) {
  const fields = [];
  const { handler, text } = blocks({ ...options, fields });
  return { handler, text: () => {
    // A field that never ended may have taken text with it.
    if (fields.some(({ inCode, dropped }) => inCode && dropped)) options.found.partial = true;
    return text();
  } };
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
        case "oMathParaPr": return null;
        case "oMath":
          settle();
          return equation(options.take, (made) => {
            if (made === null) {
              options.found.notes.add("equations");
              options.take(LEFT_OUT);
            }
            add(made ?? LEFT_OUT);
          });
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
  const { take, found, references, styles, lists, fields, repeated } = options;
  const state = before ?? { text: "", boxes: [], style: undefined, list: {}, level: undefined };
  let removed = false; // the paragraph's end was deleted
  let hidden = false; // its end, and so its number if it has nothing else
  let ends = false; // it ends a section
  const marks = shifted(take, (more) => (state.text += more), state.text);
  // Within a field's code there is no text. fields has those that are open.
  const outside = () => {
    const field = fields.find(({ inCode }) => inCode);
    if (field) field.dropped = true;
    return !field;
  };
  const put = (text, shift) => {
    if (!text || !outside()) return;
    for (const field of fields) field.said = true;
    take(text);
    marks.put(text, shift);
  };
  const putEquation = (made) => {
    if (made === "" || !outside()) return;
    for (const field of fields) field.said = true;
    if (made === null) {
      found.notes.add("equations");
      take(LEFT_OUT);
    }
    marks.putApart(made ?? LEFT_OUT);
  };
  // What stands for a field that has no result of its own.
  const putInstead = ({ code, instead }) => {
    if (instead) return put(instead);
    if (/^\s*EQ\s/i.test(code)) return putEquation(null);
    const [, number, font] = /^\s*SYMBOL\s+(0x[0-9a-f]+|[0-9]+)(?:[^"]*?\\f\s*"([^"]*)")?/i.exec(code) ?? [];
    if (number) put(symbol(Number(number), font));
  };
  // The number of a page, which a header has on every page.
  const putPage = () => {
    if (outside()) marks.put(PAGE);
  };
  const isPage = (code) => repeated && /^\s*(PAGE|NUMPAGES|SECTIONPAGES)\b/i.test(code);

  const properties = {
    child(name, attribute) {
      switch (name) {
        case "pStyle": state.style ??= attribute("*:val"); return;
        case "outlineLvl": state.level ??= Number(attribute("*:val")); return;
        case "ilvl": state.list.level ??= Number(attribute("*:val")); return;
        case "numId": state.list.id ??= attribute("*:val"); return;
        case "del": case "moveFrom": removed = true; return;
        case "vanish": hidden = on(attribute); return;
        case "sectPr": ends = true; return edges(options);
        case "pPrChange": return null; // as it was before a change
      }
    },
  };

  const refer = (kind, attribute, mark) => {
    const wanted = references?.[kind], id = attribute("*:id");
    if (!wanted || id === undefined || !outside()) return;
    if (!wanted.has(id)) wanted.set(id, mark(wanted.size + 1));
    put(kind === "comment" ? ` ${wanted.get(id)}` : wanted.get(id));
  };

  // A run's text is put when it ends, because its properties may hide it.
  const run = () => {
    let text = "";
    const own = {}; // what the run says of its looks
    let looks;
    const seen = () => {
      if (!looks) {
        const all = styles.get(state.style)?.looks ?? {}, some = styles.get(own.style)?.looks ?? {};
        looks = { font: all.font, shift: all.shift, ...some, ...own };
        // Hidden by both styles is shown, as Word has it.
        looks.hidden = own.hidden ?? !!all.hidden !== !!some.hidden;
      }
      return !looks.hidden;
    };
    const flush = () => {
      if (text && seen()) put(withSymbols(text, looks.font), looks.shift || looks.position);
      text = "";
    };
    const words = { text: (more) => {
      text += more;
      if (text.length > 4096) flush();
    } };
    const inside = {
      end: flush,
      child(name, attribute) {
        if (SEEN.includes(name)) state.holds = true;
        switch (name) {
          case "rPr": return { child: (name, attribute) => {
            if (name === "rStyle") own.style = attribute("*:val");
            else if (name === "rPrChange") return null;
            else look(own, name, attribute);
          } };
          case "t": return words;
          case "tab": case "ptab": text += "\t"; return null;
          case "br": case "cr": text += "\n"; return null;
          case "noBreakHyphen": text += "-"; return null;
          case "sym":
            flush();
            if (seen()) put(symbol(parseInt(attribute("*:char") ?? "", 16), attribute("*:font")), looks.shift || looks.position);
            return null;
          case "fldChar": {
            flush();
            const type = attribute("*:fldCharType");
            if (type === "begin") {
              if (fields.length > 200) throw coded("odd");
              const field = { inCode: true, code: "" };
              return { child: formField(field), end: () => {
                if (!seen()) field.instead = undefined;
                fields.push(field);
              } };
            }
            const field = fields.at(-1);
            if (type === "separate" && field) field.inCode = isPage(field.code);
            else if (type === "end" && field) {
              fields.pop();
              if (isPage(field.code)) putPage();
              else if (!field.said) putInstead(field);
            }
            return;
          }
          case "instrText": return { text: (more) => {
            const field = fields.at(-1);
            if (field && field.code.length < 200) field.code += more.slice(0, 200);
          } };
          case "OLEObject":
            if (/^equation/i.test(attribute("ProgID") ?? "")) {
              flush();
              putEquation(null);
            }
            return null;
          case "footnoteReference": flush(); refer("footnote", attribute, (n) => `[^${n}]`); return null;
          case "endnoteReference": flush(); refer("endnote", attribute, (n) => `[^e${n}]`); return null;
          case "commentReference": flush(); refer("comment", attribute, (n) => `[comment ${n}]`); return null;
          case "delText": case "delInstrText": case "rt": return null;
          case "graphicData":
            if (/\/(chart|chartex|diagram)$/i.test(attribute("uri") ?? "")) found.notes.add("charts");
            return;
          case "txbxContent": {
            const box = story(options);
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
    child(name, attribute) {
      switch (name) {
        case "pPr": return properties;
        case "r": return run();
        case "oMath": return equation(take, putEquation);
        case "fldSimple": {
          const code = (attribute("*:instr") ?? "").slice(0, 200);
          if (isPage(code)) {
            putPage();
            return null;
          }
          if (/^\s*(EQ|SYMBOL)\s/i.test(code)) {
            putInstead({ code });
            return null;
          }
          return;
        }
        case "del": case "moveFrom": case "sdtPr": case "oMathParaPr": return null;
      }
    },
    end() {
      marks.end();
      // With nothing left in it, it is gone, and so are its style and number.
      if (removed) return goOn(state.text.trim() || state.holds || state.boxes.length ? state : null);
      const style = styles.get(state.style);
      const text = clean(repeated ? withoutPages(state.text) : state.text);
      const level = state.level ?? style?.level;
      const id = state.list.id ?? style?.listId;
      // One with nothing in it, or only a picture, has a number too, but not one that is only there to end a section.
      const counts = text || state.holds || !ends;
      const marked = text || (counts && !(hidden || style?.looks.hidden)) ? lists.next(id, state.list.level ?? lists.levelOf(id, state.style) ?? style?.listLevel ?? 0) : null;
      const heading = level >= 0 && level < 9;
      const indent = "  ".repeat(marked?.level ?? 0);
      take((heading ? level + 2 : 0) + (marked ? marked.mark.length + (indent.length + 2) * text.split("\n").length : 0));
      let line = text;
      if (heading) line = `${"#".repeat(Math.min(6, level + 1))} ${marked && marked.mark !== "-" ? `${marked.mark} ` : ""}${oneLine(text)}`;
      else if (marked) line = `${indent}${marked.mark} ${text.replace(/\n/g, `\n${indent}  `)}`;
      finish({ text: text ? line : "", list: !!marked && !heading, boxes: state.boxes });
    },
  };
}

// What a run can show besides text.
const SEEN = ["drawing", "pict", "object", "br", "cr", "tab", "ptab", "sym"];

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
          if (name === "trPr") return { child: (name, attribute) => {
            if (name === "del") deleted = true;
            else if (name === "gridBefore") {
              const before = Number(attribute("*:val"));
              if (before > 0) rows.cell("", before);
            }
          } };
          if (name !== "tc") return;
          if (deleted) return null; // its lists don't count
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
              case "ilvl": style.listLevel = Number(value); return;
              case "numId": style.listId = value; return;
              case "tblStylePr": case "pPrChange": return null;
              default: look(style, name, attribute);
            }
          },
        };
      },
    });
  }
  const chain = (id, key) => {
    for (let depth = 0, style = styles.get(id); style && depth < 20; depth++, style = styles.get(style.base)) if (style[key] !== undefined) return style[key];
  };
  const read = new Map();
  return {
    /** { level, listId, listLevel, looks }, or undefined for no style. */
    get(id) {
      if (!styles.has(id)) return;
      if (!read.has(id)) {
        const [level, listId, listLevel, font, hidden, shift, position] = ["level", "listId", "listLevel", "font", "hidden", "shift", "position"].map((key) => chain(id, key));
        const looks = Object.fromEntries(Object.entries({ font, hidden, shift, position }).filter(([, value]) => value !== undefined));
        file.keep(300);
        read.set(id, { level, listId, listLevel, looks });
      }
      return read.get(id);
    },
  };
}

// look notes what a run or style says of how its text looks: hidden, raised (above 0) or lowered, and its font.
function look(looks, name, attribute) {
  const value = attribute("*:val");
  if (name === "vanish") looks.hidden = on(attribute);
  else if (name === "vertAlign") looks.shift = { superscript: 1, subscript: -1 }[value] ?? 0;
  // Moved by at least 2 points, for less only sets a sign straight.
  else if (name === "position") looks.position = Math.abs(Number(value)) >= 4 ? Number(value) : 0;
  else if (name === "rFonts") looks.font = attribute("*:ascii") ?? attribute("*:hAnsi") ?? looks.font;
}

// Stands for a page's number until its paragraph is whole. No text has it. Only the number itself is taken
// out: what is typed beside it, such as a date, can't be told from the number of pages.
const PAGE = "\x01";
const withoutPages = (text) => text.replace(/([^\s\x01])?\x01+(?=([^\s\x01])?)/g, (_, before = "", after) => (before && after ? `${before} ` : before));
// A header left with only the words around that number says nothing.
const ONLY_PAGE = /^(?:[\s|().,:/~–—-]|(?<!\p{L})(?:pages?|pg|p|seite|s|página|pág|pagina|pag|strona|str|strana|sida|side|sivu|страница|стр|of|von|de|di|av|af|van|z|sur|из)(?!\p{L})|[第页頁共])*$/iu;

// formField reads what a tick box or a drop-down list of an old form holds, which isn't in its text.
function formField(field) {
  return (name) => {
    if (name === "checkBox") {
      let ticked, usually = false;
      return {
        child: (name, attribute) => {
          if (name === "checked") ticked = on(attribute);
          else if (name === "default") usually = on(attribute);
        },
        end: () => (field.instead = ticked ?? usually ? "☒" : "☐"),
      };
    }
    if (name === "ddList") {
      let chosen, usually = 0;
      const entries = [];
      return {
        child: (name, attribute) => {
          const value = attribute("*:val") ?? "";
          if (name === "result") chosen = Number(value);
          else if (name === "default") usually = Number(value);
          else if (name === "listEntry" && entries.length < 1000) entries.push(value.slice(0, 1000));
        },
        end: () => (field.instead = entries[chosen ?? usually]),
      };
    }
  };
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
          else if (name === "lvlRestart") level.restart = Number(value);
          else if (name === "isLgl") level.legal = on(attribute);
          else if (name === "pStyle") level.style = value.slice(0, 300);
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
      const levelAt = (list) => {
        let shape = shapes.get(list?.shape);
        if (shape?.link) shape = linked.get(shape.link) ?? shape;
        return { shape, at: (n) => list?.levels.get(n) ?? shape?.levels.get(n) };
      };
      return {
        /** The level of a list that this paragraph style is for. */
        levelOf(id, style) {
          const { at } = levelAt(lists.get(id));
          if (style !== undefined) for (let n = 0; n < 9; n++) if (at(n)?.style === style) return n;
        },
        /** The mark of a list's next item, or null when it isn't in one. */
        next(id, level) {
          const list = lists.get(id);
          if (!list || !(level >= 0 && level < 9)) return null;
          const { shape, at } = levelAt(list);
          let count = counts.get(shape);
          if (!count) counts.set(shape, (count = []));
          if (!begun.has(id)) {
            begun.add(id);
            count.length = Math.min(count.length, ...list.starts.keys());
          }
          const start = (n) => list.starts.get(n) ?? at(n)?.start ?? 1;
          for (let n = 0; n < level; n++) count[n] ??= start(n);
          count[level] = count[level] === undefined ? start(level) : count[level] + 1;
          // Those below it start again, unless they say after which level they do, or that they never do.
          for (let n = level + 1; n < count.length; n++) if (level < (at(n)?.restart ?? n)) count[n] = undefined;
          const { format = "bullet", text = "", legal } = at(level) ?? {};
          if (format === "bullet") return { mark: "-", level };
          const mark = clean(text.replace(/%([1-9])/g, (_, n) => numeral(count[n - 1] ?? 1, legal ? "decimal" : at(n - 1)?.format)));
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
