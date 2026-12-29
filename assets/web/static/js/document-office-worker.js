// Reads one Word, Excel or PowerPoint file. All that is made of it stays in this worker but the text that
// was asked for. document-worker.js says what the page and the worker send each other.
// serveAsset lets this worker load scripts from here and reach nothing else.
import { openOffice } from "./office.js";

let file;
// Any other failure of a section leaves the rest of the file to be read.
const FATAL = ["tooMuchText", "swollen", "odd"];

addEventListener("message", async ({ data }) => {
  try {
    if (data.open) {
      const { read, ...opened } = await openOffice(new Uint8Array(data.open), data.extension);
      file = { read };
      postMessage({ done: opened });
    } else postMessage({ done: await file.read(data.read, data.room) });
  } catch (e) {
    postMessage({ failed: data.open || FATAL.includes(e?.code) ? e?.code ?? "damaged" : "", detail: e?.detail });
  }
});
