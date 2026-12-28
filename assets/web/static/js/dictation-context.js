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

const isCodeTerm = (word) => /\p{Ll}\p{Lu}|^\p{Lu}[\p{Lu}\p{N}]+$|_|\p{L}\.\p{L}|\p{L}-?\p{N}|\p{Lu}\.\p{N}|\p{N}\p{L}/u.test(word);
/** How long a run of letters and digits in a name gets, as in "whisper" or "Qwen3". Longer ones with digits are keys. */
const LONGEST_MIXED = 6;
const MODEL_NUMBER = /^\p{Lu}{1,5}\p{N}{1,5}$/u;
/** Longer names with a number. By name, since "Hunter2" looks the same; or a model's size, as in "Mistral7B". */
const NUMBERED_NAME = /^(?:(?:iPhone|iPad|iOS|macOS|Windows|Android|Python)\p{N}{1,3}|\p{Lu}\p{Ll}+\p{N}{1,3}B)$/u;
const KEY_START = /^(?:sk|pk|rk|hf|gh[opusr]|github_pat|glpat|xox[abeprs]|npm|AKIA|ASIA|AIza|eyJ)(?:[-_]|(?<=AKIA|ASIA|AIza|eyJ))/;
/** Passwords, keys and hashes: they mix letters and digits, or upper and lower case, as no name does. */
const isSecret = (word) =>
  KEY_START.test(word) ||
  word.split(/[^\p{L}\p{N}]+/u).some((run) => {
    const switches = run.match(/\p{L}(?=\p{N})|\p{N}(?=\p{L})/gu)?.length ?? 0;
    const cases = run.match(/\p{Ll}(?=\p{Lu})/gu)?.length ?? 0;
    return switches > 2 || cases > 4 || (switches > 0 && run.length > LONGEST_MIXED && !MODEL_NUMBER.test(run) && !NUMBERED_NAME.test(run));
  });
/** A web or mail address, or a piece too long to be a word, such as encoded data. */
const isNoWord = (piece) => piece.length > 200 || piece.includes("://") || piece.indexOf("@") > 0;

/** The names and code terms in a text, in order. `lowercase` holds the words seen without a capital. */
function termsIn(text, lowercase) {
  const terms = [];
  for (const [, code, word] of text.matchAll(/`([\p{L}\p{N}_.-]+)`|([\p{L}\p{N}][\p{L}\p{N}_.'’-]*)/gu)) {
    const term = (code ?? word).replace(/['’]s$|[.'’-]+$/u, "");
    if (term.length < 2 || term.length > 30 || !/\p{L}/u.test(term) || isSecret(term)) continue;
    const plain = term.toLowerCase().replace("’", "'");
    const isName = /^\p{Lu}(?:['’]\p{Lu})?\p{Ll}/u.test(term) && !lowercase.has(plain);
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
  // Every other part is inside a code block.
  const prose = texts.map((text) => text.split("```").filter((_, i) => i % 2 === 0).join(" "));
  const letters = prose.join("\n");
  // Without capital letters names can't be told apart, and Latin words would mislead Whisper.
  if ((letters.match(/\p{Lo}/gu)?.length ?? 0) > (letters.match(/\p{Lu}|\p{Ll}/gu)?.length ?? 0)) return "";
  const readable = prose.map((text) => text.split(/\s+/).filter((piece) => !isNoWord(piece)).join(" "));
  const lowercase = new Set(readable.join("\n").match(/(?<![\p{L}\p{N}_.'’-])\p{Ll}[\p{L}'’-]*/gu) ?? []);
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
