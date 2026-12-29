// Keeps numbers from changing where a document says something with how it looks: raised and lowered text,
// characters of symbol fonts, and equations. "10" with a raised "6" isn't 106. For the Office readers.

// --- raised and lowered text -------------------------------------------------------------

const PLAIN_ENDINGS = /^(st|nd|rd|th|er|re|ère|i?[eè]me|de|nde)$/i; // 1st, 2nd, 1er, 2ième
const UPPER = { TM: "™", SM: "℠" };

function marked(text, shift, before, after) {
  const core = text.trim();
  // Commas between footnote marks, ® and the like mean the same on the line, as does [1].
  if (/^(?:[.,;:/®©™℠†‡*°ºª′″'"()[\]]*|(?:\[[^[\]]*\])+)$/.test(core)) return text;
  let shown = `${shift > 0 ? "^" : "_"}${/^\([^()]*\)$/.test(core) ? core : `(${core})`}`;
  if (shift > 0) {
    if (UPPER[core]) shown = UPPER[core];
    else if (PLAIN_ENDINGS.test(core) && /\d$/.test(before)) shown = core;
  } else if (/^[\p{L}\p{N}]+$/u.test(core) && /\p{L}[)\]]?$/u.test(before) && !/^\p{N}/u.test(after)) shown = core; // H2O, but log_(2)8
  const at = text.indexOf(core);
  return text.slice(0, at) + shown + text.slice(at + core.length);
}

/**
 * Passes text on to `add`, with raised text as ^(6) and lowered text as _(2) where leaving that out could
 * change what it says. take counts the marks; the text itself is counted already. before is what the text
 * goes on from.
 */
export function shifted(take, add, before = "") {
  let held = null; // raised or lowered text that may go on: { text, shift }
  let last = before.slice(-2), apart = false; // apart is true just after an equation
  const pass = (text) => {
    add(text);
    last = (last + text.slice(-2)).slice(-2);
  };
  const end = (after = "") => {
    if (!held) return;
    const { text, shift } = held;
    held = null;
    // All of a line that is raised is only set so.
    if (!last && !after) return pass(text);
    take(3);
    pass(marked(text, shift, last, after));
  };
  return {
    end,
    /** shift is above 0 for raised text and below 0 for lowered. */
    put(text, shift = 0) {
      if (!text) return;
      const way = Math.sign(shift) || 0;
      if (held && held.shift === way) {
        held.text += text;
        return;
      }
      end(way > 0 ? "^" : text);
      if (way && text.trim()) held = { text, shift: way };
      else {
        if (apart && /^[\p{L}\p{N}]/u.test(text)) {
          take(1);
          pass(" ");
        }
        pass(text);
      }
      apart = false;
    },
    /** Puts an equation, which doesn't run into a word or number beside it. */
    putApart(text) {
      if (!text) return;
      end();
      if (apart || /[\p{L}\p{N}]$/u.test(last)) {
        take(1);
        pass(" ");
      }
      pass(text);
      apart = true;
    },
  };
}

// --- symbol fonts ------------------------------------------------------------------------

// Word keeps the characters of these fonts at U+F000 and up, or gives them by their number.
const GREEK = "ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ", SMALL = "αβχδεφγηιϕκλμνοπθρστυϖωξψζ";
const SYMBOL = {
  0x22: "∀", 0x24: "∃", 0x27: "∋", 0x2a: "∗", 0x2d: "−", 0x40: "≅", 0x5c: "∴", 0x5e: "⊥", 0x7e: "∼", 0xa0: "€", 0xa2: "′", 0xa3: "≤", 0xa4: "⁄", 0xa5: "∞",
  0xab: "↔", 0xac: "←", 0xad: "↑", 0xae: "→", 0xaf: "↓", 0xb0: "°", 0xb1: "±", 0xb2: "″", 0xb3: "≥", 0xb4: "×", 0xb5: "∝", 0xb6: "∂", 0xb7: "•", 0xb8: "÷",
  0xb9: "≠", 0xba: "≡", 0xbb: "≈", 0xbc: "…", 0xc6: "∅", 0xc7: "∩", 0xc8: "∪", 0xce: "∈", 0xcf: "∉", 0xd1: "∇", 0xd2: "®", 0xd3: "©", 0xd4: "™", 0xd5: "∏",
  0xd6: "√", 0xd7: "⋅", 0xd8: "¬", 0xd9: "∧", 0xda: "∨", 0xdb: "⇔", 0xdc: "⇐", 0xde: "⇒", 0xe2: "®", 0xe3: "©", 0xe4: "™", 0xe5: "∑", 0xf2: "∫",
};
const WINGDINGS = {
  0x28: "☎", 0x2a: "✉", 0x46: "☞", 0x4a: "☺", 0x4b: "😐", 0x4c: "☹", 0x6c: "●", 0x6d: "○", 0x6e: "■", 0x6f: "☐", 0x70: "☐", 0x71: "☐", 0x72: "☐", 0x73: "⬧", 0x74: "⧫",
  0x75: "◆", 0x76: "❖", 0x77: "◆", 0x78: "☒", 0x9e: "·", 0x9f: "•", 0xa7: "▪", 0xa8: "☐", 0xab: "★", 0xd8: "➢", 0xdc: "➲", 0xdf: "←", 0xe0: "→", 0xe1: "↑", 0xe2: "↓", 0xe8: "➔",
  0xef: "⇦", 0xf0: "⇨", 0xf1: "⇧", 0xf2: "⇩", 0xfb: "✗", 0xfc: "✓", 0xfd: "☒", 0xfe: "☑",
};
const WEBDINGS = { 0x61: "✓", 0x63: "☐", 0x67: "■", 0x72: "✗" };
const WINGDINGS_2 = { 0x4f: "✗", 0x50: "✓", 0x51: "☒", 0x52: "☑", 0x53: "☒", 0x54: "☒", 0x96: "•", 0x97: "●", 0x98: "●", 0xa3: "☐" };

const KNOWN = /^(symbol|wingdings|wingdings [23]|webdings)$/i;

/** The character with this number in a symbol font, or U+FFFD when it isn't known, so that it can be seen that there is one. */
export function symbol(code, font = "") {
  const n = code & 0xff;
  if (n === 0x20 && KNOWN.test(font)) return " ";
  if (/^wingdings$/i.test(font)) return n >= 0x80 && n <= 0x95 ? ` (${n < 0x8b ? n - 0x80 : n - 0x8b}) ` : WINGDINGS[n] ?? "\ufffd";
  if (/^wingdings 2$/i.test(font)) return WINGDINGS_2[n] ?? "\ufffd";
  if (/^webdings$/i.test(font)) return WEBDINGS[n] ?? "\ufffd";
  if (/^wingdings 3$/i.test(font)) return "\ufffd";
  if (!/^symbol$/i.test(font)) return code >= 32 && (code < 0xd800 || (code > 0xf8ff && code < 0xfffe)) ? String.fromCharCode(code) : "\ufffd";
  if (n >= 0x41 && n <= 0x5a) return GREEK[n - 0x41];
  if (n >= 0x61 && n <= 0x7a) return SMALL[n - 0x61];
  return SYMBOL[n] ?? (n >= 0x20 && n < 0x7f ? String.fromCharCode(n) : "\ufffd");
}

/** Text as its font shows it: an m in Symbol is a μ, so that 5 μg isn't read as 5 mg. */
export const withSymbols = (text, font = "") => (KNOWN.test(font) ? text.replace(/[!-~\xa1-\xff\uf020-\uf0ff]/g, (c) => {
  const shown = symbol(c.charCodeAt(0), font);
  return shown === "\ufffd" && c < "\uf000" ? c : shown;
}) : text);

// --- equations -----------------------------------------------------------------------------

export const LEFT_OUT = "[equation left out]";
const PLAIN = ["oMath", "ins", "moveTo", "sdt", "sdtContent", "smartTag", "bookmarkStart", "bookmarkEnd", "proofErr", "commentRangeStart", "commentRangeEnd"];
const PASSED_OVER = ["ctrlPr", "argPr", "del", "moveFrom", "sdtPr", "sdtEndPr"];

/**
 * Reads an equation of fractions and powers, as (3)/(4) and 10^(6). done gets its text, or null for one
 * with anything else in it: without its shape, that could read as another number.
 */
export function equation(take, done) {
  let known = true;
  const unknown = () => {
    known = false;
    return null;
  };

  const words = (add) => ({ text: (more) => {
    take(more);
    // Mathematical letters and digits, such as 𝑥 and 𝟏, are plain ones in another dress.
    add(more.replace(/[\u{1d400}-\u{1d7ff}]/gu, (c) => c.normalize("NFKC")));
  } });
  const mathRun = (add) => ({
    child(name) {
      if (name === "t") return words(add);
      if (name === "rPr") return { child: (name) => { if (["vertAlign", "position", "vanish"].includes(name)) unknown(); } };
      return unknown();
    },
  });

  // A part of the equation, such as what is above a fraction's line.
  const part = (finished) => {
    let text = "", raw = true; // whether text ends in what a run says, which the next run may go on with
    let last = ""; // looking at the end of a long text again and again would take too long
    const join = (more) => {
      text += more;
      last = (last + more.slice(-2)).slice(-2);
    };
    const add = (more) => {
      join(more);
      raw = true;
    };
    const addMade = (more) => {
      if (/[\p{L}\p{N})]$/u.test(last) && (!raw || more.startsWith("("))) join(" ");
      join(more);
      raw = false;
    };
    const pair = (first, second, written) => {
      const read = {};
      return {
        child(name) {
          if (name === first || name === second) return part((text) => (read[name] = text.trim()));
          // Two numbers above each other without a line aren't a fraction.
          return { child: (name, attribute) => { if (name === "type" && attribute("*:val") === "noBar") unknown(); } };
        },
        end() {
          if (!read[first] || !read[second]) return unknown();
          take(8);
          addMade(written(read[first], read[second]));
        },
      };
    };
    return {
      child(name) {
        if (PLAIN.includes(name)) return;
        if (PASSED_OVER.includes(name)) return null;
        if (name === "r") return mathRun((more) => {
          if (!raw && /^[\p{L}\p{N}(]/u.test(more)) join(" ");
          add(more);
        });
        if (name === "f") return pair("num", "den", (a, b) => `(${a})/(${b})`);
        if (name === "sSup") return pair("e", "sup", (a, b) => `${/^[\p{L}\p{N}.,]+$/u.test(a) ? a : `(${a})`}^(${b})`);
        return unknown();
      },
      end: () => finished(text),
    };
  };
  return part((text) => done(known ? text.trim() : null));
}
