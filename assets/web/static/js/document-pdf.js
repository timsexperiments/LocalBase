// Reads the text of a PDF with pdf.js, in a worker of its own that ends with the file. documents.js loads
// this when somebody chooses a PDF.
import "./promise-with-resolvers.js";
import { PDFWorker, getDocument } from "../vendor/pdfjs-6.5.438.min.mjs";

const coded = (code) => Object.assign(new Error(code), { code });

// The character maps that turn the codes of many PDFs in Chinese, Japanese and Korean into characters.
// scripts/vendor-pdfjs.ts describes the file.
let maps;
async function loadMaps() {
  const answer = await fetch(new URL("../vendor/pdfjs-cmaps-6.5.438.gz", import.meta.url));
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  const bytes = new Uint8Array(await new Response(answer.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  const start = bytes.indexOf(10) + 1;
  const index = new Map(Object.entries(JSON.parse(new TextDecoder().decode(bytes.subarray(0, start)))));
  return (name) => {
    const [offset, length] = index.get(name);
    return bytes.slice(start + offset, start + offset + length);
  };
}

export async function open(file, { signal, askPassword }) {
  const data = await file.arrayBuffer();
  signal.throwIfAborted();

  // Given a worker, pdf.js can't fall back to parsing on the page.
  const worker = new Worker(new URL("./document-pdf-worker.js", import.meta.url), { type: "module" });
  let stop;
  const stopped = new Promise((_, reject) => {
    stop = (why) => {
      worker.terminate();
      reject(why);
    };
  });
  stopped.catch(() => {});
  // What a terminated worker was asked is never answered.
  const orStop = (work) => Promise.race([work, stopped]);
  const onAbort = () => stop(signal.reason);
  signal.addEventListener("abort", onAbort);
  let started = false;
  worker.addEventListener("message", () => (started = true), { once: true });
  worker.addEventListener("error", () => stop(coded(started ? "damaged" : "unavailable")));

  class Maps {
    async fetch({ kind, filename }) {
      if (kind !== "cMapUrl") throw new Error(`${kind} isn't used for text`);
      maps ??= loadMaps();
      const map = await maps.catch((e) => {
        maps = undefined;
        stop(coded("unavailable")); // going on without them would lose text without a word
        throw e;
      });
      return map(filename);
    }
  }
  const task = getDocument({
    data,
    worker: new PDFWorker({ port: worker, verbosity: 0 }),
    verbosity: 0,
    BinaryDataFactory: Maps,
    useWorkerFetch: false,
    // Nothing is drawn, so nothing that only drawing needs may run.
    useWasm: false,
    disableWorkerRendering: true,
    disableFontFace: true,
    useSystemFonts: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    enableXfa: false,
  });
  let asked = false;
  task.onPassword = async (answer) => {
    const password = await askPassword(asked).catch(() => null);
    asked = true;
    if (password === null) stop(coded("password"));
    else answer(password);
  };

  let pdf;
  try {
    pdf = await orStop(task.promise);
  } catch (e) {
    worker.terminate();
    signal.removeEventListener("abort", onAbort);
    throw e?.code === "password" || e?.code === "unavailable" || signal.aborted ? e : coded("damaged");
  }

  return {
    count: pdf.numPages,
    async read(n, room) {
      const page = await orStop(pdf.getPage(n));
      const chunks = page.streamTextContent().getReader();
      const lines = textLines();
      for (;;) {
        const { value, done } = await orStop(chunks.read());
        if (done) break;
        value.items.forEach(lines.add);
        if (lines.length() > room) throw coded("tooMuchText");
      }
      const text = [lines.text(), ...written(await orStop(page.getAnnotations()))].filter(Boolean).join("\n\n");
      page.cleanup();
      return readable(text);
    },
    close() {
      signal.removeEventListener("abort", onAbort);
      worker.terminate();
    },
  };
}

// textLines joins the pieces of a page in the order the PDF has them, with a blank line where the next
// line is further away than the lines of a paragraph are.
function textLines() {
  let text = "", last = null, ended = false;
  return {
    length: () => text.length,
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

// written is what was typed into a form or onto the page, which isn't part of the page's own text.
function written(annotations) {
  return annotations.flatMap(({ hidden, subtype, fieldType, fieldName, alternativeText, fieldValue, password, contentsObj }) => {
    if (hidden || password) return [];
    if (subtype === "FreeText") return [contentsObj?.str ?? ""];
    if (fieldType !== "Tx" && fieldType !== "Ch") return [];
    const value = [fieldValue ?? []].flat().join(", ");
    return value ? [`${alternativeText || fieldName}: ${value}`] : [];
  });
}

// readable drops control characters. A PDF that doesn't say what its codes stand for gives those, or
// characters that stand for nothing: a page made mostly of them has no readable text, and one with more
// than a few, as bullets can be, is missing some.
function readable(text) {
  const clean = text.replace(/[\0-\x08\x0b-\x1f\x7f]/g, "").trim();
  const good = clean.replace(/[\s\ufffd\ue000-\uf8ff]/g, "").length;
  const bad = text.replace(/[^\0-\x08\x0b-\x1f\x7f\ufffd\ue000-\uf8ff]/g, "").length;
  return { text: good > bad ? clean : "", partial: bad > 4 && bad * 20 > good };
}
