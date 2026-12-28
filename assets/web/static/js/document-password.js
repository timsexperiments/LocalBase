// Asks for the password of a protected document. It is handed to the reader and kept nowhere.

/** The password, or null when the person would rather not. `again` says that the last one was wrong. */
export function askPassword(name, again, signal) {
  const sheet = document.createElement("dialog");
  sheet.className = "sheet lg:mb-auto lg:rounded-3xl lg:border-b";
  sheet.setAttribute("aria-labelledby", "document-password-title");
  sheet.innerHTML = `
    <form class="grid gap-3 px-4 pt-4 pb-3" method="dialog">
      <h2 id="document-password-title" class="text-lg font-bold wrap-anywhere"></h2>
      <p class="text-sm text-danger" id="document-password-wrong" role="alert"></p>
      <label class="grid gap-1 font-semibold" for="document-password">Password</label>
      <input id="document-password" class="input" type="password" autocomplete="off" aria-describedby="document-password-wrong document-password-kept" required>
      <p class="text-sm text-muted" id="document-password-kept">It’s used here to open the file, and isn’t saved or sent.</p>
      <div class="flex flex-wrap justify-end gap-2">
        <button type="button" class="btn btn-quiet" data-password-cancel>Cancel</button>
        <button type="submit" class="btn btn-primary">Open</button>
      </div>
    </form>`;
  const $ = (selector) => sheet.querySelector(selector);
  $("h2").textContent = `${name} needs a password`;
  if (again) $("[role=alert]").textContent = "That password didn’t open it. Try again.";
  else $("[role=alert]").remove();
  document.body.append(sheet);
  const before = document.activeElement;
  return new Promise((resolve) => {
    let password = null;
    const close = () => sheet.close();
    signal.addEventListener("abort", close, { once: true });
    $("form").addEventListener("submit", () => (password = $("input").value));
    $("[data-password-cancel]").addEventListener("click", close);
    sheet.addEventListener("close", () => {
      signal.removeEventListener("abort", close);
      sheet.remove();
      before?.focus();
      resolve(password);
    });
    sheet.showModal();
  });
}
