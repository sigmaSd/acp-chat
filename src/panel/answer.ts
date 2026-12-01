// One answer in the panel (element.ts): its parts in the order they came (the agent's notes, its tool calls,
// what the app showed, the answer itself), each tool call a line to open. Built with text only.

import type { WireEvent } from "../server.ts";
import type { StoredTool } from "../store.ts";
import { markdown } from "./markdown.ts";
import type { Check, Cite, DescribeTool, Refs, Say } from "./types.ts";

const STATUS: Record<string, string> = { pending: "…", in_progress: "…", completed: "✓", failed: "✗" };

/**
 * An answer laid out in the order it came: a note from the agent ("I'll look up…"), its tool calls, then
 * the answer itself. A new message, or text after a tool call, starts a new text block; a text block
 * followed by a tool call is a step, shown small, as on its way to the answer. (The server saves answers
 * by the same rule: store.ts, AnswerRecord.)
 */
/** What an answer's layout takes from the page. */
export type ViewHooks = {
  cite: Cite | null;
  refs: Refs | null;
  say: Say;
  describe: DescribeTool | null;
  /** Draws what the app showed; null: nothing to draw. */
  app: (data: unknown, id: string) => Node | null;
};

export class AnswerView {
  #bubble: HTMLElement;
  /** New blocks go before it (the "Thinking" line), or at the end. */
  #before: Element | null;
  #cite: Cite | null;
  #refs: Refs | null;
  #hooks: ViewHooks;
  #blocks: (
    | { kind: "text"; element: HTMLElement; raw: string; step: boolean }
    | { kind: "tools"; element: HTMLUListElement }
    | { kind: "app"; element: HTMLElement }
  )[] = [];
  #message: string | undefined;
  #lines = new Map<string, ToolLine>();

  constructor(bubble: HTMLElement, before: Element | null, hooks: ViewHooks) {
    this.#bubble = bubble;
    this.#before = before;
    this.#cite = hooks.cite;
    this.#refs = hooks.refs;
    this.#hooks = hooks;
  }

  /** Something the app showed (a card), drawn by the page where it came. */
  app(id: string, data: unknown): void {
    let drawn: Node | null = null;
    try {
      drawn = this.#hooks.app(data, id);
    } catch (error) {
      console.error("acp-chat: renderApp", error);
    }
    if (!drawn) return;
    const element = this.#add("div");
    element.className = "app";
    element.append(drawn);
    this.#blocks.push({ kind: "app", element });
  }

  text(text: string, messageId?: string): void {
    const last = this.#blocks.at(-1);
    const sameMessage = messageId === undefined || this.#message === undefined || messageId === this.#message;
    if (messageId !== undefined) this.#message = messageId;
    if (last?.kind === "text" && sameMessage) {
      last.raw += text;
      last.element.innerHTML = markdown(last.raw, this.#cite, this.#refs);
      return;
    }
    const element = this.#add("div");
    element.className = "text";
    element.innerHTML = markdown(text, this.#cite, this.#refs);
    this.#blocks.push({ kind: "text", element, raw: text, step: false });
  }

  tool(id: string, event: Partial<StoredTool> & { title?: string; status?: string }): void {
    let line = this.#lines.get(id);
    if (!line) {
      line = new ToolLine(this.#tools().appendChild(document.createElement("li")), this.#hooks);
      this.#lines.set(id, line);
    }
    line.update({
      type: "tool",
      id,
      title: event.title ?? "",
      status: event.status ?? "",
      input: event.input,
      output: event.output,
    });
  }

  refused(title: string): void {
    const item = this.#tools().appendChild(document.createElement("li"));
    item.className = "refused";
    item.textContent = this.#hooks.say("refused", { tool: toolName(title) });
  }

  /** Marks each right-to-left passage the check has a verdict on. Built with text only. */
  verify(check: Check, sources: string[]): void {
    for (const block of this.#blocks) {
      if (block.kind !== "text") continue;
      for (const passage of block.element.querySelectorAll<HTMLElement>(".ar")) {
        const verdict = check(passage.textContent ?? "", sources);
        if (!verdict) continue;
        const safe = verdict.href && /^(#|https?:\/\/)/.test(verdict.href) ? verdict.href : null;
        const mark = document.createElement(safe ? "a" : "span");
        mark.className = verdict.ok ? "check ok" : "check warn";
        mark.dir = "ltr";
        mark.textContent = `${verdict.ok ? "✓" : "⚠"}${verdict.note ? ` ${verdict.note}` : ""}`;
        if (verdict.title) mark.title = verdict.title;
        if (safe) {
          mark.setAttribute("href", safe);
          if (!safe.startsWith("#")) Object.assign(mark, { target: "_blank", rel: "noopener noreferrer" });
        }
        passage.after(mark);
      }
    }
  }

  /** The answer's own text, as written: the text blocks that aren't steps. */
  get answer(): string {
    return this.#blocks
      .flatMap((block) => (block.kind === "text" && !block.step ? [block.raw.trim()] : []))
      .filter(Boolean)
      .join("\n\n");
  }

  /** The tool list to add to: the last block if it's one, else a new one (the text before it is a step). */
  #tools(): HTMLUListElement {
    const last = this.#blocks.at(-1);
    if (last?.kind === "tools") return last.element;
    if (last?.kind === "text") {
      last.step = true;
      last.element.className = "text step";
    }
    const element = this.#add("ul") as HTMLUListElement;
    element.className = "tools";
    this.#blocks.push({ kind: "tools", element });
    return element;
  }

  #add(tag: string): HTMLElement {
    return this.#bubble.insertBefore(document.createElement(tag), this.#before);
  }
}

/** How much of a tool's answer shows when its line is opened. */
const SHOWN = 6000;

/**
 * One tool call in an answer: a line with its state, its name and its main argument ("✓ digest: thread
 * hn/123"); clicking it opens what it was asked and its answer.
 * Built with text only: the arguments and answers can hold anything.
 */
class ToolLine {
  #summary: HTMLElement;
  #call: HTMLElement;
  #title = "";
  #status = "";
  #input: Record<string, unknown> | undefined;
  #output: string | undefined;

  #item: HTMLLIElement;
  #hooks: ViewHooks;

  constructor(item: HTMLLIElement, hooks: ViewHooks) {
    this.#item = item;
    this.#hooks = hooks;
    const details = item.appendChild(document.createElement("details"));
    this.#summary = details.appendChild(document.createElement("summary"));
    this.#call = details.appendChild(document.createElement("div"));
    this.#call.className = "call";
  }

  update(event: Extract<WireEvent, { type: "tool" }>): void {
    // an update may carry only part of it: keep what came before
    this.#title = event.title || this.#title || this.#hooks.say("aTool");
    this.#status = event.status || this.#status;
    this.#input = event.input ?? this.#input;
    this.#output = event.output ?? this.#output;

    // the page's own words for it, if it has some ("" hides the line: a card says it already)
    let described: string | null | undefined;
    try {
      described = this.#hooks.describe?.({
        id: event.id,
        title: this.#title,
        status: this.#status,
        input: this.#input,
        output: this.#output,
      });
    } catch (error) {
      console.error("acp-chat: describeTool", error);
    }
    this.#item.hidden = described === "";
    const argument = this.#input && !described ? argumentsLine(this.#input) : "";
    this.#summary.replaceChildren(`${STATUS[this.#status] ?? "·"} ${described || toolName(this.#title)}`);
    if (argument) {
      const arg = this.#summary.appendChild(document.createElement("span"));
      arg.className = "arg";
      arg.textContent = ` ${argument.length > 80 ? `${argument.slice(0, 79)}…` : argument}`;
    }
    const asked = this.#input ? JSON.stringify(this.#input, null, 2) : "";
    const answer =
      this.#output ??
      (this.#status === "completed" || this.#status === "failed" ? "" : this.#hooks.say("notYet"));
    const parts: HTMLElement[] = [];
    const part = (label: string, text: string) => {
      parts.push(Object.assign(document.createElement("b"), { textContent: label }));
      parts.push(Object.assign(document.createElement("pre"), { textContent: text }));
    };
    const say = this.#hooks.say;
    if (asked) part(say("asked"), asked);
    if (answer) {
      part(
        say("answer"),
        answer.length > SHOWN
          ? `${answer.slice(0, SHOWN)}\n${say("moreCharacters", { count: answer.length - SHOWN })}`
          : answer,
      );
    }
    this.#call.replaceChildren(...parts);
  }
}

/** A call's arguments on one line: the values, as they'd be typed (`hn/123`, `2026-11-30, hn`). */
function argumentsLine(input: Record<string, unknown>): string {
  return Object.values(input)
    .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
    .join(", ")
    .replace(/\s+/g, " ");
}

/** `mcp__digest__thread` (Claude), `mcp.digest.thread` (Codex) → `digest: thread`. */
export function toolName(title: string): string {
  return title.replace(/^mcp(?:__|\.)/, "").replace(/^([\w-]+)(?:__|\.)(\w)/, "$1: $2");
}
