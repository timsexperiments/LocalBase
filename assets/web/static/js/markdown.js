// Markdown for model replies, the GitHub-flavoured subset chat models use.
// parse() returns plain objects, and build() makes DOM nodes of them with
// textContent only: raw HTML stays literal text.

const fence = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const rule = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const quote = /^ {0,3}> ?(.*)$/;
const item = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+(.*)|$)/;
const tableSeparator = /^\s*(?:\|\s*)?:?-+:?\s*(?:\|\s*:?-+:?\s*)*(?:\|\s*)?$/;

const blank = (line) => /^\s*$/.test(line);

// A bar behind a backslash is part of a cell.
const cells = (line) =>
  line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.replaceAll("\\|", "|").trim());

function startsBlock(line, next) {
  return fence.test(line) || heading.test(line) || rule.test(line) || quote.test(line) || item.test(line) ||
    (line.includes("|") && next !== undefined && tableSeparator.test(next) && cells(line).length === cells(next).length);
}

// How deep quotes, lists and marks may nest, each a call within a call. What is deeper stays text.
const deepest = 32;

/** Parses markdown into blocks. */
export function parse(text) {
  return blocks(text.replace(/\r\n?/g, "\n").split("\n"), 0);
}

function blocks(lines, depth) {
  if (depth > deepest) return [{ t: "p", c: [{ t: "text", v: lines.join("\n") }] }];
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) {
      i++;
      continue;
    }
    let m;
    if ((m = fence.exec(line))) {
      const marker = m[1];
      const indent = line.length - line.trimStart().length;
      const body = [];
      i++;
      while (i < lines.length && !new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`).test(lines[i])) {
        body.push(lines[i].slice(Math.min(indent, lines[i].length - lines[i].trimStart().length)));
        i++;
      }
      i++; // closing fence (or the end, while a reply is still streaming)
      out.push({ t: "code", lang: m[2] || "", text: body.join("\n") });
      continue;
    }
    if ((m = heading.exec(line))) {
      out.push({ t: "h", level: m[1].length, c: inline(m[2] ?? "") });
      i++;
      continue;
    }
    if (rule.test(line)) {
      out.push({ t: "hr" });
      i++;
      continue;
    }
    if (quote.test(line)) {
      const body = [];
      while (i < lines.length && !blank(lines[i]) && (quote.test(lines[i]) || body.length)) {
        const q = quote.exec(lines[i]);
        if (!q && startsBlock(lines[i], lines[i + 1])) break;
        body.push(q ? q[1] : lines[i]);
        i++;
      }
      out.push({ t: "quote", c: blocks(body, depth + 1) });
      continue;
    }
    if ((m = item.exec(line))) {
      const ordered = /\d/.test(m[2]);
      const list = { t: "list", ordered, start: ordered ? parseInt(m[2], 10) : 1, loose: false, items: [] };
      while (i < lines.length) {
        const im = item.exec(lines[i]);
        if (!im || /\d/.test(im[2]) !== ordered) break;
        const width = im[1].length + im[2].length + Math.max(1, Math.min(4, (im[3] || " ").length - (im[4] || "").length));
        const body = [im[4] || ""];
        i++;
        while (i < lines.length) {
          const l = lines[i];
          if (blank(l)) {
            // A blank line continues the item only if indented content follows.
            if (i + 1 < lines.length && lines[i + 1].length - lines[i + 1].trimStart().length >= width && !blank(lines[i + 1])) {
              list.loose = true; // a blank line between an item's blocks
              body.push("");
              i++;
              continue;
            }
            break;
          }
          const indent = l.length - l.trimStart().length;
          if (indent >= width) body.push(l.slice(width));
          else if (!item.exec(l) && !startsBlock(l, lines[i + 1]) && !blank(body[body.length - 1])) body.push(l.trimStart());
          else break;
          i++;
        }
        list.items.push(blocks(body, depth + 1));
        while (i < lines.length && blank(lines[i]) && i + 1 < lines.length && item.exec(lines[i + 1])) {
          list.loose = true; // a blank line between items
          i++;
        }
      }
      out.push(list);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && tableSeparator.test(lines[i + 1])) {
      const head = cells(line);
      const seps = cells(lines[i + 1]);
      if (head.length === seps.length) {
        const align = seps.map((s) => (s.startsWith(":") && s.endsWith(":") ? "center" : s.endsWith(":") ? "right" : s.startsWith(":") ? "left" : ""));
        const rows = [];
        i += 2;
        while (i < lines.length && !blank(lines[i]) && lines[i].includes("|")) {
          const r = cells(lines[i]);
          rows.push(head.map((_, k) => inline(r[k] ?? "")));
          i++;
        }
        out.push({ t: "table", align, head: head.map((h) => inline(h)), rows });
        continue;
      }
    }
    const para = [line];
    i++;
    while (i < lines.length && !blank(lines[i]) && !startsBlock(lines[i], lines[i + 1])) {
      para.push(lines[i]);
      i++;
    }
    out.push({ t: "p", c: inline(para.join("\n")) });
  }
  return out;
}

const safeHref = (href) => /^(https?:\/\/|mailto:)/i.test(href);

const mark = /[*_~`\\<[]|https?:\/\/| {2,}/g;
const escape = /\\([!-/:-@[-`{-~])/y;
const url = /<((?:https?:\/\/|mailto:)[^\s<>]+)>|https?:\/\/[^\s<>]*[^\s<>.,;:!?'")\]]/y;
const link = /\[((?:[^\[\]\\]|\\.)*)\]\(\s*(?!\s)<?([^\s()<>]*(?:\([^\s()]*\)[^\s()<>]*)*)>?(?:(?:\s+(?!\s)|(?<=\s))"[^"]*")?\s*\)/y;
const br = / {2,}(?=\n)|\\(?=\n)/y;
const ticks = /`+/y;
// Marks around words: how each opens and closes.
const pairs = [
  ["strong", /\*\*(?=\S)/y, /(?<=\S)\*\*/gu],
  ["strong", /__(?=\S)/y, /(?<=\S)__(?![\p{L}\p{N}_])/gu],
  ["em", /\*(?=[^\s*])/y, /(?<=[^\s*])\*(?!\*)/gu],
  ["em", /_(?=[^\s_])/y, /(?<=[^\s_])_(?![\p{L}\p{N}_])/gu],
  ["del", /~~(?=\S)/y, /(?<=\S)~~/gu],
];

/** Parses inline markdown in one pass: the next closing mark of each kind is kept until it is passed. */
export function inline(text, depth = 0) {
  if (depth > deepest) return [{ t: "text", v: text }];
  const out = [];
  let plain = "";
  let i = 0;
  let start = 0; // where the last part ended
  let m;
  const at = (re, from = i) => {
    re.lastIndex = from;
    return (m = re.exec(text));
  };
  const add = (...nodes) => {
    if (plain) out.push({ t: "text", v: plain });
    plain = "";
    out.push(...nodes);
  };
  const closing = {};
  // Both add what begins at i, and return its length or 0 for text. This one adds what is between two marks.
  const between = (t, n, close, from = i + n) => {
    if (!(closing[close] >= from)) closing[close] = at(close, from)?.index ?? Infinity;
    const end = closing[close];
    if (end === Infinity) return 0;
    const v = text.slice(i + n, end);
    add(t === "code" ? { t, v: v.replace(/\n/g, " ").replace(/^ (.*) $/, "$1") } : { t, c: inline(v, depth + 1) });
    return end + n - i;
  };
  const part = () => {
    if (at(br)) add({ t: "br" });
    else if (at(escape)) plain += m[1];
    else if (at(url)) add({ t: "link", href: m[1] ?? m[0], c: [{ t: "text", v: m[1] ?? m[0] }] });
    else if (at(link)) {
      const [all, label, href] = m;
      const c = inline(label, depth + 1);
      add(...(safeHref(href) ? [{ t: "link", href, c }] : c));
      return all.length;
    } else if (at(ticks)) {
      const n = m[0].length;
      return between("code", n, new RegExp("(?<!`)`{" + n + "}(?!`)", "g"));
    } else {
      if (text[i] === "_" && /[\p{L}\p{N}_]$/u.test(text.slice(Math.max(start, i - 2), i))) return 0;
      for (const [t, open, close] of pairs) {
        const n = at(open)?.[0].length;
        const length = n && between(t, n, close, i + n + 1);
        if (length) return length;
      }
      return 0;
    }
    return m[0].length;
  };
  while (at(mark)) {
    // Spaces are passed together. Within other marks a shorter one may begin.
    const n = m[0][0] === " " ? m[0].length : 1;
    plain += text.slice(i, (i = m.index));
    const length = part();
    if (length) start = i += length;
    else plain += text.slice(i, (i += n));
  }
  plain += text.slice(i);
  add();
  return out;
}

// --- DOM ---------------------------------------------------------------------------

function el(tag, className, children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const child of children ?? []) node.append(child);
  return node;
}

function inlineNodes(list) {
  return list.map((n) => {
    if (n.t === "text") return document.createTextNode(n.v);
    // Other parts are named after their element.
    if (n.t !== "link") return el(n.t, "", n.t === "code" ? [n.v] : inlineNodes(n.c ?? []));
    const a = el("a", "", inlineNodes(n.c));
    a.href = n.href;
    a.rel = "noopener noreferrer";
    a.target = "_blank";
    return a;
  });
}

/** Shows a reply in `body`: its markdown, or its plain text if that fails. */
export function showMarkdown(body, text, codeBlock) {
  try {
    for (const node of build(parse(text), codeBlock)) body.append(node);
  } catch (e) {
    console.warn(e);
    body.replaceChildren(Object.assign(el("p", "whitespace-pre-wrap wrap-anywhere"), { textContent: text }));
  }
}

/**
 * Builds DOM for parsed blocks. codeBlock(lang, text) makes a code block's
 * element (the page adds its Copy button).
 */
export function build(list, codeBlock) {
  return list.map((b) => {
    switch (b.t) {
      case "p":
        return el("p", "", inlineNodes(b.c));
      case "h":
        return el(`h${Math.min(6, b.level + 2)}`, "", inlineNodes(b.c)); // replies sit under the page's h1/h2
      case "hr":
        return el("hr");
      case "code":
        return codeBlock(b.lang, b.text);
      case "quote":
        return el("blockquote", "", build(b.c, codeBlock));
      case "list": {
        // Tight lists show their paragraphs inline, as CommonMark renders them.
        const itemNodes = (it) => (!b.loose && it.length >= 1 && it[0].t === "p" ? [...inlineNodes(it[0].c), ...build(it.slice(1), codeBlock)] : build(it, codeBlock));
        const list = el(b.ordered ? "ol" : "ul", "", b.items.map((it) => el("li", "", itemNodes(it))));
        if (b.ordered && b.start !== 1) list.start = b.start;
        return list;
      }
      case "table": {
        const cell = (tag, c, k) => {
          const td = el(tag, "", inlineNodes(c));
          if (b.align[k]) td.style.textAlign = b.align[k];
          return td;
        };
        const table = el("table", "", [
          el("thead", "", [el("tr", "", b.head.map((h, k) => cell("th", h, k)))]),
          el("tbody", "", b.rows.map((r) => el("tr", "", r.map((c, k) => cell("td", c, k))))),
        ]);
        return el("div", "md-table", [table]); // scrolls on its own, never the page
      }
    }
    return document.createTextNode("");
  });
}
