// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What code decides about words a model wrote: whether a quote is in its page, whether a number was read
 * anywhere, and which sources a text may name.
 */
import { plainLine, start, visible } from "../websearch/text.ts"

/** Words of the same text spelled another way are the same: case, accents' form, quotation marks, spacing. */
const LETTERS = /[\p{L}\p{M}\p{N}]/u

/** A text's letters and digits with single spaces between words, and where each was in it. */
export interface Plain {
  readonly text: string
  readonly at: ReadonlyArray<number>
  readonly original: string
}

export const plain = (original: string): Plain => {
  const out: Array<string> = []
  const at: Array<number> = []
  let gap = false
  let i = 0
  for (const c of original) {
    if (LETTERS.test(c)) {
      if (gap && out.length > 0) {
        out.push(" ")
        at.push(i)
      }
      gap = false
      for (const unit of c.normalize("NFKC").toLowerCase().split("")) {
        out.push(unit)
        at.push(i)
      }
    } else gap = true
    i += c.length
  }
  return { text: out.join(""), at, original }
}

export const MAX_QUOTE = 300
/** A model is asked for 40 words. */
const MAX_GIVEN_QUOTE = 1000
/** Fewer letters than this are in every page. */
const FEW_LETTERS = 12
/** Scripts that put no spaces between words, so that a quote may start and end anywhere in them. */
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u

/** Whether a word or number ends before s[i]. "It is 15" isn't in "it is 150". */
const boundary = (s: string, i: number) =>
  i <= 0 || i >= s.length || s[i] === " " || s[i - 1] === " " || UNSPACED.test(s[i]!) || UNSPACED.test(s[i - 1]!)

/** How much a text says: a letter of those scripts is worth two. */
const letters = (s: string) => [...s].reduce((n, c) => n + (UNSPACED.test(c) ? 2 : 1), 0)

/** The page's own words that a quote names, or undefined when the page doesn't have them. */
export const quoted = (page: Plain, quote: string): string | undefined => {
  // A model shortens with dots: the longest piece is still a quote.
  const piece = start(quote.replace(/\s+/g, " "), MAX_GIVEN_QUOTE)
    .split(/\s*(?:…|\.{3,}|\[\.*\])\s*/)
    .map((s) => plain(s).text)
    .reduce((a, b) => (b.length > a.length ? b : a), "")
  if (letters(piece) < FEW_LETTERS) return undefined
  for (let from = page.text.indexOf(piece); from >= 0; from = page.text.indexOf(piece, from + 1)) {
    const end = from + piece.length
    if (!boundary(page.text, from) || !boundary(page.text, end)) continue
    const last = page.at[end - 1]!
    const size = String.fromCodePoint(page.original.codePointAt(last)!).length
    return plainLine(page.original.slice(page.at[from]!, last + size), MAX_QUOTE)
  }
  return undefined
}

/** Digits in threes after the first, which is never 0, or as they stand. Then what comes after the point or comma. */
const NUMBER = /((?!0)\p{Nd}{1,3}(?:[.,'’\u00a0\u202f ]\p{Nd}{3}(?!\p{Nd}))+|\p{Nd}+)(?:[.,](\p{Nd}+))?/gu

/** Without the zeros that end its decimals. In one pass: a page can hold a number as long as itself. */
const shortest = (whole: string, decimals: string): string => {
  let end = decimals.length
  while (decimals[end - 1] === "0") end--
  const n = whole.replace(/[.,'’\u00a0\u202f ]/g, "").replace(/^0+(?=\p{Nd})/u, "")
  return end === 0 ? n : `${n}.${decimals.slice(0, end)}`
}

/** What makes a digit a figure that somebody measured, and not a count of the writer's own. */
const MONEY =
  /(?:[$€£¥₹₩]|\b(?:USD|EUR|GBP|CHF|JPY|SEK|NOK|DKK|INR|AUD|CAD|NZD|PLN|BRL|ZAR|CNY|RMB|Rs\.?|R|kr\.?|US\$))\s?$/
const UNIT = new RegExp(
  String.raw`^[\s\u00a0-]?(?:[%‰°$€£¥₹]|[万億亿兆割円元年]|(?:${[
    "per ?cent(?:age)?|prozent(?:punkten?)?|procent(?:punt(?:en)?)?|pour cent|por ciento",
    "USD|EUR|GBP|CHF|SEK|NOK|DKK|kr|dollars?|euros?|pounds?",
    "thousand|million(?:en|es|s)?|mln|mio|billion(?:en|es|s)?|bn|trillion|miljoen|miljard|milliarden?|milliards?|millones",
    // Compatibility forms are resolved by now: m² is m2, and the micro sign a mu.
    "[kmμ]?g|[kcmμn]?m[23]?|km/h|mph|[cm]?l|[kMGT]?Wh?|[kMG]?Hz|[kMGT]B|[kM]?J|k?cal|[kM]?Pa|bar|m?mol|lbs?|oz",
    "(?:kilo|centi|milli)?(?:met(?:er|re)s?|gram(?:me)?s?)|kilos?|lit(?:er|re)s?|ton(?:ne)?s?|miles?|feet|foot|ft|inch(?:es)?",
    "degrees?|grad celsius|graden|degrés?|grados?",
    "h|min|hours?|minutes?|seconds?|days?|weeks?|months?|years?",
    "stunden?|minuten?|sekunden?|tagen?|wochen?|monate?n?|jahre?n?",
    "uur|uren|seconden?|dag(?:en)?|week|weken|maand(?:en)?|jaar|jaren",
    "heures?|secondes?|jours?|semaines?|mois|ans|années?",
    "horas?|minutos?|segundos?|días?|semanas?|mes(?:es)?|años?"
  ].join("|")})(?![\p{L}\p{Nd}]))`,
  "iu"
)

/** Units that are only units right after the number, as in 3pm, 10k and 2x. */
const ATTACHED = /^(?:am|pm|[kxpcf])(?![\p{L}\p{Nd}])/iu

/** Letters of scripts that put spaces between words. In others a number stands right beside any word. */
const LETTER = String.raw`\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}`
/** Letters with digits after them, as in COP31, H5N1 and GPT-4. */
const NAME = new RegExp(
  String.raw`(?<![${LETTER}\p{M}\p{Nd}])([${LETTER}][${LETTER}\p{M}]{0,19})([-‐]?)(\p{Nd}[${LETTER}\p{M}\p{Nd}]*(?:\.\p{Nd}+)?)`,
  "gu"
)
/** One digit with a capital, as in 3D and 5G. */
const SHORT_NAME = new RegExp(String.raw`(?<![${LETTER}\p{M}\p{Nd}.,$€£¥-])(\p{Nd}) ?([DG])(?![${LETTER}\p{Nd}])`, "gu")
/** What stands before a number without making it a name: currencies, and the x of a multiple. */
const NO_NAME = /^(?:USD|EUR|GBP|CHF|JPY|SEK|NOK|DKK|INR|AUD|CAD|NZD|PLN|BRL|ZAR|CNY|RMB|Rs?|kr|x)$/i
const BEFORE_HYPHEN = /^(?:mid|pre|post|early|late|non|sub|since|until)$/i
/** Units and gases that end in a digit say nothing that a source must have. M3 in capitals is a name. */
const UNIT_NAME = /^(?:[kcdmμn]?m|ft|in)[23]$/
const GAS = /^(?:[a-z]{0,2}co2(?:e|eq)?|ch4|n2o|no2|so2|h2o)$/i
const YEAR = /^(?:19|20)\d\d$/
/** The word right before a number, as in Windows 11. */
const BEFORE = new RegExp(String.raw`(?<![${LETTER}\p{M}\p{Nd}])([${LETTER}][${LETTER}\p{M}]{1,19})[ -]$`, "u")
/** Words that have a capital only for where they stand, or as a month or day, so "The 27" and "May 20" are no names. */
const COMMON = new Set(
  [
    // English
    "the an all any both each every no some these those this that and or but if than then when while where which who what how",
    "about above across after against among around as at before behind below between beyond by down during for from in inside into",
    "near of off on onto out outside over per since through till to toward towards under until up upon via with within without",
    "almost nearly only just roughly approximately another more most less least fewer",
    "is are was were be been am do does did has have had can could may might must shall should will would",
    "get gets got give gives gave go goes went make makes made take takes took let lets say says said see sees saw",
    "january february march april june july august september october november december",
    "jan feb mar apr jun jul aug sep sept oct nov dec",
    "monday tuesday wednesday thursday friday saturday sunday",
    // German
    "der die das den dem des ein eine einen einem einer eines alle diese dieser dieses und oder aber wenn als wie wer was wo",
    "ab an am auf aus bei beim bis durch für gegen hinter im ins mit nach neben ohne seit über um unter vom von vor während zu zum zur zwischen",
    "etwa fast rund nur mehr weniger ist sind war waren sein hat haben hatte hatten wird werden wurde wurden kann können konnte konnten",
    "muss müssen soll sollen sollte will wollen gibt gab geht ging macht machte",
    "januar februar märz mai juni juli oktober dezember mär okt dez",
    "montag dienstag mittwoch donnerstag freitag samstag sonnabend sonntag",
    // Dutch
    "de het een deze dit dat die en of maar als dan wat wie waar hoe",
    "aan achter bij binnen boven buiten door langs met na naar naast onder op over rond sinds te tegen tijdens tot tussen uit van vanaf voor zonder",
    "ongeveer bijna slechts meer minder zijn heeft hebben had hadden wordt worden werd werden kan kunnen kon konden moet moeten zal zullen zou zouden",
    "ga gaat gaan ging geeft gaf maakt maakte doet deed",
    "januari februari maart mei juni juli augustus oktober mrt",
    "maandag dinsdag woensdag donderdag vrijdag zaterdag zondag",
    // French
    "le la les un une des du ce cet cette ces et ou mais si que qui quand où comment",
    "à après au aux avant avec chez contre dans de depuis derrière dès devant en entre hors jusque malgré par parmi pendant pour sans sauf selon sous sur vers",
    "environ presque seulement plus moins est sont était étaient été être ont avait avaient avoir sera seront peut peuvent doit doivent fait font va vont",
    "janvier février mars avril mai juin juillet août septembre octobre novembre décembre janv févr juil déc",
    "lundi mardi mercredi jeudi vendredi samedi dimanche",
    // Spanish
    "el la los las un una unos unas este esta estos estas ese esa esos esas pero si que quien cuando donde cómo como qué",
    "al ante bajo con contra de del desde durante en entre hacia hasta mediante para por según sin sobre tras",
    "casi unos más menos es son era eran fue fueron ser está están ha han había habían hay hubo puede pueden debe deben hace hizo va van",
    "enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre ene abr ago dic",
    "lunes martes miércoles jueves viernes sábado domingo"
  ]
    .join(" ")
    .split(" ")
)
/** Stands for a digit that is no number of its own. */
const MASK = "\ue002"

interface Figure {
  /** The number as it is compared, or a name's digits with what follows them. */
  readonly n: string
  /** Whether the digits are joined to letters, as in COP31. */
  readonly name: boolean
  /** One digit that counts something, with no unit or currency. */
  readonly bare: boolean
  /** The letters before the digits, or the word before a number that has no unit: "cop" for COP31 and for COP 31. */
  readonly stem?: string
  /** Whether that word has a capital of its own, as Windows has and "The" hasn't. */
  readonly capital?: boolean
  readonly year?: boolean
  /** Whether the letters are an ordinary word, as in Over-65s. */
  readonly ordinary?: boolean
}

const figuresIn = (given: string): Array<Figure> => {
  const found: Array<Figure & { readonly at: number }> = []
  const s = given
    .normalize("NFKC")
    .replace(NAME, (all: string, word: string, hyphen: string, rest: string, at: number) => {
      if (NO_NAME.test(word) || YEAR.test(rest)) return all
      if (hyphen !== "" && (!/\p{Lu}/u.test(word) || BEFORE_HYPHEN.test(word))) return all
      const n = rest.toLowerCase().replace(/(?<=\p{Nd})s$/u, "")
      // A unit still makes a figure of what stands before it, as in 8 m2.
      if (!UNIT_NAME.test(word + rest) && !GAS.test(word + rest)) {
        const ordinary = hyphen !== "" && /^\p{L}\p{Ll}+$/u.test(word)
        found.push({ n, name: true, bare: false, stem: word.toLowerCase(), ordinary, at })
      }
      return all.replace(/\p{Nd}/gu, MASK)
    })
    .replace(SHORT_NAME, (all: string, digit: string, letter: string, at: number) => {
      found.push({ n: digit, name: true, bare: false, stem: "-" + letter.toLowerCase(), at })
      return MASK + " ".repeat(all.length - 1)
    })
  for (const m of s.matchAll(NUMBER)) {
    const n = shortest(m[1]!, m[2] ?? "")
    const end = m.index + m[0].length
    const before = s.slice(Math.max(0, m.index - 22), m.index)
    const after = s.slice(end, end + 20)
    const measured = MONEY.test(before.slice(-5)) || UNIT.test(after) || ATTACHED.test(after)
    // "A 12% rise" isn't the A12, and "COP 31 million" isn't COP31.
    const word = measured ? undefined : BEFORE.exec(before)?.[1]
    const stem = word?.toLowerCase()
    found.push({
      n,
      name: false,
      bare: n.length < 2 && !measured,
      year: !measured && YEAR.test(n),
      at: m.index,
      ...(word === undefined || stem === undefined ? {} : { stem, capital: /\p{Lu}/u.test(word) && !COMMON.has(stem) })
    })
  }
  return found.sort((a, b) => a.at - b.at)
}

/** A name with its number, one way for COP31, COP-31 and COP 31. */
const keyOf = ({ stem, n }: Figure) => `${stem} ${n}`

/** Whether a figure or name is among those known. */
const has = (known: ReadonlySet<string>, f: Figure) =>
  f.name
    ? known.has(keyOf(f)) || (f.ordinary === true && known.has(f.n))
    : known.has(f.n) || (f.capital === true && known.has(keyOf(f)))

/**
 * The numbers in a text, each without what groups its digits. "1,200" and "1.200" are both 1200, and a number written
 * with a point or a comma is the same number.
 */
export const numbersIn = (s: string): Array<string> => figuresIn(s).flatMap((f) => (f.name ? [] : [f.n]))

/** The names with digits in a text, as "cop 31", and every other word with the number after it. */
export const namesIn = (s: string): Array<string> =>
  figuresIn(s).flatMap((f) => (f.stem === undefined ? [] : [keyOf(f)]))

/** Whether those known have one that fits and that the text doesn't say: COP30, where it says only COP31. */
const another = (known: ReadonlySet<string>, said: ReadonlyArray<Figure>, fits: (k: string) => boolean) =>
  [...known].some((k) => fits(k) && !said.some((f) => f.n === k || keyOf(f) === k))
const anotherName = (known: ReadonlySet<string>, said: ReadonlyArray<Figure>, { stem }: Figure) =>
  another(known, said, (k) => k.startsWith(stem + " "))

/** Small numbers as words, in some languages: a model writes "three percent" as 3%. */
const SMALL = [
  "zero null nul zéro cero",
  "one ein eine einem einen einer eines een één un une uno una",
  "two zwei twee deux dos",
  "three drei drie trois tres",
  "four vier quatre cuatro",
  "five fünf vijf cinq cinco",
  "six sechs zes seis",
  "seven sieben zeven sept siete",
  "eight acht huit ocho",
  "nine neun negen neuf nueve"
].flatMap((words, n) => words.split(" ").map((w) => [w, String(n)] as const))
const SPOKEN = new Map<string, string>(SMALL)
const HAN = "〇一二三四五六七八九"
/** One Han numeral that isn't part of a longer number. */
const HAN_ALONE =
  /(?<![〇零一二三四五六七八九两兩十百千万萬億亿])[零两兩〇一二三四五六七八九](?![〇零一二三四五六七八九两兩十百千])/gu
const fromHan = (c: string) => String(c === "零" ? 0 : c === "两" || c === "兩" ? 2 : HAN.indexOf(c))

/** The numbers that texts give somebody who reads them, also as words. */
export const numbersGiven = (s: string): Array<string> => [
  ...numbersIn(s),
  ...namesIn(s),
  ...plain(s)
    .text.split(" ")
    .flatMap((w) => SPOKEN.get(w) ?? []),
  ...[...s.matchAll(HAN_ALONE)].map(([c]) => fromHan(c))
]

/** Figures that no source needs to have. */
export interface Asked {
  /** Those of the question. */
  readonly question: ReadonlySet<string>
  /** This one and the last: around New Year a model means either. */
  readonly years: ReadonlySet<string>
}

/**
 * Whether the figures of a sentence may stand beside what it cites. Code can't tell a condition of the question's
 * that is said again ("for a home of 90 m²") from a finding, so such a figure needs another that the sources have.
 * A name with digits is no finding, and only has to be one that the sources or the question use.
 * A sentence with no source to cite may say the question's.
 */
const borneOut = (s: string, known: ReadonlySet<string>, cites: boolean, { question, years }: Asked): boolean => {
  const all = figuresIn(s).filter(({ bare }) => !bare)
  const ours = (f: Figure) => question.has(keyOf(f)) && !anotherName(known, all, f)
  const figures = all.filter(({ name }) => !name)
  const rest = figures.filter((f) => !has(known, f) && !years.has(f.n))
  return (
    all.every((f) => !f.name || has(known, f) || ours(f)) &&
    rest.every(({ n }) => question.has(n)) &&
    (rest.length === 0 || !cites || figures.some((f) => has(known, f)))
  )
}

/** Whether each figure and name of a text is among those known. One digit alone is as often a count of the model's own. */
export const numbersKnown = (s: string, known: ReadonlySet<string>): boolean =>
  figuresIn(s).every((f) => f.bare || has(known, f))

/**
 * Whether the figures of a claim are those of its quote and its page's title and date. Beside them it may say a name
 * or a year of the question's, since a quote often leaves out what it is about. It may not when the quote or title
 * has that name with another number, or another year, and the claim doesn't say so: then it may have swapped them.
 * The same goes for a page that only has the name with another number.
 */
export const claimFits = (
  claim: string,
  from: {
    readonly quote: string
    readonly title: string
    readonly date: string
    readonly question: string
    /** The numbers and names anywhere in the page. */
    readonly page: ReadonlySet<string>
  }
): boolean => {
  const own = new Set(numbersGiven(`${from.title}\n${from.quote}`))
  const known = new Set([...own, ...numbersGiven(from.date)])
  const said = figuresIn(claim)
  const asked = figuresIn(from.question)
  const askedFor = (f: Figure) => {
    if (f.year === true)
      return from.page.has(f.n) && asked.some((q) => q.year && q.n === f.n) && !another(own, said, (k) => YEAR.test(k))
    if (
      f.stem === undefined ||
      !asked.some((q) => keyOf(q) === keyOf(f) && (f.name || (f.capital && (q.capital || q.name))))
    )
      return false
    return !anotherName(own, said, f) && (from.page.has(keyOf(f)) || !anotherName(from.page, said, f))
  }
  return said.every((f) => f.bare || has(known, f) || askedFor(f))
}

const URLS = /(?:https?:\/\/|mailto:|\bwww\.)[^\s)\]>]+/gi

/** Applies f until it changes nothing: what it takes out of a text may bring together what it looks for. */
const settled = (s: string, f: (s: string) => string): string => {
  for (let last = ""; last !== s;) {
    last = s
    s = f(s)
  }
  return s
}

const SAYS = String.raw`(?:sources?|notes?|refs?|quellen?|bron(?:nen)?)`
/** Source numbers in the ways models write them: [1, 2], [1-3], [1 and 2], [^1], 【3†source】 or (source: 4). */
const CITED = new RegExp(
  String.raw`[[(【]\s?(?:\^|${SAYS}\s?:?\s?)?(#?\d{1,4}(?:\s?(?:[,;、&–-]|and|und|en|et|y)\s?(?:${SAYS}\s?)?[#^]?\d{1,4}){0,20})(?:†[^[\]【】()]{0,60})?\s?[\])】]`,
  "gi"
)
/** A plain (3) stays what it is. */
const cites = (s: string) => !s.startsWith("(") || new RegExp(SAYS, "i").test(s)
const BRACKETS = /[[\]【】]/g
const MOST_IN_RANGE = 10

/** The numbers of a citation. "1-3" is three of them. */
const numbersCited = (list: string): Array<number> => [
  ...new Set(
    [...list.matchAll(/(\d+)(?:\s?[–-]\s?(\d+))?/g)].flatMap(([, a, b]) => {
      const from = Number(a)
      const to = b === undefined ? from : Number(b)
      if (to < from || to - from > MOST_IN_RANGE) return [from, to]
      return Array.from({ length: to - from + 1 }, (_, i) => from + i)
    })
  )
]
const isYear = (n: number) => n >= 1900 && n <= 2100

/** More than any claim has, and little enough to look through again and again. */
const MAX_GIVEN = 4000

/** Without addresses, pictures, markup and source numbers. Markup goes first, as it can hide a source number. */
const unmarked = (s: string) =>
  settled(s, (t) =>
    t
      .replace(/!\[/g, "[")
      .replace(/\]\([^)]*\)/g, "]")
      .replace(URLS, "")
      .replace(/[`*_#|<>]+/g, " ")
      .replace(/\s+/g, " ")
      .replace(/ ([.,;!?])/g, "$1")
      .replace(CITED, (all) => (cites(all) ? " " : all))
      .replace(/\[[\d\s,;]*\]/g, " ")
  )

/** One line that may be shown and handed on: no address, picture, markup or source number, whoever wrote it. */
export const claimLine = (s: string, max: number): string =>
  // A bracket left over can hide one too, as in "(source ]1[)".
  plainLine(unmarked(unmarked(start(visible(s), MAX_GIVEN)).replace(BRACKETS, " ")), max)

/** Stand for the brackets of a source number that may stay. */
const [OPEN, CLOSE] = ["\ue000", "\ue001"]

/** Source numbers one after another as [1][2], and no other square brackets. */
const cited = (s: string, allowed: ReadonlySet<number>) =>
  s
    .replace(CITED, (all: string, list: string) => {
      if (!cites(all)) return all
      const given = numbersCited(list)
      const ns = given.filter((n) => allowed.has(n))
      if (ns.length === 0) return given.every(isYear) ? ` ${list} ` : " "
      return ns.map((n) => OPEN + n + CLOSE).join("")
    })
    .replace(BRACKETS, " ")
    .replaceAll(OPEN, "[")
    .replaceAll(CLOSE, "]")

/** The source numbers a text names, in its order. */
export const citations = (s: string): Array<number> => [
  ...new Set([...s.matchAll(/\[(\d{1,4})\]/g)].map(([, n]) => Number(n)))
]

/** Several times what a request for a part of a report may answer. */
const MAX_TEXT = 12_000

/**
 * Where a sentence ends: not after "3." or an initial, as in "N.V. Name". Chinese and Japanese ones have no
 * space after them.
 */
const SENTENCE =
  /(?<!(?:^|[\s.(])\p{Lu}\.)(?<=[^\s\d.][.!?。！？]["”’)]?(?:\s?\[\d{1,4}\]){0,12})\s+(?=[^\s[a-z])|(?<=[。！？][”’」』）]?(?:\s?\[\d{1,4}\]){0,12})(?=[^\s[。！？”’」』）])/gu

interface Sentence {
  readonly at: number
  readonly text: string
  /** The space after it. */
  readonly gap: string
}

const split = (line: string): Array<Sentence> => {
  const out: Array<Sentence> = []
  let at = 0
  for (const m of line.matchAll(SENTENCE)) {
    out.push({ at, text: line.slice(at, m.index), gap: m[0] })
    at = m.index + m[0].length
  }
  return [...out, { at, text: line.slice(at), gap: "" }]
}

/**
 * A model's paragraph as it may stand in a report: no address or picture, only source numbers it was given,
 * and no sentence with a figure that isn't in what it cites. One that cites nothing is held to what the rest
 * of its line cites. known gives the figures of some sources.
 */
export const checkedText = (
  s: string,
  allowed: ReadonlySet<number>,
  known: (sources: ReadonlyArray<number>) => ReadonlySet<string>,
  asked: Asked = { question: new Set(), years: new Set() }
): string =>
  settled(
    start(visible(s), MAX_TEXT)
      .replace(/[\ue000\ue001]/g, "")
      .replace(/(\S)[^\S\n]+/g, "$1 "),
    (t) =>
      t
        .replace(/<[^>]{0,200}>/g, "")
        .replace(/!\[[^\]]{0,300}\](?:\([^)]{0,2000}\))?/g, "")
        .replace(/^ {0,3}\[[^\]\n]{1,300}\]:.*$/gm, "")
        .replace(/\]\([^)]{0,2000}\)/g, "]")
        .replace(URLS, "")
  )
    .split("\n")
    .map((line) => {
      const [, mark = "", rest = ""] = /^(\s*(?:[-*+] |\d+[.)] |> |#{1,6} )?)(.*)$/.exec(line)!
      const whole = cited(rest, allowed)
        .replace(/ {2,}/g, " ")
        .replace(/ ([.,;!?])/g, "$1")
      const kept = split(whole)
        .filter(({ text }) => {
          const own = citations(text)
          const from = own.length > 0 ? own : citations(whole)
          return borneOut(text.replace(/\[\d+\]/g, " "), known(from), from.length > 0, asked)
        })
        .map(({ text, gap }) => text + gap)
        .join("")
        .replace(/\s+((?:\[\d+\])+)/g, " $1")
        .trimEnd()
      return kept === "" ? (rest.trim() === "" ? line.trim() : undefined) : mark + kept
    })
    .filter((line) => line !== undefined)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

/** A text's sentences, each with where it starts, so that some can be put right in place. */
export const sentences = (s: string): Array<{ readonly at: number; readonly text: string }> => {
  let from = 0
  return s.split("\n").flatMap((line) => {
    const start = from
    from += line.length + 1
    return split(line).flatMap(({ at, text }) => (text.trim() === "" ? [] : { at: start + at, text }))
  })
}
