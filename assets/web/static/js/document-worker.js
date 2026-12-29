// Runs a document's reader in a worker of its own that ends with the file. The page sends the worker
// { open: bytes, … } and then { read: section, room } or { draw: section }, one at a time. The worker answers with { done } or
// { failed: code, detail }. Meanwhile it may send a { question }, and is sent its { answer }.

export const coded = (code, detail) => Object.assign(new Error(code), { code, detail });

/**
 * Starts the worker of this name with what it is to open. `answer` gives what it asks for, or throws why
 * the file can't be read. Gives { opened, read, draw, close }, `opened` being the worker's answer.
 */
export async function openInWorker(script, message, { signal, answer }) {
  const worker = new Worker(new URL(`./${script}.js`, import.meta.url), { type: "module" });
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

  let started = false;
  worker.addEventListener("message", ({ data }) => {
    started = true;
    if ("done" in data) settle.resolve(data.done);
    else if ("failed" in data) settle.reject(coded(data.failed, data.detail));
    // pdf.js sends messages of its own, which mean nothing here.
    else if ("question" in data) answer(data.question).then((given) => { if (!stopped) worker.postMessage({ answer: given }); }, stop);
  });
  worker.addEventListener("error", () => stop(coded(started ? "damaged" : "unavailable")));

  try {
    return {
      opened: await send(message, [message.open]),
      read: (n, room) => send({ read: n, room }),
      draw: (n) => send({ draw: n }),
      close: () => stop(coded("")),
    };
  } catch (e) {
    stop(e);
    throw signal.aborted || e.code ? e : coded("damaged");
  }
}
