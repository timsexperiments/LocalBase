// The sheet that chooses a chat's model. chat.js loads this the first time it is opened.
const sheet = document.querySelector("#model-picker");
sheet.addEventListener("click", (e) => {
  if (e.target === sheet || e.target.closest("[data-close-picker]")) sheet.close();
});

const make = (tag, className, text) => {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
};

/** Opens the sheet on the chosen model; choose(id) is called with another. */
export function openPicker({ models, chosen, choose }) {
  const room = [];
  const row = (m) => {
    const label = make("label", "flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border border-bound p-3 has-[:checked]:border-accent has-[:checked]:bg-accent-soft has-[:disabled]:cursor-default has-[:disabled]:opacity-70");
    const radio = make("input", "tick mt-0.5");
    Object.assign(radio, { type: "radio", name: "model", value: m.id, checked: m.id === chosen, disabled: !m.ready });
    radio.addEventListener("change", () => {
      sheet.close();
      choose(m.id);
    });
    const text = make("span", "grid min-w-0");
    text.append(
      make("span", "font-semibold break-words", m.name),
      make("span", "text-muted", [m.ready ? "Ready" : "Not installed", m.default && "Default", m.vision && "Reads images", m.tools ? "Uses tools" : m.tools === false ? "Can’t use tools" : "Not known yet if it uses tools"].filter(Boolean).join(" · ")),
      make("span", "text-muted empty:hidden", ""),
    );
    label.append(radio, text);
    if (m.ready) room.push([m.id, text.lastChild]);
    return label;
  };
  const ready = models.filter((m) => m.ready);
  const others = models.filter((m) => !m.ready);
  const parts = ready.length ? ready.map(row) : [make("p", "text-muted", "No chat model is ready. Install and enable one in the Library.")];
  if (others.length) parts.push(make("h3", "mt-2 font-semibold text-muted", "Not installed"), ...others.map(row));
  sheet.querySelector("[data-picker-list]").replaceChildren(...parts);
  sheet.showModal();
  sayRoom(room);
}

// Whether each would start now, from the check the gateway makes before it loads one. One at a time,
// and only while the sheet is open. No answer says nothing.
async function sayRoom(rows) {
  for (const [id, line] of rows) {
    if (!sheet.open || !line.isConnected) return;
    try {
      const answer = await fetch(`/app/api/_localbase/models/${encodeURIComponent(id)}/admission`, { headers: { "x-localbase-ui": "1" }, redirect: "manual" });
      if (!answer.ok) continue;
      const { admitted, refusal } = await answer.json();
      line.textContent = admitted ? "Fits in memory now" : refusal?.permanent ? "Too big for this computer" : "Not enough free memory now";
    } catch {
      return;
    }
  }
}
