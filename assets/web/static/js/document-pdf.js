// Reads the text of a PDF in a worker of its own that ends with the file. documents.js loads this when
// somebody chooses a PDF. document-pdf-worker.js says what the two send each other.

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
    const [offset, length] = index.get(name) ?? [0, 0]; // a PDF can name one that isn't there
    return bytes.slice(start + offset, start + offset + length);
  };
}

export async function open(file, { signal, askPassword }) {
  const data = await file.arrayBuffer();
  signal.throwIfAborted();

  const worker = new Worker(new URL("./document-pdf-worker.js", import.meta.url), { type: "module" });
  let settle; // what the worker was last asked: { resolve, reject }
  let stopped; // why it was stopped
  const stop = (why) => {
    stopped ??= why;
    worker.terminate();
    signal.removeEventListener("abort", onAbort);
    settle?.reject(stopped);
  };
  const onAbort = () => stop(signal.reason);
  signal.addEventListener("abort", onAbort);
  const send = (message, transfer) => new Promise((resolve, reject) => {
    if (stopped) return reject(stopped);
    settle = { resolve, reject };
    worker.postMessage(message, transfer);
  });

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
  let started = false;
  worker.addEventListener("message", ({ data }) => {
    started = true;
    if ("done" in data) settle.resolve(data.done);
    else if ("failed" in data) settle.reject(coded(data.failed));
    else if ("map" in data || "password" in data)
      answer(data).then((given) => { if (!stopped) worker.postMessage({ answer: given }); }, stop);
  });
  worker.addEventListener("error", () => stop(coded(started ? "damaged" : "unavailable")));

  try {
    return {
      count: await send({ open: data }, [data]),
      read: (n, room) => send({ read: n, room }),
      close: () => stop(coded("")),
    };
  } catch (e) {
    stop(e);
    throw signal.aborted || e.code ? e : coded("damaged");
  }
}
