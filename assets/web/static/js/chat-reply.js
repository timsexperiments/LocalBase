// What a reply says of the tools its model wanted but didn't get. A call written as text is never run: a note
// says what the model tried and why nothing happened, and offers what would help. Loaded with a chat's first
// message, or when one holds such a call.
import { partsOf } from "./chat-markup.js";
import { blockOf, button, focusLog, keyed, legible, make, rowNode } from "./chat-steps.js";
import { defaultSearch } from "./chat-store.js";
import { canMake } from "./chat-tools.js";
import { otherModel, unavailable } from "./chat-web.js";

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

/** What to say of the calls in a reply, each thing once. */
function notesOf(m, page) {
  const notes = partsOf(m, page.chat.messages).calls.map((call) => noteOf(call, page, managesModels()));
  return [...new Map(notes.map((n) => [n.line, n])).values()].slice(0, 3);
}
/** The same in words, for who can't see them appear. */
export const said = (m, page) => notesOf(m, page).map(({ line }) => ` ${line}`).join("");

const start = "(?:^|[.!?\\n]\\s*)(?:(?:hey|hi|ok|okay|please|now|then|and|so|just|can you|could you|would you|will you|try to|i want you to|i need you to|i['’]d like you to)[\\s,]+)*";
const asksToSearch = new RegExp(`${start}(?:(?:search|browse|check)\\s+(?:on\\s+|through\\s+)?(?:the\\s+)?(?:web|internet)\\b|(?:search|look\\s+up|look|check|find\\s+out)\\b[^.!?\\n]{0,80}\\b(?:online|on\\s+the\\s+(?:web|internet))\\b|google\\s+(?:it|this|that|for)\\b)`, "i");
/** Whether a message plainly tells the model to search the web. */
export const wantsSearch = (text) => text.length <= 400 && asksToSearch.test(text);

/** How this person's chats search: as new ones do, else as the last one that searched did. */
const usualSearch = (chats) => defaultSearch() ?? chats.find((c) => c.search)?.search ?? "auto";

/** Adds to a reply's article what it says of tools it didn't get. `again` tells whether it can be tried again. */
export function finish(article, m, page, again) {
  const body = article.querySelector(".reply");
  const { calls, raw, open } = partsOf(m, page.chat.messages);
  if (m.pending) {
    if (open) body.after(make("div", "steps", rowNode({ id: m, kind: "tool", state: "working", line: "Asking for a tool…" })));
    return;
  }
  const notes = notesOf(m, page);
  if (!calls.length && again && !m.web && !m.interrupted && page.web === "ready" && !page.chat.search && page.models.find((x) => x.id === page.chat.model)?.tools
    && wantsSearch(page.chat.messages.at(-2)?.text ?? "")) notes.push({ kind: "search", line: "Web search is off in this chat.", search: true });
  if (!notes.length) return;
  const box = keyed("note", make("div", "steps mt-1 mb-2 grid justify-items-start gap-1"));
  notes.forEach(({ line, kind }, i) => box.append(rowNode({ id: line, kind, state: "note", line, more: raw.length && !i ? [blockOf("What the model wrote", legible(raw.join("\n\n").slice(0, 8000)))] : [] })));
  for (const { href, label } of notes.flatMap(({ link }) => link ?? []).slice(0, 1)) box.append(Object.assign(make("a", "btn btn-quiet", label), { href }));
  if (again && notes.some(({ search }) => search)) {
    const on = button("btn btn-quiet", "Turn on web search and try again");
    on.addEventListener("click", () => {
      page.searchAndRetry(usualSearch(page.chats));
      focusLog();
    });
    box.append(on);
  }
  body.after(box);
}
