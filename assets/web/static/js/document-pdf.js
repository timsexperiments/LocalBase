// Reads the text of a PDF in a worker. documents.js loads this when somebody chooses a PDF.
import { coded, openInWorker } from "./document-worker.js";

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
    const [offset, length] = index.get(name) ?? [0, 0]; // a PDF can name one that isn't there
    return bytes.slice(start + offset, start + offset + length);
  };
}

export async function open(data, { signal, askPassword }) {
  // The worker asks for { map: name } or { password: again }.
  const answer = async ({ map, password }) => {
    if (map !== undefined) {
      try {
        return (await (maps ??= loadMaps()))(map);
      } catch {
        maps = undefined;
        throw coded("unavailable"); // going on without them would lose text without a word
      }
    }
    const typed = await askPassword(password).catch(() => null);
    if (typed === null) throw coded("password");
    return typed;
  };
  const { opened, read, draw, close } = await openInWorker("document-pdf-worker", { open: data }, { signal, answer });
  return { count: opened, read, draw, close };
}
