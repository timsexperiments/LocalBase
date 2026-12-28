// What a chat tells the transcription model, so dictation gets its names right. Loaded when dictation starts.

// Common words that start a sentence, so their capital says nothing.
const STARTERS = new Set(("a about after all also an and any are as at be because before but by can check could did do does don't each " +
  "either every first for from give good got has have he hello her here hey hi his how however i i'd i'll i'm i've if in instead is it it's its " +
  "just keep last let let's look make many maybe me more most my next no not note nothing now of ok okay on once one only or our out please " +
  "put second see she should since so some sorry sure tell thank thanks that that's the their them then there there's these they third this " +
  "those three to too try two under until up us use using very was we we're well were what what's when where whether which while who why will " +
  "with without would yes yet you you're your").split(" "));
const MAX_TERMS_PER_TEXT = 20;
/** Whisper reads the last 224 tokens of its context. A character of a rare word takes about 0.4. */
const CONTEXT_TOKENS = 200;
const tokensOf = (term) => 1 + [...term].reduce((sum, c) => sum + (c < "\x80" ? 0.4 : 1), 0);

const isCodeTerm = (word) => /\p{Ll}\p{Lu}|^\p{Lu}[\p{Lu}\p{N}]+$|_|\p{L}\.\p{L}|\p{L}-?\p{N}|\p{N}\p{L}/u.test(word);
/** Keys and hashes switch between letters and digits all the time. */
const isRandom = (word) => word.split(/[^\p{L}\p{N}]+/u).some((run) => (run.match(/\p{L}(?=\p{N})|\p{N}(?=\p{L})/gu)?.length ?? 0) > 2);

/** The names and code terms in a text, in order. `lowercase` holds the words seen without a capital. */
function termsIn(text, lowercase) {
  const terms = [];
  for (const [, code, word] of text.matchAll(/`([\p{L}\p{N}_.-]+)`|([\p{L}\p{N}][\p{L}\p{N}_.'’-]*)/gu)) {
    const term = (code ?? word).replace(/['’]s$|[.'’-]+$/u, "");
    if (term.length < 2 || term.length > 30 || !/\p{L}/u.test(term) || isRandom(term)) continue;
    const plain = term.toLowerCase().replace("’", "'");
    const isName = /^\p{Lu}\p{Ll}/u.test(term) && !lowercase.has(plain);
    if (!STARTERS.has(plain) && (code || isName || isCodeTerm(term))) terms.push(term);
  }
  return [...new Set(terms.reverse())].slice(0, MAX_TERMS_PER_TEXT).reverse();
}

/**
 * The names and unusual words of a conversation, for Whisper to spell what it hears. The texts go from
 * oldest to newest, and the newest words come last. Only a list of words is safe to send: Whisper takes
 * over the language of a sentence, and may repeat it as if it had been said.
 */
export function dictationContext(texts) {
  const readable = texts.map((text) => text.replace(/```[^]*?(?:```|$)/g, " ").replace(/\S+(?::\/\/|@)\S+/g, " "));
  const all = readable.join("\n");
  // Without capital letters names can't be told apart, and Latin words would mislead Whisper.
  if ((all.match(/\p{Lo}/gu)?.length ?? 0) > (all.match(/\p{Lu}|\p{Ll}/gu)?.length ?? 0)) return "";
  const lowercase = new Set(all.match(/(?<![\p{L}\p{N}_.'’-])\p{Ll}[\p{L}'’-]*/gu) ?? []);
  const newestFirst = new Set(readable.flatMap((text) => termsIn(text, lowercase)).reverse());
  const kept = [];
  let tokens = 0;
  for (const term of newestFirst) {
    tokens += tokensOf(term);
    if (tokens > CONTEXT_TOKENS) break;
    kept.push(term);
  }
  return kept.length ? `${kept.reverse().join(", ")}.` : "";
}
