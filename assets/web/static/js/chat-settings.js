// The sheet of a chat's own settings. chat.js loads this the first time it is opened.
import { defaultInstructions, instructionsLimit, keys } from "./chat-store.js";
import { settingsFields } from "./generation.js";
import { generationTools, modelName, toolModels } from "./chat-tools.js";
import { modelGenerationSettings } from "./tools.js";

const sheet = document.querySelector("#generation");
const toolMode = { generate_image: "image", generate_video: "video", synthesize_speech: "tts" };
const modeLabel = { image: "Image", video: "Video", tts: "Speech" };
const toolWords = { generate_image: "make pictures", synthesize_speech: "speak", generate_video: "make videos" };
const list = new Intl.ListFormat("en");

const make = (tag, className, text) => {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
};
const note = (text) => make("p", "text-sm text-muted", text);

sheet.querySelector("[data-close-generation]").addEventListener("click", () => sheet.close());
sheet.addEventListener("click", (e) => {
  if (e.target === sheet) sheet.close();
});

function setDefaultInstructions(text) {
  if (text.trim()) localStorage.setItem(keys().instructions, text);
  else localStorage.removeItem(keys().instructions);
}

function instructions(label, value, placeholder, hint, set) {
  const id = `instructions-${label.length}`;
  const field = make("div", "grid gap-1", "");
  const name = make("label", "field-label", label);
  name.htmlFor = id;
  const text = make("textarea", "input min-h-24", "");
  Object.assign(text, { id, value, placeholder, maxLength: instructionsLimit });
  text.addEventListener("input", () => set(text.value));
  text.setAttribute("aria-describedby", `${id}-hint`);
  const about = note(hint);
  about.id = `${id}-hint`;
  field.append(name, text, about);
  return field;
}

/** Whether this chat can search the web, and where that is changed. */
function webNote(chat) {
  const state = document.querySelector("#composer").dataset.web;
  if (state === "ready") return note(`Web search is ${chat.search ? "on" : "off"} in this chat. The globe beside the message box changes it.`);
  if (state === "denied") return note("Web search isn’t allowed for this account. Whoever manages this LocalBase can allow it.");
  const text = note("Web search isn’t set up on this LocalBase. ");
  if (state === "manage") text.append(Object.assign(make("a", "text-link", "Set it up"), { href: "/app/settings#web-search" }));
  return text;
}

/** Whether this chat uses the person's own tools, and where they are added. */
function ownNote(chat) {
  const state = document.querySelector("#composer").dataset.own;
  if (state === "ready") return [note(`${chat.own ? `${chat.own.length} of your own tools ${chat.own.length === 1 ? "is" : "are"}` : "None of your own tools is"} on in this chat. The wrench beside the message box changes it.`)];
  if (state !== "none") return [];
  const text = note("Chat models can also use tools of your own. ");
  text.append(Object.assign(make("a", "text-link", "Add a tool server"), { href: "/app/tools" }));
  return [text];
}

/** Opens the sheet for a chat; changed(field) keeps what was set. */
export function openSettings({ chat, catalog, permissions, changed }) {
  const own = instructions("Instructions for this chat", chat.instructions ?? "", defaultInstructions() || "For example: answer in short, plain sentences.",
    "Sent with every message of this chat.", (text) => {
      chat.instructions = text.trim() ? text : undefined;
      changed("instructions");
    });
  const forAll = make("details", "reasoning", "");
  forAll.append(make("summary", "", "Instructions for every chat"), instructions("Instructions for every chat", defaultInstructions(), "",
    "Used by each chat that has none of its own. Kept in this browser until you empty it or clear your saved chats.", (text) => {
      try {
        setDefaultInstructions(text);
      } catch {
        forAll.querySelector("p").textContent = "This browser could not keep these instructions.";
      }
      own.querySelector("textarea").placeholder = text;
    }));
  const parts = [own, forAll];
  const model = catalog.find((m) => m.id === chat.model);
  const setFor = (id) => (settings) => {
    chat.settings = { ...chat.settings, [id]: settings };
    changed("settings");
  };
  const fields = (mode, target) => settingsFields(mode, target, modelGenerationSettings(chat.settings ?? {}, target.id), setFor(target.id));
  if (!model) parts.push(note("Choose an installed model to adjust its controls."));
  else {
    const tools = generationTools(catalog, model, permissions);
    parts.push(
      note(tools.length
        ? `In this chat the model can also ${list.format(tools.map((t) => toolWords[t.function.name] ?? t.function.name.replaceAll("_", " ")))}.`
        : "Text only. Making pictures or speech in a chat needs a chat model that can use tools, and a model for each."),
      make("h3", "font-bold", modelName(model)),
      fields("llm", model),
      note("These settings stay with this chat. A blank field uses the model’s own setting."),
    );
    for (const tool of tools) {
      const mode = toolMode[tool.function.name];
      for (const target of toolModels(catalog, tool.function.name)) {
        const details = make("details", "reasoning", "");
        details.append(make("summary", "", `${modelName(target)} · ${modeLabel[mode]}`), fields(mode, target));
        parts.push(details);
      }
    }
  }
  parts.push(webNote(chat), ...ownNote(chat));
  sheet.querySelector("[data-generation-body]").replaceChildren(...parts);
  sheet.showModal();
}
