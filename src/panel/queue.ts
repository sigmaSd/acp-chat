// Messages sent while an answer is being written (element.ts): they wait over the message box, each with its
// text, Edit (back into the box) and Remove, and go as one message when the answer ends, as Llama Chat does.
// An agent over ACP can't be given a message in the middle of its turn, so they wait for the end of it.
// Stopped, they come back into the box; failed, they stay, marked "Not sent", until sent or taken back.

import type { Say } from "./types.ts";

/** A message waiting: what was typed, and the images pasted with it. */
export interface Queued {
  text: string;
  images: Blob[];
}

export class Queue {
  #list: HTMLElement;
  #say: Say;
  #edit: (message: Queued) => void;
  #waiting: Queued[] = [];
  #failed = false;

  /** `edit`: a message taken back, to put in the box. */
  constructor(list: HTMLElement, say: Say, edit: (message: Queued) => void) {
    this.#list = list;
    this.#say = say;
    this.#edit = edit;
    this.#draw();
  }

  get size(): number {
    return this.#waiting.length;
  }

  add(message: Queued): void {
    this.#waiting.push(message);
    this.#failed = false;
    this.#draw();
  }

  /** All of them as one message (texts apart by a blank line), taken out; null when none wait. */
  take(): Queued | null {
    if (this.#waiting.length === 0) return null;
    const all = this.#waiting;
    this.#waiting = [];
    this.#draw();
    return { text: all.map((m) => m.text).join("\n\n"), images: all.flatMap((m) => m.images) };
  }

  /** The answer failed: they stay, marked as not sent. */
  failed(): void {
    this.#failed = true;
    this.#draw();
  }

  #draw(): void {
    this.#list.hidden = this.#waiting.length === 0;
    this.#list.replaceChildren(
      ...this.#waiting.map((message) => {
        const item = document.createElement("div");
        item.className = "queued-item";
        const body = item.appendChild(document.createElement("button"));
        body.type = "button";
        body.className = "queued-body";
        body.title = this.#say("editQueued");
        const state = body.appendChild(document.createElement("span"));
        state.className = "queued-state";
        state.textContent = this.#say(this.#failed ? "queuedNotSent" : "queuedWaiting");
        const text = body.appendChild(document.createElement("span"));
        text.className = "queued-text";
        text.dir = "auto";
        text.textContent = message.text;
        if (message.images.length > 0)
          text.textContent += ` · ${this.#say("images", { count: message.images.length })}`;
        const remove = item.appendChild(document.createElement("button"));
        remove.type = "button";
        remove.className = "unqueue";
        remove.textContent = "✕";
        remove.title = remove.ariaLabel = this.#say("removeQueued");
        const drop = () => {
          this.#waiting = this.#waiting.filter((other) => other !== message);
          this.#draw();
        };
        body.addEventListener("click", () => {
          drop();
          this.#edit(message);
        });
        remove.addEventListener("click", drop);
        return item;
      }),
    );
  }
}
