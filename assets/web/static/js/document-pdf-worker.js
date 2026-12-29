// Reads the text of a PDF with pdf.js. All of pdf.js runs in this worker, so that no more than the text
// that was asked for reaches the page, whatever is in the file. document-worker.js says what the two send
// each other. This one's questions are { map: name } and { password: again }.
// serveAsset lets this worker load scripts from here and reach nothing else.
import "./promise-with-resolvers.js";
import { getDocument, OPS } from "../vendor/pdfjs-6.5.438.min.mjs";
import { WorkerMessageHandler } from "../vendor/pdfjs-worker-6.5.438.min.mjs";

// Where pdf.js looks for its parser before it starts a worker for it.
globalThis.pdfjsWorker = { WorkerMessageHandler };

const coded = (code) => Object.assign(new Error(code), { code });

// What pdf.js may make out of one file, in bytes. Whatever makes data is counted first, each time it does.
// scripts/vendor-pdfjs.ts has pdf.js ask. Over a limit, the file is refused.
const MiB = 1024 * 1024;
// What stays until the file is done: fonts' character maps, and all text.
let toKeep = 256 * MiB;
// Streams, most of which are let go once read. A book can have pdf.js unpack one font hundreds of times:
// 513 MiB was the most among seven white papers of 200 to 500 pages.
let toUnpack = 1536 * MiB;
// One stream stays whole while it is read, or while others are put after it.
const STREAM = 128 * MiB;
// A picture in a page may have this many pixels: a large sheet at 600 dots an inch has 35 million.
const PIXELS = 50_000_000;

let refused = false;
function refuse() {
  // Said at once, because pdf.js may keep the error to itself. The page ends this worker.
  if (!refused) postMessage({ failed: "swollen" });
  refused = true;
  throw coded("swollen");
}
globalThis.keep = (bytes) => {
  toKeep -= bytes;
  if (!(toKeep >= 0)) refuse();
};
// unpack is asked before a stream's buffer grows from one size to another.
globalThis.unpack = (size, before) => {
  toUnpack -= size - before;
  if (!(toUnpack >= 0 && size <= STREAM)) refuse();
};
// The browser's own unpacker makes everything before it can be counted. pdf.js uses its own without it.
globalThis.DecompressionStream = undefined;

let pdf;
let answer; // the page's to the last question
const ask = (question) => new Promise((resolve) => {
  answer = resolve;
  postMessage({ question });
});
// Questions wait for each other: several fonts can want a map at once.
let asking = Promise.resolve();
const askInTurn = (question) => (asking = asking.then(() => ask(question)));

addEventListener("message", async ({ data }) => {
  if ("answer" in data) return answer(data.answer);
  try {
    const { done, give } = data.draw ? await draw(data.draw) : { done: await (data.open ? open(data.open) : read(data.read, data.room)) };
    postMessage({ done }, { transfer: give ?? [] });
  } catch (e) {
    postMessage({ failed: e?.code === "tooMuchText" ? e.code : "" });
  }
});

class Maps {
  async fetch({ kind, filename }) {
    if (kind !== "cMapUrl") throw new Error(`${kind} isn't used for text`);
    return askInTurn({ map: filename });
  }
}

// What pdf.js draws on here, where there is no page to make canvases or filters in.
class Canvases {
  create(width, height) {
    const canvas = new OffscreenCanvas(width, height);
    return { canvas, context: canvas.getContext("2d", { willReadFrequently: true }) };
  }
  reset({ canvas }, width, height) {
    Object.assign(canvas, { width, height });
  }
  destroy(made) {
    this.reset(made, 0, 0);
    made.canvas = made.context = null;
  }
  getNoAlphaContext(canvas) {
    return canvas.getContext("2d", { alpha: false, willReadFrequently: true });
  }
}
class Filters {}
for (const name of ["addFilter", "addHCMFilter", "addAlphaFilter", "addLuminosityFilter", "addKnockoutFilter", "addHighlightHCMFilter", "addSelectionHCMFilter", "addSelectionFilter"])
  Filters.prototype[name] = () => "none";
Filters.prototype.createSelectionStyle = () => null;
Filters.prototype.destroy = () => {};

async function open(data) {
  const task = getDocument({
    data,
    verbosity: 0,
    BinaryDataFactory: Maps,
    useWorkerFetch: false,
    CanvasFactory: Canvases,
    FilterFactory: Filters,
    maxImageSize: PIXELS,
    // Without WebAssembly, which this worker may not run, pdf.js loads what unpacks scans from here.
    useWasm: false,
    wasmUrl: new URL("../vendor/pdfjs-6.5.438/", import.meta.url).href,
    disableWorkerRendering: true,
    disableFontFace: true,
    useSystemFonts: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    enableXfa: false,
  });
  let again = false;
  task.onPassword = async (give) => {
    const password = await askInTurn({ password: again });
    again = true;
    give(password);
  };
  pdf = await task.promise;
  return pdf.numPages;
}

// The page being read: how many more characters may come from it, what was typed into it, and what is
// known to be missing.
let now;

// take counts characters before anything is made of them.
function take(count) {
  keep(2 * count);
  now.room -= count;
  if (now.room >= 0) return;
  now.full = true; // pdf.js may keep the error to itself
  throw coded("tooMuchText");
}

async function read(n, room) {
  now = { room, full: false, undrawn: 0, covered: 0, tooBig: false, written: [], ticked: false, partial: false, unsure: false };
  const page = await pdf.getPage(n);
  now.view = page.view;
  const chunks = page.streamTextContent().getReader();
  const lines = textLines();
  for (;;) {
    const { value, done } = await chunks.read();
    if (done || now.full) break;
    value.items.forEach(lines.add);
  }
  if (!now.full) await page.getAnnotations();
  if (now.full) throw coded("tooMuchText");
  const { text, partial } = readable([lines.text(), ...now.written].filter(Boolean).join("\n\n"));
  const { width, height } = page.getViewport({ scale: 1 });
  page.cleanup();
  const { undrawn, covered, tooBig, ticked, unsure } = now;
  return { text, partial: partial || now.partial, ticked, unsure, undrawn, covered: Math.min(1, covered), tooBig, wide: width > height };
}

// sawPicture gets each thing a page draws that can be a picture, and where the page is drawn to at the
// time: a picture fills the unit square of that.
globalThis.sawPicture = (get, [a, b, c, d, e, f]) => {
  try {
    const dict = get()?.dict;
    if ((dict?.get("Subtype")?.name ?? "Image") !== "Image") return;
    const pixels = dict.get("W", "Width") * dict.get("H", "Height");
    if (pixels < 100) return; // a plain color
    const [left, bottom, right, top] = now.view;
    const across = [e, e + a, e + c, e + a + c], up = [f, f + b, f + d, f + b + d];
    const width = Math.min(right, Math.max(...across)) - Math.max(left, Math.min(...across));
    const height = Math.min(top, Math.max(...up)) - Math.max(bottom, Math.min(...up));
    if (!(width > 0 && height > 0)) return;
    now.covered += (width * height) / ((right - left) * (top - bottom));
    if (pixels > PIXELS) now.tooBig = true;
  } catch {
    // A picture that is damaged isn't drawn.
  }
};

// The steps that draw a picture kept elsewhere, by its name.
const PICTURES = new Set([OPS.paintImageXObject, OPS.paintImageXObjectRepeat, OPS.paintImageMaskXObject, OPS.paintImageMaskXObjectRepeat]);
const LONGEST = 1600; // pixels: small print stays sharp, and a small model still has room for the page

/**
 * Draws a page as a JPEG picture. There is none when the page is blank. `lost` is true when a picture in the
 * page couldn't be drawn.
 */
async function draw(n) {
  const page = await pdf.getPage(n);
  const { width, height } = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: LONGEST / Math.max(width, height) });
  const { canvas, context } = new Canvases().create(Math.ceil(viewport.width), Math.ceil(viewport.height));
  await page.render({ canvas: null, canvasContext: context, viewport }).promise;
  // What was drawn, step by step, is only kept inside pdf.js. It goes on without a picture it can't unpack.
  const lost = [...page._intentStates.values()].some(({ operatorList: steps }) => steps?.fnArray.some((step, i) => {
    if (!PICTURES.has(step)) return false;
    const [picture] = steps.argsArray[i], id = picture?.data ?? picture;
    return typeof id === "string" && !(id.startsWith("g_") ? page.commonObjs : page.objs).get(id);
  }));
  page.cleanup();
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  if (data.every((value, i) => Math.abs(value - data[i % 4]) < 8)) return { done: { lost } };
  const jpeg = await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 })).arrayBuffer();
  return { done: { jpeg, lost }, give: [jpeg] };
}

// weighText gets each piece of a page's text before pdf.js puts them together. pdf.js then writes ligatures
// and Arabic presentation forms out, and one can stand for as many as 18 characters.
// `undrawn` is true of text that isn't seen on the page, as what a scan was read as before is kept.
globalThis.weighText = (text, undrawn) => {
  const length = /[\ufb00-\ufdff\ufe70-\ufeff]/.test(text) ? text.normalize("NFKC").length : text.length;
  take(length);
  if (undrawn) now.undrawn += length;
  return text;
};

// textLines joins the pieces of a page in the order the PDF has them, with a blank line where the next
// line is further away than the lines of a paragraph are.
function textLines() {
  let text = "", last = null, ended = false;
  return {
    text: () => text,
    add({ str, hasEOL, height, transform }) {
      if (str.trim()) {
        const y = transform[5];
        if (ended && last && Math.abs(last.y - y) > 1.8 * Math.max(last.height, height)) text += "\n";
        last = { y, height };
        ended = false;
      }
      text += str;
      if (hasEOL) {
        text += "\n";
        ended = true;
      }
    },
  };
}

// readAnnotations reads what was typed into a form or onto the page, which isn't part of the page's own
// text. It gets a page's annotations as the file has them, and leaves none for pdf.js.
const HIDDEN = 2 | 32, PASSWORD = 1 << 13, PUSH_BUTTON = 1 << 16; // from the PDF format, as are the keys

globalThis.readAnnotations = (annotations, xref, decode) => {
  // A field can have its keys from the fields it is in. A damaged file can put one inside itself.
  const inherited = (dict, key) => {
    for (let depth = 0; dict?.get && depth < 50; depth++, dict = dict.get("Parent")) {
      const value = dict.get(key);
      if (value !== undefined && value !== null) return value;
    }
  };
  const string = (raw) => {
    take(Math.ceil(raw.length / 2)); // two bytes can make one character
    const text = decode(raw);
    take(text.length >> 1);
    return text;
  };
  const values = (value) => {
    if (typeof value === "string") return string(value);
    if (typeof value?.name === "string") return string(value.name);
    if (!Array.isArray(value)) {
      now.partial = true;
      return "";
    }
    const texts = [];
    for (const item of value) {
      take(2); // the comma and space, whatever comes between them
      const one = xref.fetchIfRef(item);
      texts.push(Array.isArray(one) ? "" : values(one));
    }
    return texts.join(", ");
  };
  const name = (dict) => {
    const names = [];
    for (let depth = 0; dict?.get && depth < 50; depth++, dict = dict.get("Parent"))
      if (typeof dict.get("T") === "string") {
        take(1); // the dot
        names.unshift(string(dict.get("T")));
      }
    return names.join(".");
  };
  const add = (annotation) => {
    const dict = xref.fetchIfRef(annotation);
    const kind = dict?.get?.("Subtype")?.name;
    if ((kind !== "FreeText" && kind !== "Widget") || dict.get("F") & HIDDEN) return;
    if (kind === "FreeText") {
      const contents = dict.get("Contents");
      if (contents) now.written.push(values(contents));
      return;
    }
    // Its value may be with a parent that only the parent knows of.
    if (!dict.get("Parent") && dict.get("T") === undefined) now.unsure = true;
    const type = inherited(dict, "FT")?.name, flags = inherited(dict, "Ff");
    if (type === "Btn") {
      const state = (dict.get("AS") ?? inherited(dict, "V"))?.name;
      if (state && state !== "Off" && !(flags & PUSH_BUTTON)) now.ticked = true;
    }
    if ((type !== "Tx" && type !== "Ch") || flags & PASSWORD) return;
    const given = inherited(dict, "V") ?? inherited(dict, "DV");
    const value = given === undefined ? "" : values(given);
    if (!value) return;
    const label = dict.get("TU");
    now.written.push(`${(typeof label === "string" && string(label)) || name(dict)}: ${value}`);
  };
  // XFA is another way to describe a form, which isn't read. Most forms with it have ordinary fields too.
  const form = xref.root?.get?.("AcroForm");
  if (form?.get?.("XFA") && !form.get("Fields")?.length) now.unsure = true;
  for (const annotation of Array.isArray(annotations) ? annotations : []) {
    try {
      add(annotation);
    } catch (e) {
      if (now.full) break;
      now.partial = true;
    }
  }
  return [];
};

// readable drops control characters. A PDF that doesn't say what its codes stand for gives those, or
// characters that stand for nothing: a page made mostly of them has no readable text, and one with more
// than a few, as bullets can be, is missing some.
function readable(text) {
  const lines = text.replace(/\r\n?/g, "\n");
  const clean = lines.replace(/[\0-\x08\x0b-\x1f\x7f]/g, "").trim();
  const good = clean.replace(/[\s\ufffd\ue000-\uf8ff]/g, "").length;
  const bad = lines.replace(/[^\0-\x08\x0b-\x1f\x7f\ufffd\ue000-\uf8ff]/g, "").length;
  return { text: good > bad ? clean : "", partial: bad > 4 && bad * 20 > good };
}
