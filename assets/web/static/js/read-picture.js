// Has a chat model that sees write out the words in a picture of a page. chat-files.js loads this for a
// PDF with scanned pages.
import { overflowContext } from "./chat-context.js";
import { streamText } from "./chat-core.js";
import { api, jsonRequest } from "./tools.js";

const ASK = "Write out all the text in this picture of a page, exactly as it stands and in its order. Write plain text, and a table as a Markdown table. Use no HTML. Where you can’t make something out, write [unreadable]. Add nothing of your own. If there is no text, write only: NO TEXT";
const TOKENS = 2000; // a page packed with small print has about 1,500

const dataUrl = (jpeg) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(new Blob([jpeg], { type: "image/jpeg" }));
});

/** Gives { text, partial }: partial when the model was stopped before the end of the page. */
export async function readPicture(model, jpeg, signal) {
  let text = "", pieces = 0;
  const response = await api("/v1/chat/completions", jsonRequest({
    model,
    stream: true,
    temperature: 0,
    max_tokens: TOKENS,
    chat_template_kwargs: { enable_thinking: false },
    messages: [{ role: "user", content: [{ type: "text", text: ASK }, { type: "image_url", image_url: { url: await dataUrl(jpeg) } }] }],
  }, signal)).catch((e) => {
    if (!overflowContext(e.message)) throw e;
    throw new Error("A scanned page doesn’t fit in what this model can take in at once. Whoever runs LocalBase can raise the context limit, or let the model answer one request at a time.");
  });
  await streamText(response, (piece) => {
    text += piece;
    pieces++;
  });
  text = text.trim().replace(/^```\w*\n([^]*?)\n?(```)?$/, "$1").trim(); // some models put it in a code block
  return { text: /^\W*no text\W*$/i.test(text) ? "" : text, partial: pieces >= TOKENS - 1 };
}
