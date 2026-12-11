// The message box's own memory and attachments (element.ts): ↑ / ↓ go back through the messages sent from it,
// as a terminal does, and images pasted into it (Ctrl+V) go with the next message, shown above it until then.
// Neither is saved: they last as long as the page (a message can be about someone).

import type { Say } from "./types.ts";

/** How many messages sent ↑ goes back through. */
const KEPT = 100;
/** The images a message takes (server.ts, MAX_IMAGES). */
const IMAGES = 8;

/**
 * ↑ in the empty box (or on one already brought back): the message sent before; ↓ the next one, then what was in
 * the box before going back. Typing in one brought back makes it the user's own.
 */
export class Recall {
  #input: HTMLTextAreaElement;
  #sent: string[] = [];
  /** The message shown, in `#sent`; -1: the box holds the user's own text. */
  #at = -1;
  /** What was in the box before going back. */
  #draft = "";

  constructor(input: HTMLTextAreaElement) {
    this.#input = input;
    input.addEventListener("input", () => (this.#at = -1));
    input.addEventListener("keydown", (event) => {
      if (event.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === "ArrowUp" ? this.#back() : event.key === "ArrowDown" ? this.#forward() : false)
        event.preventDefault();
    });
  }

  /** A message sent from the box: the newest to go back to. */
  sent(text: string): void {
    if (text && this.#sent.at(-1) !== text) this.#sent.push(text);
    if (this.#sent.length > KEPT) this.#sent.shift();
    this.#at = -1;
  }

  #back(): boolean {
    const input = this.#input;
    const onFirstLine = !input.value.slice(0, input.selectionStart).includes("\n");
    if (!onFirstLine || input.selectionStart !== input.selectionEnd) return false;
    if (this.#at === -1 && input.value !== "") return false; // the user's own text: ↑ moves in it
    const at = (this.#at === -1 ? this.#sent.length : this.#at) - 1;
    if (at < 0) return this.#at !== -1; // the oldest already: stay on it
    if (this.#at === -1) this.#draft = input.value;
    this.#show(at);
    return true;
  }

  #forward(): boolean {
    const input = this.#input;
    if (this.#at === -1 || input.value.slice(input.selectionEnd).includes("\n")) return false;
    if (this.#at + 1 < this.#sent.length) this.#show(this.#at + 1);
    else {
      this.#at = -1;
      input.value = this.#draft;
    }
    return true;
  }

  #show(at: number): void {
    this.#at = at;
    this.#input.value = this.#sent[at];
    this.#input.setSelectionRange(this.#input.value.length, this.#input.value.length);
  }
}

/** Images pasted into the box, as thumbnails in `strip` (each with ✕), until the message goes with them. */
export class Pasted {
  #strip: HTMLElement;
  #say: Say;
  #images: { blob: Blob; url: string }[] = [];

  constructor(input: HTMLTextAreaElement, strip: HTMLElement, say: Say) {
    this.#strip = strip;
    this.#say = say;
    input.addEventListener("paste", (event) => {
      const data = event.clipboardData;
      const images = [...(data?.items ?? [])]
        .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
        .flatMap((item) => item.getAsFile() ?? []);
      if (images.length === 0) return;
      // an image alone: nothing to write in the box; copied from a page with its text, the text too
      if (!data!.types.includes("text/plain")) event.preventDefault();
      this.add(images);
    });
  }

  get count(): number {
    return this.#images.length;
  }

  /** More images for the message; past 8 (what a message takes, server.ts), none. */
  add(images: Blob[]): void {
    for (const blob of images.slice(0, Math.max(0, IMAGES - this.#images.length)))
      this.#images.push({ blob, url: URL.createObjectURL(blob) });
    this.#draw();
  }

  /** The images, for the message about to go; the box is cleared of them. */
  take(): Blob[] {
    const images = this.#images;
    this.#images = [];
    for (const image of images) URL.revokeObjectURL(image.url);
    this.#draw();
    return images.map((image) => image.blob);
  }

  #draw(): void {
    this.#strip.hidden = this.#images.length === 0;
    this.#strip.replaceChildren(
      ...this.#images.map((image) => {
        const thumb = document.createElement("span");
        thumb.className = "thumb";
        const picture = thumb.appendChild(document.createElement("img"));
        picture.src = image.url;
        picture.alt = "";
        const remove = thumb.appendChild(document.createElement("button"));
        remove.type = "button";
        remove.className = "unpaste";
        remove.textContent = "✕";
        remove.title = remove.ariaLabel = this.#say("removeImage");
        remove.addEventListener("click", () => {
          URL.revokeObjectURL(image.url);
          this.#images = this.#images.filter((other) => other !== image);
          this.#draw();
        });
        return thumb;
      }),
    );
  }
}
