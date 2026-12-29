// Reads XML as it is unpacked, for the Office readers. Workers have no DOMParser, and a sheet of 100 MB
// would freeze a page that had one read it. Nothing is kept but the tags that are open. There are no
// DTDs in Office files, so one is refused, and with it every entity but the five of XML itself.
import { coded } from "./document-worker.js";

const DEPTH = 256;
const TAG = 8 * 1024 * 1024; // old drawings keep pictures in an attribute

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function unescaped(text) {
  if (!text.includes("&")) return text;
  return text.replace(/&([^;&]*)(;?)/g, (_, name, end) => {
    if (!end) throw coded("damaged");
    if (Object.hasOwn(ENTITIES, name)) return ENTITIES[name];
    const [, hex, decimal] = /^#(?:x([0-9a-f]{1,8})|([0-9]{1,10}))$/i.exec(name) ?? [];
    const code = hex ? parseInt(hex, 16) : decimal ? Number(decimal) : NaN;
    if (!(code <= 0x10ffff)) throw coded("damaged");
    return code >= 0xd800 && code < 0xe000 ? "\ufffd" : String.fromCodePoint(code);
  });
}

const local = (name) => name.slice(name.indexOf(":") + 1);
const NO_ATTRIBUTES = () => undefined;

/** Reads a tag's attributes when they are first asked for. A name with "*:" before it has any prefix. */
function attributes(source) {
  let all;
  return (name) => {
    if (!all) {
      all = new Map();
      const next = /\s*([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
      for (let at = 0; at < source.length; at = next.lastIndex) {
        const [found, key, double, single] = next.exec(source) ?? [];
        if (!found) {
          if (source.slice(at).trim()) throw coded("damaged");
          break;
        }
        all.set(key, double ?? single);
        if (key.includes(":")) all.set(`*:${local(key)}`, double ?? single);
      }
    }
    const value = all.get(name);
    return value === undefined ? undefined : unescaped(value);
  };
}

const DECLARATION = 200;

// What isn't UTF-8 or UTF-16 is read only when it says what it is, and has one byte for each character.
function encodingOf(start) {
  if (start[0] === 0xff && start[1] === 0xfe) return "utf-16le";
  if (start[0] === 0xfe && start[1] === 0xff) return "utf-16be";
  const said = /^<\?xml\s[^>]*?\sencoding\s*=\s*["']([\w-]+)["']/.exec(String.fromCharCode(...start.subarray(0, DECLARATION)))?.[1] ?? "";
  return /^(iso-8859-([2-8]|1[03-5]?)|windows-125[0-8]|us-ascii)$/i.test(said) ? said : "utf-8";
}

/**
 * Reads one part. A handler has child(name, attribute), text(text) and end(), all of them optional. child
 * gives the handler for that element, null to pass over all of it, or nothing to have its contents come
 * to the same handler, as those of elements nobody knows do. Names are without their prefix.
 */
export async function readXml(pieces, root) {
  const parser = xmlParser(root);
  let decoder, start = new Uint8Array(); // enough of the beginning to know the encoding
  const begin = () => {
    decoder = new TextDecoder(encodingOf(start), { fatal: true });
    parser.write(decoder.decode(start, { stream: true }));
  };
  try {
    for await (const piece of pieces) {
      if (decoder) {
        parser.write(decoder.decode(piece, { stream: true }));
        continue;
      }
      const both = new Uint8Array(start.length + piece.length);
      both.set(start);
      both.set(piece, start.length);
      start = both;
      if (start.length >= DECLARATION) begin();
    }
    if (!decoder) begin();
    parser.write(decoder.decode());
  } catch (e) {
    throw e instanceof TypeError ? coded("damaged") : e; // not in the encoding it should be in
  }
  parser.close();
}

function xmlParser(root) {
  const names = [], handlers = [root];
  let rest = ""; // what is read once more of it has come
  let scanned = 0, quote = ""; // how far into a tag its end has been looked for
  let until = ""; // what ends the comment, instruction or CDATA being read
  let begun = false;

  const text = (raw) => {
    const top = handlers.at(-1);
    if (names.length === 0) {
      if (/[^\s\ufeff]/.test(raw)) throw coded("damaged");
    } else if (top?.text) top.text(raw);
  };

  const open = (name, source, empty) => {
    if (names.length === 0 && begun) throw coded("damaged");
    begun = true;
    if (names.length >= DEPTH) throw coded("odd");
    const top = handlers.at(-1);
    let handler = null;
    if (top) {
      const short = local(name);
      const attribute = source ? attributes(source) : NO_ATTRIBUTES;
      handler = short === "AlternateContent" ? alternate(top) : top.child?.(short, attribute);
      if (handler === undefined) handler = top;
    }
    if (empty) {
      if (handler && handler !== top) handler.end?.();
      return;
    }
    names.push(name);
    handlers.push(handler);
  };

  const close = (name) => {
    if (names.pop() !== name) throw coded("damaged");
    const handler = handlers.pop();
    if (handler && handler !== handlers.at(-1)) handler.end?.();
  };

  // Where the tag that starts at `start` ends, or -1 when that hasn't come yet.
  const tagEnd = (start) => {
    let i = start + scanned;
    for (; i < rest.length; i++) {
      if (quote) {
        i = rest.indexOf(quote, i);
        if (i < 0) break;
        quote = "";
        continue;
      }
      const c = rest.charCodeAt(i);
      if (c === 62) {
        scanned = 0;
        return i;
      }
      if (c === 34 || c === 39) quote = rest[i];
    }
    if (rest.length - start > TAG) throw coded("odd");
    scanned = rest.length - start;
    return -1;
  };

  const write = (more) => {
    rest += more;
    let at = 0;
    for (;;) {
      if (until) {
        const end = rest.indexOf(until, at);
        const to = end < 0 ? Math.max(at, rest.length - until.length + 1) : end;
        if (until === "]]>" && to > at) text(rest.slice(at, to));
        at = to;
        if (end < 0) break;
        at += until.length;
        until = "";
        continue;
      }
      const tag = rest.indexOf("<", at);
      if (tag !== at) {
        let to = tag < 0 ? rest.length : tag;
        if (tag < 0) {
          // An entity may go on in the next piece.
          const amp = rest.lastIndexOf("&");
          if (amp >= at && !rest.includes(";", amp) && to - amp < 16) to = amp;
        }
        if (to > at) text(unescaped(rest.slice(at, to)));
        at = to;
        if (tag < 0) break;
      }
      const second = rest[at + 1];
      if (second === undefined) break;
      if (second === "?") {
        until = "?>";
        at += 2;
        continue;
      }
      if (second === "!") {
        const start = rest.slice(at, at + 9);
        if (start.startsWith("<!--")) until = "-->";
        else if (start === "<![CDATA[") until = "]]>";
        else if ("<!--".startsWith(start) || "<![CDATA[".startsWith(start)) break;
        else throw coded("damaged"); // a DTD
        at += until === "-->" ? 4 : 9;
        continue;
      }
      const end = tagEnd(at);
      if (end < 0) break;
      if (second === "/") close(rest.slice(at + 2, end).trimEnd());
      else {
        const empty = rest[end - 1] === "/";
        const to = empty ? end - 1 : end;
        let i = at + 1;
        for (; i < to; i++) if (rest.charCodeAt(i) <= 32) break;
        if (i === at + 1) throw coded("damaged");
        open(rest.slice(at + 1, i), rest.slice(i, to), empty);
      }
      at = end + 1;
    }
    rest = rest.slice(at);
  };

  return {
    write,
    close: () => {
      if (rest || until || names.length || !begun) throw coded("damaged");
    },
  };
}

// Newer drawings come with an older version of themselves. Only the first version is read.
function alternate(handler) {
  let read = false;
  return {
    child: (name, attribute) => {
      if (read || (name !== "Choice" && name !== "Fallback")) return null;
      read = true;
      // Its end isn't the end of what it is in.
      return { child: (...given) => handler.child?.(...given), text: (text) => handler.text?.(text) };
    },
  };
}
