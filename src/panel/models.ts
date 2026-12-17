// The model list (element.ts): a box above the message to search, since an agent can offer dozens (opencode's
// providers), with "Free only" when the agent says which are free (remembered). ↑ ↓ and Enter pick, Esc
// closes. The agent's note on the list, if any, ends it (the local agent: "pc is off").
//
// On a touch screen the search box isn't focused when the list opens: that would bring up the phone's keyboard,
// which covers half the list, though most picks are a tap. The list's height is what fits above the message,
// inside the chat element and whatever clips it (a sheet around it), so its top and search box are never cut off.

import type { SessionOption } from "../agent.ts";
import type { Say } from "./types.ts";

/** "Free only" in the model list, as left last. */
const FREE_KEY = "acp-chat-free-only";

/** A touch screen, where focusing a text box brings up the keyboard. */
const touch = () => matchMedia("(pointer: coarse)").matches;

/**
 * How high `el` may reach: the top of the chat element it's in (what's above it, like a sheet's grip and
 * rounded corners, isn't the list's), and of what clips it (ancestors that don't let it overflow, across
 * shadow roots), else the window's.
 */
function clipTop(el: Element): number {
  const up = (node: Element): Element | null =>
    node.parentElement ?? (node.getRootNode() as Partial<ShadowRoot>).host ?? null;
  const host = (el.getRootNode() as Partial<ShadowRoot>).host;
  let top = host ? host.getBoundingClientRect().top : 0;
  for (let node = up(el); node; node = up(node)) {
    const style = getComputedStyle(node);
    if (style.overflowX !== "visible" || style.overflowY !== "visible") {
      top = Math.max(top, node.getBoundingClientRect().top);
    }
  }
  return top;
}

/** Opens the list in `box` for `option`; `pick` gets the value chosen, `close` closes it. */
export function openModels(
  box: HTMLElement,
  option: SessionOption,
  button: HTMLButtonElement,
  say: Say,
  pick: (value: string) => void,
  close: () => void,
): void {
  const anyFree = option.values.some((value) => value.free);
  box.innerHTML = `<input type="search">
<label class="free"${anyFree ? "" : " hidden"}><input type="checkbox"> </label>
<ul role="listbox"></ul>`;
  const search = box.querySelector<HTMLInputElement>("input[type=search]")!;
  const freeOnly = box.querySelector<HTMLInputElement>("input[type=checkbox]")!;
  const list = box.querySelector("ul")!;
  search.placeholder = say("searchModels", { count: option.values.length });
  search.setAttribute("aria-label", say("searchModelsLabel"));
  freeOnly.after(say("freeOnly"));
  list.setAttribute("aria-label", say("models"));
  try {
    freeOnly.checked = anyFree && localStorage.getItem(FREE_KEY) === "1";
  } catch {
    // storage off
  }
  let shown: SessionOption["values"] = [];
  let active = 0;
  const draw = () => {
    const terms = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    shown = option.values.filter((value) => {
      if (freeOnly.checked && !value.free) return false;
      const text = `${value.name} ${value.value}`.toLowerCase();
      return terms.every((term) => text.includes(term));
    });
    active = Math.max(0, Math.min(active, shown.length - 1));
    list.replaceChildren(
      ...shown.map((value, index) => {
        const item = document.createElement("li");
        item.setAttribute("role", "option");
        item.setAttribute("aria-selected", String(value.value === option.current));
        item.classList.toggle("active", index === active);
        item.dataset.index = String(index);
        const name = item.appendChild(document.createElement("span"));
        name.className = "name";
        name.textContent = value.name;
        if (value.free) {
          const tag = item.appendChild(document.createElement("span"));
          tag.className = "tag";
          tag.textContent = say("free");
        }
        const id = item.appendChild(document.createElement("span"));
        id.className = "id";
        id.textContent = value.value === value.name ? "" : value.value;
        if (value.description) item.title = value.description;
        return item;
      }),
    );
    if (shown.length === 0) {
      const empty = list.appendChild(document.createElement("li"));
      empty.className = "empty";
      empty.textContent = say("noModel");
    }
    // why some aren't there ("pc is off"), as the agent says it
    if (option.note) {
      const note = list.appendChild(document.createElement("li"));
      note.className = "note";
      note.textContent = option.note;
    }
    list.querySelector(".active")?.scrollIntoView({ block: "nearest" });
  };
  const choose = (index: number) => {
    const value = shown[index];
    if (!value) return;
    close();
    button.focus();
    pick(value.value);
  };
  search.addEventListener("input", () => {
    active = 0;
    draw();
  });
  freeOnly.addEventListener("change", () => {
    try {
      localStorage.setItem(FREE_KEY, freeOnly.checked ? "1" : "0");
    } catch {
      // storage off
    }
    active = 0;
    draw();
    if (!touch()) search.focus();
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      active = (active + (event.key === "ArrowDown" ? 1 : -1) + shown.length) % Math.max(shown.length, 1);
      draw();
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(active);
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
      button.focus();
    }
  });
  list.addEventListener("click", (event) => {
    const item = (event.target as HTMLElement).closest<HTMLElement>("li[data-index]");
    if (item) choose(Number(item.dataset.index));
  });
  active = Math.max(
    0,
    option.values.findIndex((value) => value.value === option.current),
  );
  draw();
  // the current one might be filtered out by "Free only": start at the top then
  if (!shown.some((value) => value.value === option.current)) active = 0;
  box.hidden = false;
  button.setAttribute("aria-expanded", "true");
  // as tall as fits above the message (again when the keyboard comes or goes), up to the stylesheet's limit
  const fit = () => {
    if (box.hidden) return removeEventListener("resize", fit);
    box.style.maxHeight = "";
    const room = box.getBoundingClientRect().bottom - clipTop(box) - 8;
    box.style.maxHeight = `min(${getComputedStyle(box).maxHeight}, ${Math.max(room, 120)}px)`;
  };
  fit();
  addEventListener("resize", fit);
  if (!touch()) search.focus();
}
