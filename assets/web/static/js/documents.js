// Turns a document into text for the page that asked: Chat's attachments and Search. This file chooses
// the reader by the kind of file, and holds what readers share: limits, progress, cancelling, the marks
// between sections and what is said when something goes wrong.
//
// A reader is loaded when a file needs it. It has open(bytes, { signal, askPassword, extension }), which
// gives { count, names, hidden, read(n, room), close() }: names has the sections' own names, if they have
// any, and hidden the numbers of those that are hidden. read gives { text, partial, ticked, unsure, hidden,
// notes } of section n, counted from 1, with partial when some of its text couldn't be read, ticked when it
// has ticked boxes, unsure when something typed into a form may be missing, and notes the codes of what
// else there is to say of it. Or it fails with tooMuchText past room, in characters or bytes, and may say
// where it was in `detail`. It stops at signal, and throws an error with a code from `says`.
// One whose sections can be scans also gives, of each: covered, the share of it that pictures take up;
// undrawn, how many characters of its text aren't seen on it; tooBig, when it has a picture that is too
// large to draw; and wide, when it is wider than it is high. It has draw(n), which gives { jpeg, lost }:
// there is no jpeg when the section is blank, and lost is true when some picture in it couldn't be drawn.

const MiB = 1024 * 1024;
const kinds = {
  pdf: { type: "application/pdf", reader: () => import("./document-pdf.js"), section: "Page", is: "a PDF" },
  docx: office("wordprocessingml.document", "Word", "a Word document"), // where its pages break isn't in the file
  xlsx: office("spreadsheetml.sheet", "Excel", "an Excel workbook", "Sheet"),
  pptx: office("presentationml.presentation", "PowerPoint", "a PowerPoint presentation", "Slide"),
};
// Files with macros are the same but for the macros, which aren't read.
Object.assign(kinds, { docm: { ...kinds.docx, type: "" }, xlsm: { ...kinds.xlsx, type: "" }, pptm: { ...kinds.pptx, type: "" } });
for (const extension of ["doc", "xls", "ppt"]) kinds[extension] = { ...kinds[`${extension}x`], type: "", old: true };

function office(type, app, is, section) {
  return { type: `application/vnd.openxmlformats-officedocument.${type}`, reader: () => import("./document-office.js"), app, is, section };
}
const MAX_BYTES = 50 * MiB, MAX_SECTIONS = 2000;
// A document is untrusted. One can be made to keep its reader busy for ever, in one section or over many.
const SECTION_MS = 30_000;
const TOTAL_MS = 5 * 60_000;

// A scan is a picture of a page. A model that sees can read it, slowly: a page can take half a minute on a
// small computer, and its words have to fit in what the chat model takes.
const MAX_SCANS = 10;
const SCAN_MS = 5 * 60_000; // with loading the model

/**
 * What the pictures on a page may hide: "scan" when they are the page, "picture" when they may hold words
 * that aren't in its text, or "". A page is never to look as if all of it was read when it may not have been.
 */
function hides({ text, covered = 0, undrawn = 0, tooBig, wide }) {
  if (!text) return "scan"; // words can also be drawings
  // Scanning programs put the words they made out under the picture. Fewer may be a number, or a title page.
  if (covered < 0.25 || undrawn >= 200) return "";
  // Little text over a picture of a page is a stamp or a page number. On a slide it can be all there is.
  const stamped = undrawn < 20 && text.length - undrawn < (wide ? 25 : 100);
  return stamped && covered > 0.5 && !tooBig ? "scan" : "picture";
}

const inFile = (text) => text.replace(/^[PS]/, (letter) => letter.toLowerCase());

const notRead = (name, pages, many) => `${pages} of ${name} ${many ? "are scans, and the words in the pictures weren’t" : "is a scan, and the words in the picture weren’t"} read.`;

// What is said of a file, given its name, what the code is about and the kind of file it is.
const says = {
  password: (name) => `${name} is protected by a password, so it wasn’t read.`,
  locked: (name, _, { app }) => `${name} is protected by a password, so it wasn’t read. In ${app}, save a copy without the password and choose that.`,
  old: (name, _, { app, is, extension }) => `${name} is in ${app}’s old format, which can’t be read. Open it in ${app}, save it as ${is} (.${extension.slice(0, 3)}x) and choose that.`,
  other: (name, real) => `${name} is really ${kinds[real].is}. Change the end of its name to .${real} and choose it again.`,
  odd: (name, _, { app }) => `${name} is put together in a way that isn’t supported, so it wasn’t read. If you trust it, open it in ${app}, save a copy and choose that.`,
  damaged: (name, _, { is }) => `${name} can’t be read. It’s damaged, or it isn’t really ${is}.`,
  unopened: (name) => `${name} can’t be opened. It may have been moved, changed or taken away since it was chosen. Choose it again.`,
  swollen: (name) => `${name} unpacks to far more than its size, so reading it was stopped.`,
  unavailable: () => "The part of LocalBase that reads documents didn’t load. Check the connection and try again.",
  model: (_, why) => why,
  empty: (name, _, { app }) => app ? `${name} has no text. If it holds pictures, such as scanned pages, the words in them can’t be read.` : `${name} has no readable text. It may be a scan, which holds pictures of pages and not their words, or its fonts can’t be read.`,
  noText: (name, pages, { app }, many) => {
    const why = app ? "blank, or hold only pictures or charts" : "blank or scanned, or in a font that can’t be read";
    return `${pages} of ${name} ${many ? "have" : "has"} no readable text, so only the rest was read. ${many ? "They" : "It"} may be ${why}.`;
  },
  partial: (name, pages) => `Some of the text ${pages ? `on ${inFile(pages)} of` : "in"} ${name} couldn’t be read.`,
  ticked: (name, pages) => `${name} has ticked boxes on ${inFile(pages)}. Which ones are ticked wasn’t read.`,
  unsure: (name) => `${name} is a form, and something typed into it may be missing.`,
  seen: (name, pages, { see }, many) => `${pages} of ${name} ${many ? "are scans" : "is a scan"}, read by ${see.name}. It can get words wrong, and above all numbers. Check what matters in the file itself.`,
  unseen: (name, pages, { see }, many) => `${notRead(name, pages, many)} ${see.advice}`,
  over: (name, pages, _, many) => `${notRead(name, pages, many)} LocalBase reads up to ${MAX_SCANS} scanned pages of a file. For the rest, make a smaller PDF of them.`,
  failed: (name, pages, { why }, many) => `${notRead(name, pages, many)} ${why} To try again, remove the file and attach it once more.`,
  pictures: (name, pages, _, many) => `${pages} of ${name} also ${many ? "hold pictures" : "holds a picture"}. Words in ${many ? "them" : "it"} that aren’t in the page’s own text weren’t read.`,
  scans: (name, _, { see }) => `${name} is a scan, which is pictures of pages. ${see.advice}`,
  hidden: (name, pages, _, many) => `${pages} of ${name} ${many ? "are" : "is"} hidden, and ${many ? "were" : "was"} read too.`,
  charts: (name, pages) => `${name} has charts or diagrams${pages && ` on ${inFile(pages)}`}. The words in them weren’t read.`,
  equations: (name, pages) => `${name} has equations${pages && ` on ${inFile(pages)}`} that can’t be written as text. Each is marked [equation left out].`,
  unsaved: (name, pages) => `${name} has formulas without a saved result on ${inFile(pages)}. The formulas were read instead. Open it in Excel and save it to have the results.`,
  unread: (name, pages) => `${pages} of ${name} couldn’t be read. Only the rest was.`,
  tooLarge: (name, limit) => `${name} is too large. A document can be up to ${limit / MiB} MiB.`,
  tooLong: (name, count, limit, unit) => `${name} has ${count.toLocaleString("en-US")} ${unit}s. Up to ${limit.toLocaleString("en-US")} can be read.`,
  tooMuchText: (name, fits, limit) => {
    const holds = `A file can hold ${limit >= MiB ? `${limit / MiB} MiB` : `${limit / 1024} KiB`} of it`;
    return `${name} has too much text. ${holds}, and ${fits} would fill that. Choose a shorter one.`;
  },
  tooSlow: (name) => `${name} takes too long to read, so reading it was stopped.`,
};

for (const [extension, kind] of Object.entries(kinds)) kind.extension = extension;
const kindOf = (file) => {
  const extension = file.name.split(".").at(-1).toLowerCase();
  return Object.hasOwn(kinds, extension) ? kinds[extension] : Object.values(kinds).find(({ type }) => type && type === file.type);
};

// How much of a document would have fitted: `read` whole sections, and what the reader said of the next.
function whatFits({ section, unit }, read, count, detail, name) {
  if (detail?.share !== undefined) return `about its first ${Math.max(1, Math.min(99, Math.floor(detail.share * 100)))}%`;
  const before = `its first ${read === 1 ? unit : `${read} ${unit}s`} of ${count}`;
  if (detail?.row) return `${read ? `${before}, and then ` : ""}${unit} ${name} up to row ${detail.row.toLocaleString("en-US")}${read ? "," : ""}`;
  if (!section) return "less than all of it";
  return read ? before : `less than its first ${unit}`;
}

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
  return `${section}${numbers.length > 1 ? "s" : ""} ${inWords(runs.map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)))}`;
}

const inWords = (words) => (words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words[0]);

/** "Sheets “A” and “B”", with the names of a few at most. */
const nameList = (section, names) =>
  `${section}${names.length > 1 ? "s" : ""} ${inWords(names.length > 6 ? [...names.slice(0, 5), `${names.length - 5} more`] : names)}`;

const askOnPage = async (...asked) => (await import("./document-password.js")).askPassword(...asked);

/**
 * The text of a document, with a line such as [Page 3] before each section, and notes to show about
 * what isn't in it. `sections` says where each section's own text is: { name, start, end }. Only that
 * tells a mark from words of the document that look like one. `scanned` is true when a model read some of it.
 * Throws the reason it can't be used, or signal's own when that stopped it.
 * onProgress gets the section being read, 0 until the first, how many there are and what one is called.
 * `see` is for scanned pages: { name, read(jpeg, signal) } of a model that reads them, giving { text, partial },
 * or { advice }, which says how to have them read. `none` in place of text says that the page has none.
 */
export async function readDocument(file, { maxBytes, signal, onProgress, askPassword = askOnPage, see }) {
  const { name } = file;
  const kind = { ...kindOf(file), see };
  const unit = kind.section?.toLowerCase() ?? "";
  if (kind.old) throw new Error(says.old(name, null, kind));
  if (file.size > MAX_BYTES) throw new Error(says.tooLarge(name, MAX_BYTES));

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
      extension: kind.extension.replace(/m$/, "x"),
      // Nobody types against the clock.
      askPassword: async (again) => {
        pause();
        const password = await askPassword(name, again, halt.signal);
        allow(SECTION_MS);
        return password;
      },
    });
    const { count, names } = reader;
    if (count > MAX_SECTIONS) throw new Error(says.tooLong(name, count, MAX_SECTIONS, unit));
    const called = (n) => (names ? `“${names[n - 1]}”` : `${n}`);

    const encoder = new TextEncoder();
    let deadline = Date.now() + TOTAL_MS;
    const sections = [];
    const found = { seen: [], unseen: [], over: [], failed: [], pictures: [], noText: [], partial: [], ticked: [], unsure: [], hidden: [...(reader.hidden ?? [])], charts: [], equations: [], unsaved: [], unread: [] }; // in which sections
    const { noText, unread } = found;
    let all = "", bytes = 0;
    let rest = see?.read ? undefined : found.unseen; // where scans go once no more are read
    let asked = 0;

    /** The picture of a section, or none when it is blank. */
    const drawn = (n) => reader.draw(n).catch((e) => {
      halt.signal.throwIfAborted();
      if (e?.code) throw e; // the worker has ended
      return { lost: true };
    });
    /** Has the model read a scan. That takes as long as it takes, and not from the time for the file. */
    const readScan = async (jpeg) => {
      const from = Date.now();
      pause();
      const one = new AbortController();
      const stop = () => one.abort(halt.signal.reason);
      halt.signal.addEventListener("abort", stop);
      const limit = setTimeout(() => one.abort(new Error("The model took too long over a page.")), SCAN_MS);
      try {
        asked++;
        return await see.read(jpeg, one.signal);
      } catch (e) {
        halt.signal.throwIfAborted();
        // Another page would most likely end the same way, after as long.
        rest = found.failed;
        kind.why = (one.signal.aborted ? one.signal.reason : e).message;
      } finally {
        clearTimeout(limit);
        halt.signal.removeEventListener("abort", stop);
        deadline += Date.now() - from;
      }
    };
    for (let n = 1; n <= count; n++) {
      allow(Math.min(SECTION_MS, deadline - Date.now()));
      if (kind.section) onProgress?.(n, count, unit);
      let text = "", mark = "", detail;
      const say = (what) => (mark += `${mark ? "," : ":"} ${what}`);
      const title = kind.section && `${kind.section} ${called(n)}`;
      try {
        const read = await reader.read(n, maxBytes - bytes - (title ? encoder.encode(title).byteLength + 60 : 0));
        text = read.text;
        for (const code of ["ticked", "unsure", "hidden"]) if (read[code]) found[code].push(n);
        for (const code of read.notes ?? []) found[code].push(n);
        let { partial } = read;
        const what = hides(read);
        let left = what === "picture"; // whether it holds a picture nobody read
        if (what === "scan" && see && reader.draw) {
          // The first of the rest are drawn too, because a blank page isn't a scan. After that it takes too long.
          const { jpeg, lost } = rest?.length >= MAX_SCANS ? { jpeg: true } : await drawn(n);
          left = !!lost;
          if (!jpeg || (lost && text)) left ||= !!text;
          else {
            const seen = rest ? undefined : await readScan(jpeg);
            if (rest) {
              rest.push(n);
              say(text ? "a scan, of which only the text typed on it was read" : "a scan, not read");
              left = false;
            } else if (seen.text) {
              found.seen.push(n);
              partial ||= seen.partial;
              say("a scan, read by a model that can get words and numbers wrong");
              text = [text, seen.text].filter(Boolean).join("\n\n");
            } else left ||= !seen.none;
            if (asked === MAX_SCANS) rest ??= found.over;
          }
        } else if (what === "scan") left = true;
        if (text && left) {
          found.pictures.push(n);
          say("it also holds a picture that was not read");
        }
        if (text && partial) {
          found.partial.push(n);
          say("some of its text could not be read");
        }
      } catch (e) {
        halt.signal.throwIfAborted();
        if (e?.code === "tooMuchText") {
          bytes = Infinity;
          detail = e.detail;
        } else if (e?.code) throw e;
        else unread.push(n);
        mark = "";
        say("could not be read");
      }
      if (!text && !mark) {
        noText.push(n);
        say("no readable text");
      }
      const heading = title ? `[${title}${found.hidden.includes(n) ? " (hidden)" : ""}${mark}]` : "";
      const part = `${all && "\n\n"}${heading}${heading && text && "\n\n"}${text}`;
      all += part;
      if (text) sections.push({ name: title ?? "", start: all.length - text.length, end: all.length });
      bytes += encoder.encode(part).byteLength;
      if (bytes > maxBytes) throw new Error(says.tooMuchText(name, whatFits({ ...kind, unit }, n - 1, count, detail, called(n)), maxBytes));
    }
    if (unread.length === count) throw { code: "damaged" };
    if (unread.length + noText.length === count) throw { code: "empty" };
    if (found.failed.length && !sections.length) throw { code: "model", detail: kind.why };
    if (found.unseen.length && !sections.length) throw { code: "scans" };
    const list = (numbers) => (!kind.section ? "" : names ? nameList(kind.section, numbers.map(called)) : sectionList(kind.section, numbers));
    const notes = Object.entries(found).filter(([, numbers]) => numbers.length)
      .map(([code, numbers]) => says[code](name, list(numbers), kind, numbers.length > 1));
    return { text: all, sections, notes, ...(found.seen.length && { scanned: true }) };
  } catch (e) {
    halt.signal.throwIfAborted();
    throw e instanceof Error && !e.code ? e : new Error((says[e?.code] ?? says.damaged)(name, e?.detail, kind));
  } finally {
    pause();
    signal?.removeEventListener("abort", cancel);
    reader?.close();
  }
}
