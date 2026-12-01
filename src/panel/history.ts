// The History (element.ts): the saved chats in place of the conversation, as in Claude's own app. The pinned ones
// first (dragged into their order), then the latest; a spinner on those still answering; each with a "⋯" menu
// (rename, pin, move, delete) and keys on its row.

import type { About, ChatSummary } from "../store.ts";
import { BACK_ICON, iconButton, MORE_ICON } from "./icons.ts";
import type { Say } from "./types.ts";

/** What the History needs from the panel. */
export type HistoryHost = {
  root: ShadowRoot;
  /** Where the list goes, in place of `log` (the conversation) and the message box. */
  past: HTMLElement;
  log: HTMLElement;
  call(method: string, path: string, body?: unknown): Promise<unknown>;
  say: Say;
  /** The page's language, for dates and times. */
  lang(): string | undefined;
  note(text: string, into?: HTMLElement): void;
  /** The chat shown (its id), if any. */
  current(): string | null;
  about(): About | null;
  /** Only the chats about what the chat shown is about (`history="about"`). */
  onlyAbout(): boolean;
  agentLabel(agent: string): string;
  open(id: string): Promise<void>;
  /** The chat shown was deleted. */
  deleted(id: string): void;
};

export class History {
  #host: HistoryHost;
  /** The next refresh of the spinners. */
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(host: HistoryHost) {
    this.#host = host;
    host.past.addEventListener("click", (event) => {
      if (!(event.target as Element).closest(".menu, .more")) this.closeMenus();
    });
  }

  /** Shown, in place of the chat. */
  get shown(): boolean {
    return !this.#host.past.hidden;
  }

  /**
   * The saved chats, in place of the conversation, as in Claude's own app: the pinned ones first (drag
   * to reorder), then the latest; a spinner on those still answering; each with a "⋯" menu (rename, pin,
   * move, delete). On a row, R renames, P pins, D deletes (twice), ↑ ↓ move between rows, Esc goes back.
   */
  async show(): Promise<void> {
    let chats: ChatSummary[];
    try {
      chats = ((await this.#host.call("GET", this.#historyPath())) as { chats: ChatSummary[] }).chats;
    } catch (error) {
      this.#host.note(this.#host.say("noHistory", { error: (error as Error).message }));
      return;
    }
    this.#drawHistory(chats);
    this.#host.log.hidden = true;
    // the message box and menus belong to the chat: away while the list is shown (Back brings them back)
    this.#host.root.querySelector("form")!.hidden = true;
    this.#host.past.hidden = false;
    (
      this.#host.past.querySelector<HTMLElement>("li .open") ??
      this.#host.past.querySelector<HTMLElement>(".icon")
    )?.focus();
  }

  /** The list again from the server, keeping the focus on the same chat. */
  async #refreshHistory(): Promise<void> {
    if (this.#host.past.hidden) return;
    const focused = (this.#host.root.activeElement as HTMLElement | null)?.closest("li")?.dataset.id;
    try {
      const { chats } = (await this.#host.call("GET", this.#historyPath())) as { chats: ChatSummary[] };
      if (this.#host.past.hidden) return;
      this.#drawHistory(chats);
      if (focused) this.#host.past.querySelector<HTMLElement>(`li[data-id="${focused}"] .open`)?.focus();
    } catch {
      // the server went away: the list stays as it was
    }
  }

  /** The History's chats: all of them, or with `history="about"`, those about what this chat is about. */
  #historyPath(): string {
    return this.#host.onlyAbout() && this.#host.about()
      ? `chats?about=${encodeURIComponent(this.#host.about()!.key)}`
      : "chats";
  }

  #drawHistory(chats: ChatSummary[]): void {
    const past = this.#host.past;
    clearTimeout(this.#timer);
    past.replaceChildren();
    const head = past.appendChild(document.createElement("div"));
    head.className = "past-head";
    const back = head.appendChild(iconButton(BACK_ICON, this.#host.say("back")));
    back.addEventListener("click", () => this.hide());
    head.append(
      Object.assign(document.createElement("strong"), { textContent: this.#host.say("earlierChats") }),
    );
    if (chats.length === 0) {
      past.append(
        Object.assign(document.createElement("p"), {
          className: "hint",
          textContent: this.#host.say("noSavedChats"),
        }),
      );
      return;
    }
    const pinned = chats.filter((chat) => chat.pinned !== undefined);
    const recent = chats.filter((chat) => chat.pinned === undefined);
    const group = (label: string, list: ChatSummary[], movable: boolean) => {
      if (list.length === 0) return;
      if (pinned.length > 0)
        past.append(Object.assign(document.createElement("p"), { className: "group", textContent: label }));
      const ul = past.appendChild(document.createElement("ul"));
      if (movable) ul.className = "pinned";
      list.forEach((chat, index) => ul.append(this.#historyRow(chat, movable, index, list)));
    };
    group(this.#host.say("pinned"), pinned, true);
    group(this.#host.say("recent"), recent, false);
    // the spinners follow the chats still answering
    if (chats.some((chat) => chat.answering)) {
      this.#timer = setTimeout(() => {
        if (!past.querySelector("input, .menu")) void this.#refreshHistory();
        else this.#timer = setTimeout(() => void this.#refreshHistory(), 2000);
      }, 2000);
    }
  }

  #historyRow(summary: ChatSummary, movable: boolean, index: number, list: ChatSummary[]): HTMLLIElement {
    const item = document.createElement("li");
    item.dataset.id = summary.id;
    if (summary.id === this.#host.current()) item.classList.add("current");
    const open = item.appendChild(document.createElement("button"));
    open.type = "button";
    open.className = "open";
    const top = open.appendChild(document.createElement("span"));
    top.className = "top";
    if (summary.answering) {
      top.append(
        Object.assign(document.createElement("span"), {
          className: "spinner",
          title: this.#host.say("stillAnswering"),
        }),
      );
    }
    top.append(
      Object.assign(document.createElement("span"), { className: "title", textContent: summary.title }),
    );
    const meta = [
      summary.about?.label,
      this.#host.agentLabel(summary.agent),
      when(summary.updated, this.#host.say, this.#host.lang()),
    ]
      .filter(Boolean)
      .join(" · ");
    open.append(Object.assign(document.createElement("span"), { className: "meta", textContent: meta }));
    open.addEventListener(
      "click",
      () => void this.#host.open(summary.id).catch((error: Error) => this.#host.note(error.message)),
    );

    const more = item.appendChild(iconButton(MORE_ICON, this.#host.say("more")));
    more.classList.add("more");
    more.setAttribute("aria-haspopup", "menu");
    more.addEventListener("click", (event) => {
      event.stopPropagation();
      if (item.querySelector(".menu")) this.closeMenus();
      else this.#rowMenu(item, summary, movable, index, list);
    });

    const actions = this.#rowActions(item, summary, movable, index, list);
    item.addEventListener("keydown", (event) => {
      if (event.target instanceof HTMLInputElement || event.ctrlKey || event.metaKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "r") actions.rename();
      else if (key === "p") void actions.pin();
      else if (key === "d") actions.remove();
      else if (key === "arrowdown" || key === "arrowup") {
        const rows = [...this.#host.past.querySelectorAll<HTMLElement>("li .open")];
        rows[rows.indexOf(open) + (key === "arrowdown" ? 1 : -1)]?.focus();
      } else if (key === "escape") this.hide();
      else return;
      event.preventDefault();
    });

    if (movable) {
      // pinned: dragged into place
      item.draggable = true;
      item.addEventListener("dragstart", (event) => {
        event.dataTransfer?.setData("text/plain", summary.id);
        item.classList.add("dragging");
      });
      item.addEventListener("dragend", () => item.classList.remove("dragging"));
      item.addEventListener("dragover", (event) => {
        if (!this.#host.past.querySelector(".dragging")) return;
        event.preventDefault();
        const box = item.getBoundingClientRect();
        item.classList.toggle("drop-before", event.clientY < box.top + box.height / 2);
        item.classList.toggle("drop-after", event.clientY >= box.top + box.height / 2);
      });
      item.addEventListener("dragleave", () => item.classList.remove("drop-before", "drop-after"));
      item.addEventListener("drop", (event) => {
        event.preventDefault();
        const dragged = event.dataTransfer?.getData("text/plain");
        const after = item.classList.contains("drop-after");
        item.classList.remove("drop-before", "drop-after");
        if (!dragged || dragged === summary.id) return;
        const ids = list.map((chat) => chat.id).filter((id) => id !== dragged);
        ids.splice(ids.indexOf(summary.id) + (after ? 1 : 0), 0, dragged);
        void this.#order(ids);
      });
    }
    return item;
  }

  /** What a row can do, from its menu or its keys. */
  #rowActions(
    item: HTMLLIElement,
    summary: ChatSummary,
    movable: boolean,
    index: number,
    list: ChatSummary[],
  ) {
    const ids = list.map((chat) => chat.id);
    return {
      rename: () => {
        this.closeMenus();
        const title = item.querySelector<HTMLElement>(".title")!;
        const field = document.createElement("input");
        field.className = "rename";
        field.value = summary.title;
        field.setAttribute("aria-label", this.#host.say("renameLabel"));
        title.replaceWith(field);
        field.focus();
        field.select();
        let done = false;
        const finish = (save: boolean) => {
          if (done) return;
          done = true;
          const name = field.value.trim();
          if (!save || name === summary.title) {
            field.replaceWith(title);
            item.querySelector<HTMLElement>(".open")?.focus();
            return;
          }
          void this.#host
            .call("PATCH", `chats/${summary.id}`, { name: name || null })
            .then(() => this.#refreshHistory());
        };
        field.addEventListener("keydown", (event) => {
          event.stopPropagation();
          if (event.key === "Enter") finish(true);
          else if (event.key === "Escape") finish(false);
        });
        field.addEventListener("click", (event) => event.stopPropagation());
        field.addEventListener("blur", () => finish(true));
      },
      pin: async () => {
        this.closeMenus();
        await this.#host.call("PATCH", `chats/${summary.id}`, { pinned: summary.pinned === undefined });
        await this.#refreshHistory();
      },
      move: (by: number) => {
        this.closeMenus();
        if (!movable || index + by < 0 || index + by >= ids.length) return;
        ids.splice(index, 1);
        ids.splice(index + by, 0, summary.id);
        void this.#order(ids);
      },
      remove: () => {
        // twice: it can't be undone (the first time arms it, for a few seconds)
        if (item.dataset.sure !== "1") {
          item.dataset.sure = "1";
          const armed = item.querySelector<HTMLElement>(".menu .danger");
          if (armed) armed.textContent = this.#host.say("deleteSure");
          else this.#host.note(this.#host.say("deleteAgain"), this.#host.past);
          setTimeout(() => delete item.dataset.sure, 4000);
          return;
        }
        this.closeMenus();
        void this.#host.call("DELETE", `chats/${summary.id}`).then(() => {
          if (summary.id === this.#host.current()) this.#host.deleted(summary.id);
          return this.#refreshHistory();
        });
      },
    };
  }

  #rowMenu(
    item: HTMLLIElement,
    summary: ChatSummary,
    movable: boolean,
    index: number,
    list: ChatSummary[],
  ): void {
    this.closeMenus();
    const actions = this.#rowActions(item, summary, movable, index, list);
    item.querySelector(".more")?.setAttribute("aria-expanded", "true");
    const menu = item.appendChild(document.createElement("div"));
    menu.className = "menu";
    menu.setAttribute("role", "menu");
    const entry = (label: string, key: string, run: () => void, danger = false) => {
      const button = menu.appendChild(document.createElement("button"));
      button.type = "button";
      button.setAttribute("role", "menuitem");
      if (danger) button.className = "danger";
      button.append(label);
      if (key) button.append(Object.assign(document.createElement("kbd"), { textContent: key }));
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        run();
      });
      return button;
    };
    const say = this.#host.say;
    entry(say("rename"), "R", () => actions.rename());
    entry(say(summary.pinned === undefined ? "pin" : "unpin"), "P", () => void actions.pin());
    if (movable && index > 0) entry(say("moveUp"), "", () => actions.move(-1));
    if (movable && index < list.length - 1) entry(say("moveDown"), "", () => actions.move(1));
    menu.append(document.createElement("hr"));
    const remove = entry(say("delete"), "D", () => actions.remove(), true);
    if (item.dataset.sure === "1") remove.firstChild!.textContent = say("deleteSure");
    menu.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        this.closeMenus();
        item.querySelector<HTMLElement>(".more")?.focus();
      }
    });
    menu.querySelector("button")?.focus();
  }

  closeMenus(): void {
    for (const menu of this.#host.past.querySelectorAll(".menu")) menu.remove();
    for (const more of this.#host.past.querySelectorAll(".more")) more.setAttribute("aria-expanded", "false");
  }

  async #order(ids: string[]): Promise<void> {
    await this.#host.call("POST", "chats/order", { ids });
    await this.#refreshHistory();
  }

  /** Back to the chat. */
  hide(): void {
    clearTimeout(this.#timer);
    this.#host.past.hidden = true;
    this.#host.past.replaceChildren();
    this.#host.log.hidden = false;
    this.#host.root.querySelector("form")!.hidden = false;
  }
}

/** When a chat was last used: "16:20" today, "yesterday 16:20", else "29 Nov". */
function when(time: number, say: Say, lang?: string): string {
  const date = new Date(time);
  const clock = date.toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return clock;
  if (date.toDateString() === yesterday.toDateString()) return say("yesterday", { time: clock });
  return date.toLocaleDateString(lang, { day: "numeric", month: "short" });
}
