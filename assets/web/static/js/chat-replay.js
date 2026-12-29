// Replays a reply that went on without its page, from the start into its message. Loaded when one is found.
import { interruptReply } from "./chat-core.js";
import { isFurther } from "./chat-store.js";
import { streamText } from "./chat-stream.js";

/**
 * Earlier tool rounds of the reply are not replayed. If that brings nothing new, the message is as it was, and
 * `work` lets go of it, as it didn't end now. `begun` is called once the message is ready to fill, and `changed`
 * whenever it has more. Resolves to {ended, cut, said, error}: the run's end, why the reply ran out, what became of
 * it in words, and what to show for a failure.
 */
export async function replay({ run, runs, work, begun, changed }) {
  const { answer, controller: { signal } } = work;
  const { text, reasoning, web, interrupted, cut, at } = answer;
  const before = { text, reasoning, web, interrupted, cut, at };
  const putBack = () => {
    Object.assign(answer, before);
    delete work.answer;
  };
  const [words, thoughts] = run.place.had ?? [0, 0];
  Object.assign(answer, { text: text.slice(0, words), reasoning: reasoning?.slice(0, thoughts) || undefined, pending: true, pendingText: "Reconnecting…" });
  for (const key of ["cut", "interrupted", "at"]) delete answer[key];
  begun();
  let ended, ranOut;
  try {
    const response = await runs.response({ id: run.id, after: "", signal, onEnd: (last) => (ended = last) });
    const calls = await streamText(response, (t) => {
      answer.text += t;
      changed();
    }, (t) => {
      answer.reasoning = (answer.reasoning ?? "") + t;
      changed();
    }, (why) => (ranOut = why === "length" ? "room" : undefined));
    // It was about to use a tool, and what follows was never asked for.
    if (calls.length && !ranOut) answer.interrupted = true;
    if (text.length > answer.text.length && text.startsWith(answer.text)) putBack();
    return { ended, cut: ranOut, said: "Reply finished" };
  } catch (error) {
    const removed = error.status === 404; // another tab has got it, and what that keeps comes here
    const isNew = isFurther(answer, before);
    if (!isNew) Object.assign(answer, { text, reasoning });
    if (signal.aborted) {
      Object.assign(answer, interruptReply(answer, "Stopped"));
      return { ended, said: "Stopped" };
    }
    if (!isNew && (at || removed)) putBack();
    else answer.interrupted = true;
    return { ended, error: removed ? undefined : error };
  } finally {
    delete answer.pending;
    delete answer.pendingText;
  }
}
