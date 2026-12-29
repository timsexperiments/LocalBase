// What a reply says of the tools its model wanted but didn't get. A call written as text is never run: a note
// says what the model tried and why nothing happened, and offers what would help. Loaded with a chat's first
// message, or when one holds such a call.
import { partsOf } from "./chat-markup.js";
import { blockOf, button, focusLog, keyed, legible, make, rowNode } from "./chat-steps.js";
import { thinks } from "./chat-context.js";
import { defaultSearch } from "./chat-store.js";
import { canMake } from "./chat-tools.js";
import { otherModel, unavailable } from "./chat-web.js";
import { modelGenerationSettings } from "./tools.js";

export { partsOf, withoutCalls } from "./chat-markup.js";
export { patch } from "./chat-steps.js";

const tries = {
  search: ["search the web", "searched"], page: ["open a web page", "opened"],
  image: ["make a picture", "made", "generate_image"], video: ["make a video", "made", "generate_video"], speech: ["make speech", "made", "synthesize_speech"],
};
const managesModels = () => "managesModels" in document.querySelector("#composer").dataset;

/**
 * What to say of one call: {kind, line, link?, search?}, `search` meaning that turning web search on would help.
 * `page` is what Chat lends: {chat, models, catalog, permissions, web}, `web` being the state the page came with.
 */
export function noteOf({ name, kind }, { chat, models, catalog, permissions, web }, manages) {
  const model = models.find((m) => m.id === chat.model);
  const [verb, done, maker] = tries[kind] ?? [];
  const tried = verb ? `tried to ${verb}` : kind === "code" ? "tried to run code" : name ? `asked for a tool called “${legible(name).slice(0, 60)}”` : "started to ask for a tool";
  const say = (line, more) => ({ kind: { page: "search", image: "image", video: "video", speech: "speech", search: "search" }[kind] ?? "tool", line: `The model ${line}`, ...more });
  if (kind === "code") return say(`${tried}, which Chat doesn’t do.`);
  if (model?.tools === false) return say(`${tried}, but ${model.name} can’t use tools. ${otherModel(models, manages)}`);
  const asText = `${tried}, but wrote the request as text, so nothing was ${done}.`;
  if (kind === "search" || kind === "page") {
    if (web !== "ready") {
      const { text, href, label } = unavailable(web);
      return say(`${tried}. ${text}`, href ? { link: { href, label } } : {});
    }
    return chat.search ? say(asText) : say(`${tried}, but web search is off in this chat.`, { search: true });
  }
  if (maker) return say(!catalog.length || canMake(catalog, permissions, maker) ? asText : `${tried}, but there is no model here that you can use for that.`);
  if (!name) return say(`${tried}, but the request can’t be read, so nothing was done.`);
  return say(chat.own && name.includes("__") ? `${tried}, but wrote the request as text, so it wasn’t used.` : `${tried}, which this chat doesn’t have.`);
}

/** What to say of the calls in a reply, each thing once; or that a search was asked for and there is none. */
function notesOf(m, page) {
  const { calls } = partsOf(m);
  if (!calls.length && !m.web && !m.interrupted && m === page.chat.messages.at(-1) && page.web === "ready" && !page.chat.search && page.models.find((x) => x.id === page.chat.model)?.tools
    && wantsSearch(page.chat.messages.at(-2)?.text ?? "")) return [{ kind: "search", line: "Web search is off in this chat.", search: true }];
  const notes = calls.map((call) => noteOf(call, page, managesModels()));
  return [...new Map(notes.map((n) => [n.line, n])).values()].slice(0, 3);
}
/** The same in words, for who can't see them appear. */
export const said = (m, page) => [cutNote(m, page), ...notesOf(m, page)].map((note) => (note?.line ? ` ${note.line}` : "")).join("");

// Few and plain: a hint that is missing is better than a wrong one. It must be how the message begins.
const politely = "(?:(?:hey|hi|ok|okay|please|now|can you|could you|would you|will you|i want you to|i need you to|i['\u2019]d like you to)[\\s,!]+)*";
const over = "(?= +please\\b| *(?:[.!?,](?:\\s|$)|$))", web = "(?:the +)?(?:web|internet)", words = " +(?:[^\\s.!?]+ +){1,8}";
const asksToSearch = new RegExp(`^${politely}(?:${[
  `(?:search|check|browse) +${web}(?: +for\\b|${over})`, `(?:search|look) +online(?: +for\\b|${over})`, "do +an? +(?:web|internet|online) +search +(?:for|on)\\b",
  `(?:search +for|look +up)${words}(?:online|on +${web})${over}`, `(?:look +(?:it|this|that) +up +online|google +(?:it|this|that))${over}`, "google +for\\b",
].join("|")})`, "i");
/** Whether a message plainly tells the model to search the web. */
export const wantsSearch = (text) => text.length <= 400 && asksToSearch.test(text.trim());

/** How this person's chats search: as new ones do, else as those that search do. Unless all is clear, it asks first. */
export function usualSearch(chats) {
  const modes = new Set(chats.flatMap((c) => c.search ?? []));
  return defaultSearch() ?? (modes.has("auto") && !modes.has("ask") ? "auto" : "ask");
}

/**
 * What to say of a reply that stopped before its end, and what can be done: {line, goOn, plain}, goOn being the
 * label of the button that goes on from it, and `plain` that answering without thinking would help. Undefined
 * for a reply with nothing to say. One that used tools can't go on once what they said is gone: the model would
 * make it up.
 */
export function cutNote(m, { chat, models }) {
  const forgot = !m.rest && (m.web?.steps.length || m.artifacts?.length);
  const goOn = forgot ? undefined : m.text ? "Continue" : m.reasoning ? "Answer now" : undefined;
  if (m.interrupted) return m.text && goOn ? { goOn } : undefined;
  if (!m.cut) return undefined;
  const model = models.find((x) => x.id === chat.model);
  const set = modelGenerationSettings(chat.settings ?? {}, chat.model).llm.max_tokens;
  const why = set ? ` Chat settings allow ${set.toLocaleString("en")} tokens for an answer, thinking included.` : "";
  if (!m.text) return {
    line: `${m.reasoning ? "The model used all its room for thinking, so there is no answer yet." : "The model ran out of room before it wrote an answer."}${why}`,
    goOn, plain: !!m.reasoning && thinks(chat, model) === true,
  };
  if (m.cut === "full") return { line: "This answer ran out of room and stops here. It fills all the model can hold, so it can’t go on. Ask for the rest in parts, or for a shorter answer." };
  return { line: `This answer ran out of room and stops here.${why}`, goOn };
}

/** Adds that to a reply's article. Only the last reply can be gone on with. */
function addCut(body, m, page, again) {
  const note = cutNote(m, page);
  if (!note || (!note.line && !again)) return;
  const box = keyed("cut", make("div", "steps mt-1 mb-2 grid justify-items-start gap-1"));
  if (note.line) box.append(rowNode({ id: "cut", kind: "note", state: "note", line: note.line }));
  const offer = (label, act) => {
    const b = button("btn btn-quiet", label);
    b.addEventListener("click", () => {
      act();
      focusLog();
    });
    return b;
  };
  if (again) box.append(make("div", "flex flex-wrap gap-2",
    ...(note.goOn ? [offer(note.goOn, page.goOn)] : []),
    ...(note.plain ? [offer("Try again without thinking", page.answerPlainly)] : [])));
  body.after(box);
}

/**
 * Adds to a reply's article why it stopped early and what it says of tools it didn't get. `again` tells whether it
 * can be tried again.
 */
export function finish(article, m, page, again) {
  const body = article.querySelector(".reply");
  const { raw, open } = partsOf(m);
  if (m.pending) {
    if (open) body.after(make("div", "steps", rowNode({ id: m, kind: "tool", state: "working", line: "Asking for a tool…" })));
    return;
  }
  addCut(body, m, page, again);
  const notes = notesOf(m, page);
  if (!notes.length) return;
  const box = keyed("note", make("div", "steps mt-1 mb-2 grid justify-items-start gap-1"));
  notes.forEach(({ line, kind }, i) => box.append(rowNode({ id: line, kind, state: "note", line, more: raw.length && !i ? [blockOf("What the model wrote", legible(raw.join("\n\n").slice(0, 8000)))] : [] })));
  for (const { href, label } of notes.flatMap(({ link }) => link ?? []).slice(0, 1)) box.append(Object.assign(make("a", "btn btn-quiet", label), { href }));
  if (again && notes.some(({ search }) => search)) {
    const mode = usualSearch(page.chats);
    const on = button("btn btn-quiet", mode === "ask" ? "Turn on web search, asking me first, and try again" : "Turn on web search and try again");
    on.addEventListener("click", () => {
      page.searchAndRetry(mode);
      focusLog();
    });
    box.append(on);
  }
  body.after(box);
}
