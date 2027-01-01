// Research in a chat: the plan to look over, how far it is, and the report as an ordinary reply. The gateway does
// the work and goes on without this page, which only asks how it stands. Loaded when a chat has one.
import { interruptReply } from "./chat-core.js";
import { button, focusLog, make, question, rowNode, stepLine } from "./chat-steps.js";
import { sourcesOf } from "./chat-web.js";
import { SessionRequiredError, api, jsonRequest } from "./tools.js";

const ROOT = "/_localbase/research";
const everyMs = 2000;
/** What of the chat the plan gets. The gateway keeps to this too. */
const mostContext = 4000;

const at = (id) => `${ROOT}/${encodeURIComponent(id)}`;
const post = (id, action, body = {}) => api(`${at(id)}/${action}`, jsonRequest(body));
const remove = (id) => api(at(id), { method: "DELETE" });

/** Whether a request failed on its way, so that the same may work in a while. */
const isAway = (e) => !(e instanceof SessionRequiredError) && (!e.status || e.status === 408 || e.status === 429 || e.status >= 500);

/** A step as a reply shows it. Pages lead to the source they became. */
const stepOf = (sources) => ({ kind, text, url, error }) => {
  const source = kind === "page" && sources.find((s) => s.url === url);
  return { kind, text, state: error ? "failed" : "done", ...(error ? { note: error } : {}), ...(source ? { found: [source.n] } : {}) };
};

export const clock = (ms) => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const doing = {
  searching: "Searching the web",
  choosing: "Choosing what to read",
  reading: "Reading pages and taking notes",
  waiting: "The search engines refuse for now. Waiting to try again",
  checking: "Looking for what is missing",
  writing: "Writing the report",
};

/** Waits until it is worth asking again: sooner once the page is shown, and not at all while it is hidden. */
const pause = (signal) => new Promise((resolve, reject) => {
  const done = (how, value) => {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", shown);
    signal.removeEventListener("abort", stop);
    how(value);
  };
  const stop = () => done(reject, signal.reason);
  const shown = () => !document.hidden && done(resolve);
  const timer = setTimeout(() => (document.hidden ? undefined : done(resolve)), everyMs);
  document.addEventListener("visibilitychange", shown);
  signal.addEventListener("abort", stop);
  if (signal.aborted) stop();
});

// --- the card -------------------------------------------------------------------------

/** What a research shows while it goes, in one form that stays the same however often its chat is drawn. */
function cardOf({ id, stop, look }) {
  const card = make("form", "card mb-2 grid gap-3 px-4 py-3");
  card.dataset.research = "";
  card.addEventListener("submit", (e) => e.preventDefault());
  const problem = make("p", "text-sm font-semibold text-danger empty:hidden");
  problem.setAttribute("role", "alert");
  let phase, tick, busy, away, wanted; // wanted: a Stop the gateway doesn't have yet
  const sayState = () => {
    problem.textContent = wanted ? "It stops as soon as LocalBase answers." : away ? "LocalBase can’t be reached. Trying again…" : "";
  };

  /** Sends what a button says, once. The buttons aren't disabled meanwhile: the one with the focus would lose it. */
  const act = async (action, body) => {
    if (busy) return;
    busy = true;
    card.setAttribute("aria-busy", "true");
    const stopping = action === "stop";
    if (!stopping) wanted = false; // what is pressed last counts
    if (!wanted) problem.textContent = "";
    try {
      await post(id(), action, body);
      if (stopping) {
        wanted = false;
        sayState();
      }
      look();
    } catch (e) {
      if (stopping && isAway(e)) return sayState();
      if (stopping) wanted = false;
      problem.textContent = e.message;
    } finally {
      busy = false;
      card.removeAttribute("aria-busy");
    }
  };
  /** Does what a Stop asked for, once it is known how far the research is and nothing else is being sent. */
  const settle = () => {
    if (!wanted || busy || phase === "asked") return;
    if (phase === "going") return act("stop");
    wanted = false;
    sayState();
    if (phase !== "ended") stop();
  };
  const show = (name, ...content) => {
    const had = card.contains(document.activeElement);
    phase = name;
    clearInterval(tick);
    sayState();
    card.replaceChildren(...content, problem);
    if (had) focusLog();
  };
  const does = (label, act, style = "quiet") => {
    const b = button(`btn btn-${style}`, label);
    b.addEventListener("click", act);
    return b;
  };

  /** Ends the work and keeps what was found, which the card then offers. What holds nothing yet is called off. */
  const halt = () => {
    if (phase === "ended") return card.querySelector("button").focus();
    if (phase !== "going" && phase !== "asked") return stop();
    wanted = true;
    if (busy || away || phase === "asked") sayState();
    settle();
  };

  /** Before the gateway first says how far it is: it may be long past its plan. */
  const asked = () => show("asked", make("p", "font-semibold", "Looking how far it is…"), make("div", "flex", does("Stop", halt)));

  const planning = () => show("planning", make("p", "font-semibold", "Making a plan…"), make("div", "flex", does("Cancel", stop)));

  const planned = ({ parts, first_searches: first, most }) => {
    const list = make("ol", "grid gap-2");
    const add = button("btn btn-quiet", "Add a question");
    const renumber = () => {
      const all = [...list.children];
      for (const [i, li] of all.entries()) {
        li.querySelector("textarea").setAttribute("aria-label", `Question ${i + 1}`);
        li.querySelector("button").setAttribute("aria-label", `Remove question ${i + 1}`);
        li.querySelector("button").hidden = all.length === 1;
      }
      add.hidden = all.length >= most.parts;
    };
    const row = (text, searches) => {
      const words = Object.assign(make("textarea", "input min-w-0 flex-1"), { value: text, maxLength: 300 });
      // As tall as its text. A browser that can't do that gets enough rows for the narrowest phone.
      if (CSS.supports("field-sizing", "content")) words.style.setProperty("field-sizing", "content");
      else words.rows = Math.max(1, Math.ceil(text.length / 20));
      const away = button("btn btn-quiet size-11 shrink-0 border-0 p-0", "✕");
      // The model wrote these after it saw the chat. A question that is changed is searched for as it stands.
      const sent = make("p", "text-sm text-muted wrap-anywhere");
      const say = () => {
        const asked = words.value.trim();
        sent.textContent = !asked ? "" : asked === text ? `Searches first for ${searches.map((s) => `“${s}”`).join(" and ")}` : "Searches first for the question as you wrote it";
      };
      words.addEventListener("input", say);
      say();
      const li = make("li", "grid gap-1", make("div", "flex items-start gap-1", words, away), sent);
      away.addEventListener("click", () => {
        const next = li.nextElementSibling ?? li.previousElementSibling;
        li.remove();
        renumber();
        next.querySelector("textarea").focus();
      });
      return li;
    };
    list.append(...parts.map((text, i) => row(text, first[i])));
    add.addEventListener("click", () => {
      list.append(row(""));
      renumber();
      list.lastElementChild.querySelector("textarea").focus();
    });
    const start = button("btn btn-primary", "Start research");
    start.addEventListener("click", () => {
      const asked = [...list.querySelectorAll("textarea")].map((t) => t.value.trim()).filter(Boolean);
      if (asked.length) act("start", { parts: asked });
      else problem.textContent = "Give at least one question to look into.";
    });
    renumber();
    show("planned",
      make("div", "grid gap-1", make("p", "font-semibold", "This is what it will look into"),
        make("p", "text-sm text-muted", `Change what you like. It then searches the web by itself, up to ${most.searches} times${most.searches_left_today === undefined ? "" : ` of the ${most.searches_left_today} left today`}, and reads up to ${most.pages} pages. What it finds decides what it searches for next, without asking you again.`)),
      list, make("div", "flex flex-wrap gap-2", start, add, does("Cancel", stop)));
  };

  let now, facts, steps, all, finish, since;
  const going = () => {
    now = make("p", "font-semibold");
    facts = make("p", "text-sm text-muted tabular-nums");
    steps = make("ul", "max-h-60 overflow-y-auto");
    all = make("details", "reasoning", make("summary", "", "What it has done"), steps);
    finish = button("btn btn-primary", "Finish now");
    finish.addEventListener("click", () => act("finish"));
    show("going", make("div", "grid gap-1", now, facts), all,
      make("p", "text-sm text-muted", "This can take 20 minutes or more. You can leave this page or use another chat: it goes on, and the report comes here."),
      make("div", "flex flex-wrap gap-2", finish, does("Stop", halt)));
    tick = setInterval(paintFacts, 1000);
  };
  let latest;
  const paintFacts = () => {
    const refused = latest.steps.filter((s) => s.kind === "search" && s.error).length;
    facts.textContent = [count(latest.searches, "search", "searches") + (refused ? ` (${refused} refused)` : ""), `${count(latest.pages, "page")} read`, clock(latest.elapsed_ms + Date.now() - since)].join(" · ");
  };
  const progress = (r) => {
    if (phase !== "going") going();
    latest = r;
    since = Date.now();
    const line = `${r.status === "writing" ? doing.writing : (doing[r.doing] ?? doing.searching)}…`;
    if (now.textContent !== line) now.textContent = line;
    paintFacts();
    const toSteps = stepOf(r.sources);
    for (const s of r.steps.slice(steps.children.length)) {
      const step = toSteps(s);
      steps.append(make("li", "min-w-0", rowNode({ id: step, kind: step.kind, state: step.state, line: stepLine(step) })));
    }
    all.hidden = !r.steps.length;
    finish.hidden = r.status === "writing";
    finish.disabled = !r.notes;
  };

  let drawn;
  const ended = ({ error, pages, version }) => {
    drawn = version;
    show("ended", make("p", "wrap-anywhere", `${error || "This research was stopped."} It had read ${count(pages, "page")}.`),
      make("div", "flex flex-wrap gap-2", does("Write up what was found", () => act("finish"), "primary"), does("Delete it", stop)));
  };

  return {
    card,
    close: () => clearInterval(tick),
    halt, settle,
    /** Says once that LocalBase can't be reached, and takes it back. */
    reached(yes) {
      if (yes === !away) return;
      away = !yes;
      sayState();
    },
    paint(r) {
      if (["looking", "writing"].includes(r.status)) return progress(r);
      if (r.status === "asked") return asked();
      if (r.status === "planning") return phase !== "planning" && planning();
      if (r.status === "planned") return phase !== "planned" && planned(r);
      if (phase !== "ended" || r.version !== drawn) ended(r);
    },
  };
}

// --- following one --------------------------------------------------------------------

const says = { planned: "The plan is ready. Look it over and start.", looking: "The research has started.", writing: "Writing the report." };

/**
 * Follows a research into a reply until its report is there. `changed` draws the reply and `save` keeps its chat.
 * The gateway's copy goes only when the person deletes it, or when it ended with nothing to write up. Once the chat
 * is kept the copy is marked as delivered, and stays its day for another tab or device. When this page may not ask
 * any more, such as after a session ended, `away` says that the reply is still to come.
 */
async function follow({ answer, controller, stop, begin, changed, save, announce }) {
  const { signal } = controller;
  const step = { kind: "research", state: "asking", text: "" };
  let id = answer.research, version = "", status, over, wake = () => {}, ui;
  delete answer.away;
  const { web: before } = answer;
  Object.assign(answer, { web: { steps: [step], sources: [] }, pendingText: "" });
  // Rejects with a stop, and is never answered.
  const stopped = question(step, signal, () => {
    ui = cardOf({ id: () => id, stop, look: () => wake() });
    return ui.card;
  });
  stopped.catch(() => {});
  controller.halt = ui.halt; // for the message box's Stop
  ui.paint({ status: id ? "asked" : "planning" });
  changed();
  try {
    if (!id) {
      const r = await begin(signal);
      id = answer.research = r.id;
      signal.throwIfAborted();
      await save();
    }
    for (;;) {
      let r, answered;
      try {
        const response = await api(`${at(id)}?after=${version}`, { signal });
        r = response.status === 204 ? undefined : await response.json();
        ui.reached(answered = true);
      } catch (e) {
        if (signal.aborted || !isAway(e)) throw e;
        ui.reached(false);
      }
      if (r) {
        version = r.version;
        if (r.status !== status && says[r.status]) announce(says[r.status]);
        status = r.status;
        if (status === "done") {
          answer.text = r.report;
          answer.web = { steps: r.steps.map(stepOf(r.sources)), sources: r.sources.map(({ n, url, title }) => ({ n, url, title, read: true })) };
          break;
        }
        if (["failed", "stopped"].includes(status) && !r.can_write) {
          if (!r.error) stop(); // as the person asked
          signal.throwIfAborted();
          over = true;
          throw new Error(r.error);
        }
        ui.paint(r);
      }
      if (answered) ui.settle();
      await Promise.race([pause(signal), new Promise((resolve) => (wake = resolve))]);
    }
    // A chat that couldn't be kept goes with this page, and then the report is offered again.
    if (await save()) post(id, "delivered").catch(() => {});
  } catch (e) {
    answer.web = before;
    if (e.status === 404 && id) {
      if (answer.text) return; // it was here already
      throw new Error("This research isn’t on this LocalBase any more. It keeps one for a day.");
    }
    if (id && (over || signal.aborted)) remove(id).catch(() => {});
    else if (id) answer.away = true;
    throw e;
  } finally {
    delete controller.halt;
    ui.close();
  }
}

/** The latest of a chat, for what a question refers to. */
const contextOf = (messages) => messages.map((m) => `${m.role === "user" ? "Person" : "Answer"}: ${m.text}`).join("\n\n").slice(-mostContext);

/** Does the research a chat's last message asks for, into its answer. */
export function research({ chat, answer, model, ...work }) {
  const before = chat.messages.slice(0, chat.messages.indexOf(answer));
  const asked = before.pop();
  return follow({
    ...work, answer,
    begin: async (signal) => (await api(ROOT, jsonRequest({
      question: asked.text, model: model.id, context: contextOf(before), first_source: Math.max(0, ...sourcesOf(before).keys()) + 1,
    }, signal))).json(),
  });
}

/** Follows one again that this page left. Resolves as chat-replay.js does. */
export async function goOn({ work, begun, ...given }) {
  const { answer, controller } = work;
  Object.assign(answer, { pending: true, pendingText: "" });
  for (const key of ["interrupted", "at"]) delete answer[key];
  begun();
  try {
    await follow({ ...given, answer, controller, stop: () => controller.abort() });
    return { said: "Reply finished" };
  } catch (error) {
    Object.assign(answer, interruptReply(answer, "Stopped"));
    return controller.signal.aborted ? { said: "Stopped" } : { error };
  } finally {
    delete answer.pending;
    delete answer.pendingText;
  }
}

// --- one whose chat is gone -----------------------------------------------------------

const statusLine = { planned: "has a plan that waits for you", done: "is finished", failed: "ended early", stopped: "ended early" };

/** Offers what this person's research holds that no chat here does, such as after closing the tab of a chat that wasn't kept. */
export async function offer({ chats, fresh, add, warn, uuid }) {
  const { data } = await (await api(ROOT)).json();
  const here = new Set(chats().flatMap((c) => c.all.filter((m) => m.text || m.arriving !== undefined).map((m) => m.research)));
  for (const { id, question: asked, status, delivered } of data) {
    if (delivered || here.has(id)) continue;
    const card = warn(`Your research “${asked.length > 120 ? `${asked.slice(0, 119)}…` : asked}” ${statusLine[status] ?? "is still going"}. Its chat isn’t on this page.`, "Not now");
    const open = button("btn btn-primary", "Open it as a new chat");
    open.addEventListener("click", () => {
      card.remove();
      add(fresh(), { id: uuid(), role: "user", text: asked, research: true }, { id: uuid(), role: "assistant", text: "", research: id, arriving: "" });
    });
    const away = button("btn btn-quiet", "Delete it");
    away.addEventListener("click", async () => {
      await remove(id).catch(() => {});
      card.remove();
      focusLog();
    });
    card.lastElementChild.before(open, away);
  }
}
