// The model list (element.ts): a box above the message to search, since an agent can offer dozens (opencode's
// providers), with "Free only" when the agent says which are free (remembered). ↑ ↓ and Enter pick, Esc
// closes. The agent's note on the list, if any, ends it (the local agent: "pc is off").
// Models the agent sends in groups (the local agent: Claude, Codex, opencode, a server; src/model-groups.ts) are
// listed under their group's name, a folder's (a provider's, "Other versions") closed until tapped, or while a
// search finds something in it.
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
  type Value = SessionOption["values"][number];
  /** What the list has, in order: models and folders can be picked (folders open and close), headings can't. */
  type Entry =
    | { kind: "model"; value: Value; inFolder: boolean }
    | { kind: "folder"; key: string; title: string; count: number; open: boolean }
    | { kind: "group"; title: string };
  let shown: Entry[] = [];
  let active = 0;
  /** The folders opened, by group and title; the current model's opened from the start. */
  const opened = new Set<string>();
  const folderKey = (value: Value) => `${value.group ?? ""}\n${value.folder}`;
  const now = option.values.find((value) => value.value === option.current);
  if (now?.folder) opened.add(folderKey(now));
  for (const value of option.values) if (value.open) opened.add(folderKey(value));
  const groups = new Set(option.values.map((value) => value.group ?? ""));
  const pickable = (entry: Entry) => entry.kind !== "group";
  const draw = () => {
    const terms = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    const matching = option.values.filter((value) => {
      if (freeOnly.checked && !value.free) return false;
      const text =
        `${value.name} ${value.value} ${value.group ?? ""} ${value.folder ?? ""} ${value.description ?? ""}`.toLowerCase();
      return terms.every((term) => text.includes(term));
    });
    // by group, in the order they come; in each, its models, then its folders (versions last)
    shown = [];
    for (const group of groups) {
      const members = matching.filter((value) => (value.group ?? "") === group);
      if (members.length === 0) continue;
      if (group && groups.size > 1) shown.push({ kind: "group", title: group });
      for (const value of members) if (!value.folder) shown.push({ kind: "model", value, inFolder: false });
      const folders = [...new Set(members.filter((value) => value.folder).map((value) => value.folder!))];
      // those open from the start (the user's own computers') first, an agent's versions last
      const rank = (title: string) =>
        title === "Other versions"
          ? 2
          : members.some((value) => value.folder === title && value.open)
            ? 0
            : 1;
      folders.sort((a, b) => rank(a) - rank(b));
      for (const title of folders) {
        const inside = members.filter((value) => value.folder === title);
        const key = folderKey(inside[0]!);
        // a search shows what it found, folders open
        const open = terms.length > 0 || opened.has(key);
        shown.push({ kind: "folder", key, title, count: inside.length, open });
        if (open) for (const value of inside) shown.push({ kind: "model", value, inFolder: true });
      }
    }
    if (!shown[active] || !pickable(shown[active]!)) {
      const next = shown.findIndex((entry, index) => index >= active && pickable(entry));
      active = next >= 0 ? next : Math.max(0, shown.findIndex(pickable));
    }
    list.replaceChildren(
      ...shown.map((entry, index) => {
        const item = document.createElement("li");
        if (entry.kind === "group") {
          item.className = "group";
          item.setAttribute("role", "presentation");
          item.textContent = entry.title;
          return item;
        }
        item.setAttribute("role", "option");
        item.classList.toggle("active", index === active);
        item.dataset.index = String(index);
        if (entry.kind === "folder") {
          item.className = `folder${index === active ? " active" : ""}`;
          item.setAttribute("aria-expanded", String(entry.open));
          const name = item.appendChild(document.createElement("span"));
          name.className = "name";
          name.textContent = `${entry.open ? "▾" : "▸"} ${entry.title}`;
          const count = item.appendChild(document.createElement("span"));
          count.className = "id";
          count.textContent = String(entry.count);
          return item;
        }
        const value = entry.value;
        if (entry.inFolder) item.classList.add("inner");
        item.setAttribute("aria-selected", String(value.value === option.current));
        const name = item.appendChild(document.createElement("span"));
        name.className = "name";
        name.textContent = value.name;
        if (value.free) {
          const tag = item.appendChild(document.createElement("span"));
          tag.className = "tag";
          tag.textContent = say("free");
        }
        // an agent's own list: its ids say something; a grouped one's names already do
        const id = item.appendChild(document.createElement("span"));
        id.className = "id";
        id.textContent = value.value === value.name || value.group ? "" : value.value;
        if (value.description) item.title = value.description;
        return item;
      }),
    );
    if (matching.length === 0) {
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
    const entry = shown[index];
    if (entry?.kind === "folder") {
      if (entry.open) opened.delete(entry.key);
      else opened.add(entry.key);
      active = index;
      draw();
      return;
    }
    if (entry?.kind !== "model") return;
    close();
    button.focus();
    pick(entry.value.value);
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
      const step = event.key === "ArrowDown" ? 1 : -1;
      for (let tries = 0; tries < shown.length; tries++) {
        active = (active + step + shown.length) % Math.max(shown.length, 1);
        if (shown[active] && pickable(shown[active]!)) break;
      }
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
  draw();
  // start at the current one (unless "Free only" left it out)
  const at = shown.findIndex((entry) => entry.kind === "model" && entry.value.value === option.current);
  if (at >= 0) {
    active = at;
    draw();
  }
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
