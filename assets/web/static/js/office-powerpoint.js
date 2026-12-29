// Reads a PowerPoint presentation: each slide's title, text, tables and speaker notes, in the order the
// slides are shown in. What repeats on every slide, such as its number and footer, is left out.
import { coded } from "./document-worker.js";
import { clean, counter, table } from "./office.js";

export async function openPowerPoint(file, main) {
  const relations = await file.relations(main);
  const slides = [];
  await file.read(main, {
    child(name, attribute) {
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
        const spoken = shapes({ ...options, only: "body" });
        await file.read(notes, { child: (name) => (name === "spTree" ? spoken.handler : undefined) });
        const text = spoken.text();
        if (text) texts.push(`Speaker notes:\n\n${text}`);
      }
      return { text: clean(texts.filter(Boolean).join("\n\n")), hidden: options.hidden, notes: [...options.found] };
    },
  };
}

const REPEATED = ["dt", "ftr", "hdr", "sldNum", "sldImg"];

// shapes reads everything on a slide. With `only`, just the placeholders of that type.
function shapes(options) {
  const titles = [], texts = [];
  const handler = {
    child(name) {
      switch (name) {
        case "sp": case "cxnSp": return shape();
        case "graphicFrame": return options.only ? null : {
          child(name, attribute) {
            if (name === "tbl") return slideTable(options, texts);
            if (name === "graphicData" && /\/(chart|chartex|diagram)$/i.test(attribute("uri") ?? "")) options.found.add("charts");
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
        if (REPEATED.includes(type) || (options.only && type !== options.only)) return null;
        text = paragraphs(options, !options.only && ["", "body", "obj"].includes(type));
        return text.handler;
      },
      end() {
        const read = text?.text();
        if (!read) return;
        if (type === "title" || type === "ctrTitle") titles.push(`# ${read.replace(/\s*\n\s*/g, " ")}`);
        else texts.push(read);
      },
    };
  };
  return { handler, text: () => [...titles, ...texts].join("\n\n") };
}

// paragraphs reads a text body. In a slide's main text, each paragraph is a point unless it says otherwise.
function paragraphs({ take }, points = false) {
  const lines = [], counts = [];
  const handler = {
    child(name) {
      if (name !== "p") return;
      let text = "", level = 0, mark;
      const words = { text: (more) => {
        take(more);
        text += more;
      } };
      return {
        child(name, attribute) {
          switch (name) {
            case "pPr": level = Math.min(8, Number(attribute("lvl") ?? 0) || 0); return;
            case "buNone": mark = ""; return null;
            case "buChar": case "buBlip": mark = "-"; return null;
            case "buAutoNum": mark = Number(attribute("startAt") ?? 1) || 1; return null;
            case "br": take(1); text += "\n"; return null;
            case "t": return words;
            case "rPr": case "endParaRPr": return null;
          }
        },
        end() {
          text = clean(text);
          counts.length = Math.min(counts.length, typeof mark === "number" ? level + 1 : level);
          if (!text) return;
          if (typeof mark === "number") mark = `${(counts[level] = (counts[level] ?? mark - 1) + 1)}.`;
          mark ??= points || level ? "-" : "";
          take(60);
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
