// Reads a ZIP archive's directory and unpacks its parts, for the Office readers. The archive is untrusted:
// what would let two programs see different files in it is refused, and nothing it says of its sizes is
// believed. What is unpacked is counted as it comes out.
import { coded } from "./document-worker.js";

const MiB = 1024 * 1024;
export const ZIP_LIMITS = { entries: 20_000, part: 256 * MiB, all: 512 * MiB };
// The browser unpacks a whole piece before it hands anything on, up to about a thousand times its size.
const PIECE = 8 * 1024;

const END = 0x06054b50, CENTRAL = 0x02014b50, LOCAL = 0x04034b50, ZIP64 = 0x07064b50;
const ENCRYPTED = 1 | 64 | 8192;

let table;
const crcTable = () => (table ??= Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
}));

/** Opens an archive. Gives { has(path), unpack(path) }, paths being without regard to case, as Office's are. */
export function openZip(bytes, limits = ZIP_LIMITS) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at) => view.getUint16(at, true);
  const u32 = (at) => view.getUint32(at, true);
  const damaged = () => coded("damaged");

  // The directory is found from the end, where a comment of up to 64 KiB can follow it.
  let end = bytes.length - 22;
  const first = Math.max(0, end - 0xffff);
  while (end >= first && !(u32(end) === END && end + 22 + u16(end + 20) === bytes.length)) end--;
  if (end < first) {
    // Some programs leave bytes after it. Then the last one counts.
    end = bytes.length - 22;
    while (end >= first && u32(end) !== END) end--;
    if (end >= first && end + 22 + u16(end + 20) > bytes.length) throw damaged();
  }
  if (end < first) throw damaged();
  const count = u16(end + 10), size = u32(end + 12), start = u32(end + 16);
  // ZIP64 is for archives and parts of 4 GiB, which no document that is read here can have.
  if ((end >= 20 && u32(end - 20) === ZIP64) || count === 0xffff || size === 0xffffffff || start === 0xffffffff) throw coded("odd");
  if (u16(end + 4) || u16(end + 6) || u16(end + 8) !== count) throw coded("odd"); // in several files
  if (count > limits.entries) throw coded("odd");
  if (start + size !== end) throw damaged();

  const entries = new Map(), places = [];
  const names = new TextDecoder();
  let at = start;
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || u32(at) !== CENTRAL) throw damaged();
    const flags = u16(at + 8), method = u16(at + 10), length = u16(at + 28);
    const packed = u32(at + 20), local = u32(at + 42);
    const next = at + 46 + length + u16(at + 30) + u16(at + 32);
    if (next > end) throw damaged();
    if (flags & ENCRYPTED || (method !== 0 && method !== 8)) throw coded("odd");
    if (packed === 0xffffffff || local === 0xffffffff || u16(at + 34)) throw coded("odd");
    const name = names.decode(bytes.subarray(at + 46, at + 46 + length)).replaceAll("\\", "/").toLowerCase(); // old programs write xl\styles.xml
    if (entries.has(name)) throw coded("odd");
    // A part has its name, and how it is packed, a second time before it.
    if (local + 30 + length > start || u32(local) !== LOCAL) throw damaged();
    if (u16(local + 26) !== length || u16(local + 8) !== method) throw coded("odd");
    for (let j = 0; j < length; j++) if (bytes[local + 30 + j] !== bytes[at + 46 + j]) throw coded("odd");
    const from = local + 30 + length + u16(local + 28);
    if (from + packed > start) throw damaged();
    entries.set(name, { method, crc: u32(at + 16), from, to: from + packed, says: u32(at + 24) });
    places.push([local, from + packed]);
    at = next;
  }
  if (at !== end) throw damaged();
  places.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < places.length; i++) if (places[i][0] < places[i - 1][1]) throw coded("odd"); // overlapping

  let left = limits.all;
  /** The bytes of a part, piece by piece. onProgress gets how much of it there has been, from 0 to 1. */
  async function* unpack(path, onProgress) {
    const entry = entries.get(path.toLowerCase());
    if (!entry) throw damaged();
    const crcs = crcTable();
    let part = 0, crc = -1;
    for await (const piece of entry.method ? inflate(bytes.subarray(entry.from, entry.to)) : pieces(bytes.subarray(entry.from, entry.to), 64 * 1024)) {
      part += piece.length;
      left -= piece.length;
      if (part > limits.part || left < 0) throw coded("swollen");
      for (let i = 0; i < piece.length; i++) crc = crcs[(crc ^ piece[i]) & 255] ^ (crc >>> 8);
      onProgress?.(Math.min(1, part / entry.says));
      yield piece;
    }
    if (~crc >>> 0 !== entry.crc) throw damaged();
  }
  return { has: (path) => entries.has(path.toLowerCase()), unpack };
}

function* pieces(bytes, size) {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

async function* inflate(bytes) {
  const { readable, writable } = new DecompressionStream("deflate-raw");
  const writer = writable.getWriter(), reader = readable.getReader();
  const written = (async () => {
    for (const piece of pieces(bytes, PIECE)) {
      await writer.ready;
      await writer.write(piece);
    }
    await writer.close();
  })();
  written.catch(() => {}); // reading fails too
  try {
    for (;;) {
      const { value, done } = await reader.read().catch(() => { throw coded("damaged"); });
      if (done) return;
      yield value;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}
