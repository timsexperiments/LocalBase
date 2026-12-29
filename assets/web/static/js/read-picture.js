// Has a chat model that sees write out the words in a picture of a page. chat-files.js loads this for a
// PDF with scanned pages.
import { overflowContext } from "./chat-context.js";
import { streamText } from "./chat-stream.js";
import { api, jsonRequest } from "./tools.js";

const ASK = "Write out all the text in this picture of a page, exactly as it stands and in its order. Write plain text, and a table as a Markdown table. Use no HTML. Where you can’t make something out, write [unreadable]. Add nothing of your own. If there is no text, write only: NO TEXT";
const TOKENS = 2000; // a page packed with small print has about 1,500

const dataUrl = (jpeg) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(new Blob([jpeg], { type: "image/jpeg" }));
});

// A small model can get stuck on a row of marks and repeat it until it is stopped. This much of the same is
// more than a line of dots or an empty table has.
const SAME = 400;
const LONGEST = 1000; // of what is repeated
const stuck = Symbol();

/** The text without the repeats it ends in, or undefined when it doesn't end in that many. A line or more has to be there four times. */
function unstuck(text) {
  if (text.length < SAME) return;
  for (let size = 1; size <= LONGEST; size++) {
    let at = text.length - 1;
    while (at >= size && text[at] === text[at - size]) at--;
    if (text.length - at > Math.max(SAME, 3 * size)) return text.slice(0, at + 1);
  }
}

// Makes llama.cpp avoid repeating what is longer than 30 tokens. Not used at first: it could also change a
// long number or a line that is on the page twice.
const VARIED = { dry_multiplier: 0.5, dry_allowed_length: 30, dry_penalty_last_n: 1024 };

/** Gives { text, partial, none }: partial when the model stopped before the end of the page, none when it saw no text on it. */
export async function readPicture(model, jpeg, signal) {
  const url = await dataUrl(jpeg);
  const first = await write({}, model, url, signal);
  const { text, partial } = first.stuck ? await write(VARIED, model, url, signal) : first;
  const words = text.trim().replace(/^```\w*\n([^]*?)\n?(```)?$/, "$1").trim(); // some models put it in a code block
  const none = /^\W*no text\W*$/i.test(words);
  return { text: none ? "" : words, partial, none };
}

async function write(sampling, model, url, signal) {
  let text = "", ended, read;
  const response = await api("/v1/chat/completions", jsonRequest({
    model,
    stream: true,
    temperature: 0,
    max_tokens: TOKENS,
    chat_template_kwargs: { enable_thinking: false },
    ...sampling,
    messages: [{ role: "user", content: [{ type: "text", text: ASK }, { type: "image_url", image_url: { url } }] }],
  }, signal)).catch((e) => {
    if (!overflowContext(e.message)) throw e;
    throw new Error("A scanned page doesn’t fit in what this model can take in at once. Whoever runs LocalBase can raise the context limit, or let the model answer one request at a time.");
  });
  await streamText(response, (piece) => {
    text += piece;
    read = unstuck(text);
    if (read !== undefined) throw stuck; // which ends the request too
  }, undefined, (why) => (ended = why)).catch((e) => {
    if (e !== stuck) throw e;
    text = read;
  });
  return { text, stuck: read !== undefined, partial: ended !== "stop" };
}
