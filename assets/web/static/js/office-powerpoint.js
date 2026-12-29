// Reads a PowerPoint presentation: each slide's title, text, tables and speaker notes, in the order the
// slides are shown in. What repeats on every slide, such as its number and footer, is left out.
import { coded } from "./document-worker.js";
import { clean, counter, oneLine, table } from "./office.js";
import { equation, LEFT_OUT, shifted, withSymbols } from "./office-marks.js";
import { numeral } from "./office-word.js";

export async function openPowerPoint(file, main) {
  const relations = await file.relations(main);
  const slides = [];
  await file.read(main, {
    child(name, attribute) {
      if (name === "extLst") return null; // names the slides again, by the deck's sections
      if (name === "sldId") {
        file.keep(100);
        slides.push(relations.byId(attribute("*:id"))?.path);
      }
    },
  });
  return {
    count: slides.length,
    async read(n, room) {
      const path = slides[n - 1];
      if (!path) throw coded("damaged");
      const options = { ...counter(room), found: new Set(), hidden: false };
      const slide = shapes(options);
      await file.read(path, {
        child(name, attribute) {
          if (name === "sld") options.hidden = /^(0|false)$/.test(attribute("show") ?? "");
          return name === "spTree" ? slide.handler : undefined;
        },
      });
      const texts = [slide.text()];
      const notes = (await file.relations(path)).ofType("notesSlide")[0]?.path;
      if (notes && file.has(notes)) {
        const spoken = shapes(options, false);
        await file.read(notes, { child: (name) => (name === "spTree" ? spoken.handler : undefined) });
        const text = spoken.text();
        if (text) texts.push(`Speaker notes:\n${text}`);
      }
      return { text: clean(texts.filter(Boolean).join("\n\n")), hidden: options.hidden, notes: [...options.found] };
    },
  };
}

const REPEATED = ["dt", "ftr", "hdr", "sldNum", "sldImg"];

// shapes reads everything on a slide or its notes. `points` says that its main text is a list.
function shapes(options, points = true) {
  const titles = [], texts = [];
  const handler = {
    child(name) {
      switch (name) {
        case "sp": case "cxnSp": return shape();
        case "graphicFrame": return {
          child(name, attribute) {
            if (name === "tbl") return slideTable(options, texts);
            if (name === "graphicData" && /\/(chart|chartex|diagram)$/i.test(attribute("uri") ?? "")) options.found.add("charts");
            if (name === "oleObj" && /^equation/i.test(attribute("progId") ?? "")) {
              options.found.add("equations");
              options.take(LEFT_OUT);
              texts.push(LEFT_OUT);
              return null;
            }
          },
        };
      }
    },
  };
  const shape = () => {
    let type; // of placeholder, "" for one that says none
    let text;
    return {
      child(name, attribute) {
        if (name === "ph") type = attribute("type") ?? "";
        if (name !== "txBody") return;
        // The type comes first, in the shape's properties.
        if (REPEATED.includes(type)) return null;
        text = paragraphs(options, points && ["", "body", "obj"].includes(type));
        return text.handler;
      },
      end() {
        const read = text?.text();
        if (!read) return;
        if (type === "title" || type === "ctrTitle") titles.push(`# ${oneLine(read)}`);
        else texts.push(read);
      },
    };
  };
  return { handler, text: () => [...titles, ...texts].join("\n\n") };
}

// paragraphs reads a text body. In a slide's main text, each paragraph is a point unless it says otherwise.
function paragraphs({ take, found }, points = false) {
  const lines = [], counts = [];
  const handler = {
    child(name) {
      if (name !== "p") return;
      let text = "", level = 0, mark, type;
      const marks = shifted(take, (more) => (text += more));
      let shift = 0, latin, sym; // of the run being read
      const words = { text: (more) => {
        const shown = withSymbols(more, latin).replace(/[\uf020-\uf0ff]+/g, (some) => withSymbols(some, sym));
        take(shown);
        marks.put(shown, shift);
      } };
      const look = {
        child: (name, attribute) => {
          if (name === "latin") latin = attribute("typeface");
          else if (name === "sym") sym = attribute("typeface");
        },
      };
      return {
        child(name, attribute) {
          switch (name) {
            case "pPr": level = Math.min(8, Number(attribute("lvl") ?? level) || 0); return;
            case "buNone": mark = ""; return null;
            case "buChar": case "buBlip": mark = "-"; return null;
            case "buAutoNum": mark = Number(attribute("startAt") ?? 1) || 1; type = attribute("type") ?? ""; return null;
            case "br": take(1); marks.put("\n"); return null;
            case "fld":
              if (attribute("type") === "slidenum") return null;
              // falls through
            case "r": shift = 0; latin = sym = undefined; return;
            case "rPr": shift = Number(attribute("baseline")?.replace("%", "") ?? 0) || 0; return look;
            case "t": return words;
            case "oMath": return equation(take, (made) => {
              if (made === null) {
                found.add("equations");
                take(LEFT_OUT);
              }
              marks.putApart(made ?? LEFT_OUT);
            });
            case "endParaRPr": case "oMathParaPr": return null;
          }
        },
        end() {
          marks.end();
          text = clean(text);
          counts.length = Math.min(counts.length, typeof mark === "number" ? level + 1 : level);
          if (!text) return;
          if (typeof mark === "number") {
            // Paragraphs of one level, type and start are one sequence.
            let count = counts[level];
            if (count?.type !== type || count.start !== mark) count = counts[level] = { type, start: mark, next: mark };
            mark = autoNumber(count.next++, type);
          }
          mark ??= points || level ? "-" : "";
          take(mark ? 2 * level + mark.length + 2 : 1);
          lines.push({ text, mark, level });
        },
      };
    },
  };
  return {
    handler,
    text() {
      // One line of its own isn't a list.
      if (lines.length === 1 && lines[0].mark === "-") return lines[0].text;
      return lines.map(({ text, mark, level }) => (mark ? `${"  ".repeat(level)}${mark} ${text.replace(/\n/g, " ")}` : text)).join("\n");
    },
  };
}

// How a list says its numbers, by a type such as alphaLcParenR.
function autoNumber(n, type) {
  const [, kind = "", size = ""] = /^(alpha|roman)(Lc|Uc)/.exec(type) ?? [];
  const number = numeral(n, `${size === "Uc" ? "upper" : "lower"}${{ alpha: "Letter", roman: "Roman" }[kind] ?? ""}`);
  return type.endsWith("ParenBoth") ? `(${number})` : type.endsWith("ParenR") ? `${number})` : type.endsWith("Plain") ? number : `${number}.`;
}

function slideTable(options, texts) {
  const rows = table(options.take);
  return {
    child(name) {
      if (name !== "tr") return;
      rows.row();
      return {
        child(name, attribute) {
          if (name !== "tc") return;
          // A cell that spans columns is followed by those it covers, which are empty.
          const body = paragraphs(options), covered = /^(1|true)$/.test(attribute("hMerge") ?? attribute("vMerge") ?? "");
          return { child: (name) => (name === "txBody" ? body.handler : name === "tcPr" ? null : undefined), end: () => rows.cell(covered ? "" : body.text()) };
        },
      };
    },
    end: () => texts.push(rows.text()),
  };
}
