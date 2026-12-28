// Turns a document into text for the page that asked: Chat's attachments and Search. This file chooses
// the reader by the kind of file, and holds what readers share: limits, progress, cancelling, the marks
// between sections and what is said when something goes wrong.
//
// A reader is loaded when a file needs it. It has open(bytes, { signal, askPassword }), which gives
// { count, read(n, room), close() }: read gives { text, partial, ticked, unsure } of section n, counted
// from 1, with partial when some of its text couldn't be read, ticked when it has ticked boxes and unsure
// when something typed into a form may be missing, or fails with
// tooMuchText past room characters. It stops at signal, and throws an error with a code from `says`.

const MiB = 1024 * 1024;
const kinds = {
  pdf: { type: "application/pdf", reader: () => import("./document-pdf.js"), section: "Page", maxBytes: 50 * MiB, maxSections: 2000 },
};
// A document is untrusted. One can be made to keep its reader busy for ever, in one section or over many.
const SECTION_MS = 30_000;
const TOTAL_MS = 5 * 60_000;

const says = {
  password: (name) => `${name} is protected by a password, so it wasn’t read.`,
  damaged: (name) => `${name} can’t be read. It’s damaged, or it isn’t really a PDF.`,
  unopened: (name) => `${name} can’t be opened. It may have been moved, changed or taken away since it was chosen. Choose it again.`,
  swollen: (name) => `${name} unpacks to far more than its size, so reading it was stopped.`,
  unavailable: () => "The part of LocalBase that reads documents didn’t load. Check the connection and try again.",
  empty: (name) => `${name} has no readable text. It may be a scan, which holds pictures of pages and not their words, or its fonts can’t be read.`,
  noText: (name, pages) => {
    const many = /[ ,–]/.test(pages.replace(" ", ""));
    return `${pages} of ${name} ${many ? "have" : "has"} no readable text, so only the rest was read. ${many ? "They" : "It"} may be blank or scanned, or in a font that can’t be read.`;
  },
  partial: (name, pages) => `Some of the text on ${pages.replace(/^P/, "p")} of ${name} couldn’t be read.`,
  ticked: (name, pages) => `${name} has ticked boxes on ${pages.replace(/^P/, "p")}. Which ones are ticked wasn’t read.`,
  unsure: (name) => `${name} is a form, and something typed into it may be missing.`,
  unread: (name, pages) => `${pages} of ${name} couldn’t be read. Only the rest was.`,
  tooLarge: (name, limit) => `${name} is too large. A document can be up to ${limit / MiB} MiB.`,
  tooLong: (name, count, limit, unit) => `${name} has ${count.toLocaleString("en-US")} ${unit}s. Up to ${limit.toLocaleString("en-US")} can be read.`,
  tooMuchText: (name, read, count, limit, unit) => {
    const holds = `A file can hold ${limit >= MiB ? `${limit / MiB} MiB` : `${limit / 1024} KiB`} of it`;
    return `${name} has too much text. ${holds}, and ${read ? `its first ${read === 1 ? unit : `${read} ${unit}s`} of ${count}` : `less than its first ${unit}`} would fill that. Choose a shorter one.`;
  },
  tooSlow: (name) => `${name} takes too long to read, so reading it was stopped.`,
};

const kindOf = (file) => {
  const extension = file.name.split(".").at(-1).toLowerCase();
  return Object.hasOwn(kinds, extension) ? kinds[extension] : Object.values(kinds).find(({ type }) => type === file.type);
};

/** The bytes of a chosen file, or a plain reason why the browser can't open it. */
export const bytesOf = (file) => file.arrayBuffer().catch(() => { throw new Error(says.unopened(file.name)); });

export const isDocument = (file) => !!kindOf(file);

/** "Pages 2, 5–7 and 9", or "Page 2". */
export function sectionList(section, numbers) {
  const runs = [];
  for (const n of numbers) {
    if (runs.at(-1)?.[1] === n - 1) runs.at(-1)[1] = n;
    else runs.push([n, n]);
  }
  const words = runs.map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`));
  const list = words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words[0];
  return `${section}${numbers.length > 1 ? "s" : ""} ${list}`;
}

const askOnPage = async (...asked) => (await import("./document-password.js")).askPassword(...asked);

/**
 * The text of a document, with a line such as [Page 3] before each section, and notes to show about
 * what isn't in it. `sections` says where each section's own text is: { name, start, end }. Only that
 * tells a mark from words of the document that look like one.
 * Throws the reason it can't be used, or signal's own when that stopped it.
 * onProgress gets the section being read, 0 until the first, how many there are and what one is called.
 */
export async function readDocument(file, { maxBytes, signal, onProgress, askPassword = askOnPage }) {
  const { name } = file;
  const kind = kindOf(file);
  const unit = kind.section.toLowerCase();
  if (file.size > kind.maxBytes) throw new Error(says.tooLarge(name, kind.maxBytes));

  const halt = new AbortController();
  const cancel = () => halt.abort(signal.reason);
  if (signal?.aborted) cancel();
  signal?.addEventListener("abort", cancel);
  let timer;
  const pause = () => clearTimeout(timer);
  const allow = (ms) => {
    pause();
    timer = setTimeout(() => halt.abort(new Error(says.tooSlow(name))), ms);
  };

  let reader;
  try {
    allow(SECTION_MS);
    onProgress?.(0, 0, unit);
    const data = await bytesOf(file);
    const { open } = await kind.reader().catch(() => { throw { code: "unavailable" }; });
    halt.signal.throwIfAborted();
    reader = await open(data, {
      signal: halt.signal,
      // Nobody types against the clock.
      askPassword: async (again) => {
        pause();
        const password = await askPassword(name, again, halt.signal);
        allow(SECTION_MS);
        return password;
      },
    });
    const { count } = reader;
    if (count > kind.maxSections) throw new Error(says.tooLong(name, count, kind.maxSections, unit));

    const encoder = new TextEncoder();
    const deadline = Date.now() + TOTAL_MS;
    const sections = [], noText = [], unread = [], partial = [], ticked = [];
    let all = "", bytes = 0, unsure = false;
    for (let n = 1; n <= count; n++) {
      allow(Math.min(SECTION_MS, deadline - Date.now()));
      onProgress?.(n, count, unit);
      let text = "", mark = "";
      try {
        const read = await reader.read(n, maxBytes - bytes);
        text = read.text;
        if (read.ticked) ticked.push(n);
        unsure ||= !!read.unsure;
        if (text && read.partial) {
          partial.push(n);
          mark = ": some of its text could not be read";
        }
      } catch (e) {
        halt.signal.throwIfAborted();
        if (e?.code === "tooMuchText") bytes = Infinity;
        else if (e?.code) throw e;
        else unread.push(n);
        mark = ": could not be read";
      }
      if (!text && !mark) {
        noText.push(n);
        mark = ": no readable text";
      }
      const part = `${all && "\n\n"}[${kind.section} ${n}${mark}]${text && `\n\n${text}`}`;
      all += part;
      if (text) sections.push({ name: `${kind.section} ${n}`, start: all.length - text.length, end: all.length });
      bytes += encoder.encode(part).byteLength;
      if (bytes > maxBytes) throw new Error(says.tooMuchText(name, n - 1, count, maxBytes, unit));
    }
    if (unread.length === count) throw { code: "damaged" };
    if (unread.length + noText.length === count) throw { code: "empty" };
    const notes = [];
    if (noText.length) notes.push(says.noText(name, sectionList(kind.section, noText)));
    if (partial.length) notes.push(says.partial(name, sectionList(kind.section, partial)));
    if (ticked.length) notes.push(says.ticked(name, sectionList(kind.section, ticked)));
    if (unsure) notes.push(says.unsure(name));
    if (unread.length) notes.push(says.unread(name, sectionList(kind.section, unread)));
    return { text: all, sections, notes };
  } catch (e) {
    halt.signal.throwIfAborted();
    throw e instanceof Error && !e.code ? e : new Error((says[e?.code] ?? says.damaged)(name));
  } finally {
    pause();
    signal?.removeEventListener("abort", cancel);
    reader?.close();
  }
}
