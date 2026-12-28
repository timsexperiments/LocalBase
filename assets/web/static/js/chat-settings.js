// The sheet of a chat's own settings. chat.js loads this the first time it is opened.
import { settingsFields } from "./generation.js";
import { generationTools, modelGenerationSettings, modelName, toolModels } from "./tools.js";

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

/** Opens the sheet for a chat; changed() keeps what was set. */
export function openSettings({ chat, catalog, permissions, changed }) {
  const parts = [];
  const model = catalog.find((m) => m.id === chat.model);
  const setFor = (id) => (settings) => {
    chat.settings = { ...chat.settings, [id]: settings };
    changed();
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
  sheet.querySelector("[data-generation-body]").replaceChildren(...parts);
  sheet.showModal();
}
