// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Expressions the page checks evaluate in the page. */

const FOCUSABLE = `a[href],button:not(:disabled),input:not(:disabled):not([type=hidden]),select:not(:disabled),textarea:not(:disabled),summary,[tabindex]:not([tabindex="-1"])`

/** checkVisibility also sees what a closed <details> holds, which keeps its size and cannot take focus. */
const IS_SEEN = `(el) => {
  const box = el.getBoundingClientRect();
  return box.width > 0 && box.height > 0 && el.checkVisibility({ visibilityProperty: true }) && !el.closest("[hidden],[inert],dialog:not([open])");
}`

/** What a person would call a control, after what a developer would look for. */
const NAME_OF = `(el) => {
  const said = [el.getAttribute("aria-label"), el.textContent, ...["title", "placeholder", "name"].map((name) => el.getAttribute(name))].find((text) => text?.trim()) ?? "";
  const kind = el.type === "radio" || el.type === "checkbox" ? "[" + el.type + "]" : "";
  const css = el.id ? "#" + el.id : typeof el.className === "string" && el.classList.length ? "." + [...el.classList].slice(0, 2).join(".") : "";
  return el.tagName.toLowerCase() + css + kind + " '" + said.trim().replace(/\\s+/g, " ").slice(0, 30) + "'";
}`

export const addCss = (css: string) => `(() => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(${JSON.stringify(css)});
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
})()`

/**
 * How far the page is wider than the room it has: the width asked for, less a classic scrollbar.
 * innerWidth says nothing here, because in mobile emulation it grows with content that is too wide.
 */
export const overflow = (width: number) => `(() => {
  const nameOf = ${NAME_OF};
  const client = document.documentElement.clientWidth, room = Math.min(${width}, client);
  const over = Math.max(document.scrollingElement.scrollWidth - room, client - ${width});
  const scrolls = (el) => {
    for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) if (getComputedStyle(e).overflowX !== "visible") return true;
    return false;
  };
  const wide = over <= 0 ? [] : [...document.querySelectorAll("body *")]
    .filter((el) => { const box = el.getBoundingClientRect(); return box.width > 0 && box.right > room + 1 && getComputedStyle(el).visibility !== "hidden" && !scrolls(el); })
    .slice(0, 5).map(nameOf);
  return { over, room, wide };
})()`

/**
 * Marks and returns the controls Tab should stop at. A radio group is one stop: the checked radio, or
 * else the first.
 */
export const MARK_TAB_STOPS = `(() => {
  const isSeen = ${IS_SEEN};
  const stops = [...document.querySelectorAll(${JSON.stringify(FOCUSABLE)})].filter((el) => isSeen(el) && el.tabIndex >= 0).filter((el) => {
    if (el.type !== "radio" || !el.name) return true;
    const group = [...document.querySelectorAll("input[type=radio]")].filter((r) => r.name === el.name && r.form === el.form && isSeen(r));
    return (group.find((r) => r.checked) ?? group[0]) === el;
  });
  return stops.map((el, i) => (el.dataset.e2eStop = String(i)));
})()`

export const namesOfStops = (stops: ReadonlyArray<string>) =>
  `${JSON.stringify(stops)}.map((stop) => (${NAME_OF})(document.querySelector('[data-e2e-stop="' + stop + '"]')))`

export interface Focused {
  /** Empty for a control that appeared after the stops were marked. */
  readonly stop: string
  readonly name: string
  readonly onScreen: boolean
  /** A native player keeps focus on itself while Tab walks its own buttons. */
  readonly isPlayer: boolean
  /** Only for screen readers, so it is never seen. */
  readonly isHidden: boolean
  readonly showsFocus: boolean
  readonly coveredBy: string
}

/**
 * The focused control, or null. Focus shows when the control, a box around it or the element after it
 * looks different once blurred: a composer shows focus on its frame, and a hidden checkbox on its label.
 */
export const FOCUSED = `(() => {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  const nameOf = ${NAME_OF};
  const styleOf = (c) => [parseFloat(c.outlineWidth) > 0 && c.outlineStyle !== "none" ? c.outlineStyle + c.outlineWidth + c.outlineColor : "", c.boxShadow, c.borderTopColor, c.backgroundColor, c.textDecorationLine].join("|");
  const look = (e) => [null, "::before", "::after"].map((part) => styleOf(getComputedStyle(e, part))).join();
  const showsFocus = () => {
    const around = el.nextElementSibling ? [el.nextElementSibling] : [];
    for (let e = el; e && e !== document.body && around.length < 5; e = e.parentElement) around.push(e);
    const focused = around.map(look);
    el.blur();
    const blurred = around.map(look);
    el.focus({ preventScroll: true });
    return focused.some((v, i) => v !== blurred[i]);
  };
  const box = el.getBoundingClientRect();
  const onScreen = box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth;
  const clamp = (at, limit) => Math.min(Math.max(at, 0), limit - 1);
  const top = document.elementFromPoint(clamp(box.left + box.width / 2, innerWidth), clamp(box.top + box.height / 2, innerHeight));
  const isCovered = onScreen && top && !el.contains(top) && !top.contains(el) && !top.closest("label")?.contains(el);
  const isPlayer = el.matches("audio,video");
  return { stop: el.dataset.e2eStop ?? "", name: nameOf(el), onScreen, isPlayer, isHidden: el.matches(".sr-only"), showsFocus: isPlayer || showsFocus(), coveredBy: isCovered ? nameOf(top) : "" };
})()`

const OPENERS = `[data-open-sheet],[data-open-picker],[data-open-drawer],[data-open-generation]`
const SEEN_OPENERS = `[...document.querySelectorAll(${JSON.stringify(OPENERS)})].filter(${IS_SEEN})`
export const COUNT_OPENERS = `${SEEN_OPENERS}.length`
/** Focuses an opener, marks it and returns its name, or "" when it is not there. */
export const focusOpener = (index: number) => `(() => {
  const opener = ${SEEN_OPENERS}[${index}];
  if (!opener) return "";
  opener.dataset.e2eOpener = "";
  opener.focus();
  return (${NAME_OF})(opener);
})()`

/** An animation inside a closed <details> never ends, because the browser doesn't draw it. */
export const FINITE_ANIMATIONS_END = `Promise.all(document.getAnimations()
  .filter((a) => a.playState === "running" && a.effect?.target?.checkVisibility() && a.effect?.getComputedTiming().endTime !== Infinity)
  .map((a) => a.finished.catch(() => {}))).then(() => true)`

export const RUNNING_ANIMATIONS = `document.getAnimations()
  .filter((a) => a.playState === "running" && (a.effect?.getComputedTiming().iterations === Infinity || a.effect?.getComputedTiming().duration > 200))
  .slice(0, 5).map((a) => (a.animationName ?? a.transitionProperty ?? "animation") + " on " + (${NAME_OF})(a.effect.target))`

/**
 * What is wrong with a page on a phone: text cut off in a control, a control outside its group, a card
 * past the 16 px gutter, a touch target under 44 px, the wrong navigation, or content under the tab bar.
 */
export const PHONE_LAYOUT = `(() => {
  const nameOf = ${NAME_OF}, isSeen = ${IS_SEEN}, problems = [];
  const seen = (selector, root = document) => [...root.querySelectorAll(selector)].filter(isSeen);
  const width = document.documentElement.clientWidth;
  const size = (box) => Math.round(box.width) + "x" + Math.round(box.height);

  for (const el of seen(".segmented > *, .tab-label, .chip, .pill, .run-pill, .btn, .icon-btn, .nav-item, .list-row"))
    if (el.scrollWidth > el.clientWidth + 1 && (getComputedStyle(el).overflow !== "visible" || !el.children.length)) problems.push("text cut off: " + nameOf(el));

  const scrollsWithin = (el, group) => {
    for (let e = el.parentElement; e && e !== group; e = e.parentElement) if (/auto|scroll/.test(getComputedStyle(e).overflowX)) return true;
    return false;
  };
  for (const group of seen(".segmented, [data-docked], .composer-box, .tabbar")) {
    const bounds = group.getBoundingClientRect();
    for (const el of seen("a, button, input, select, textarea, .tab-label", group)) {
      const box = el.getBoundingClientRect();
      if ((box.left < bounds.left - 0.5 || box.right > bounds.right + 0.5) && box.width > 1 && !scrollsWithin(el, group)) problems.push("outside its group: " + nameOf(el));
    }
  }

  for (const el of seen(".list-group, .studio-card, .group-card, .card, .lab-item, .empty-state, .segmented, .notice")) {
    const box = el.getBoundingClientRect();
    if (!el.closest("dialog, [popover]") && (box.left < 15.5 || box.right > width - 15.5)) problems.push("outside the page's gutter: " + nameOf(el));
  }

  for (const el of seen("a[href], button, input, select, textarea, summary")) {
    const box = el.getBoundingClientRect();
    const isInlineLink = el.tagName === "A" && getComputedStyle(el).display === "inline";
    const hasLargeLabel = /^(checkbox|radio)$/.test(el.type) && el.closest("label")?.getBoundingClientRect().height >= 44;
    if (box.width > 1 && box.height > 1 && !isInlineLink && !hasLargeLabel && (box.width < 43.5 || box.height < 43.5)) problems.push("target under 44 px: " + nameOf(el) + " " + size(box));
  }

  const [bar] = seen("nav.tabbar");
  if (seen("aside.sidebar").length) problems.push("the sidebar shows on a phone");
  if (bar && !document.body.classList.contains("overflow-hidden")) {
    scrollTo(0, document.scrollingElement.scrollHeight);
    const last = seen("main .list-group > li").at(-1) ?? seen("main *").at(-1);
    const covered = last ? last.getBoundingClientRect().bottom - bar.getBoundingClientRect().top : 0;
    scrollTo(0, 0);
    if (covered > 0) problems.push("the tab bar covers the end of the page by " + Math.round(covered) + " px");
  }
  return problems;
})()`

/** A change of theme fades each color, and a picture taken during that shows neither theme. */
export const END_TRANSITIONS = `for (const animation of document.getAnimations()) if (animation instanceof CSSTransition) animation.finish()`
