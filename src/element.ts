// <acp-chat>: a chat panel for a page, talking to chatServer's routes (server.ts). No framework: a custom
// element with its own shadow DOM, so it drops into any page, plain HTML or one built with Vite, React,
// Svelte… The page sizes it, and colours it through CSS variables (--chat-bg, --chat-text, --chat-accent…;
// see STYLE), which default to the system's light or dark colours.
//
//   <acp-chat endpoint="/chat/"></acp-chat>
//   chat.cite = (ref) => ({ href, title }) or null   which [refs] in answers become numbered links
//   chat.refs = { pattern, link }                    words in answers that become links as written (2:255)
//   chat.context = () => "…"                         what the page shows now, sent with each message
//   chat.check = (passage, sources) => verdict       checks each right-to-left passage of a finished answer
//   <acp-chat maximizable>, chat.maximized            a button to make the chat bigger: a "maximize" event
//   (chatServer's `transcribe`)                      a microphone: speech written into the box, not sent
//   chat.start(context, question?, about?)           a new conversation about something, optionally asked
//   chat.reopen(key)                                 the latest saved chat about `key`; false when none
//   chat.send(text, { label, images })               asks, shown as `label`, with images to read
//   chat.renderApp = (data, { live, at, update })    draws what the app's tools show (chatServer.show)
//   chat.describeTool = (tool) => "…" | "" | null      the page's words for a tool call ("": hidden)
//   chat.styles = "…"                                CSS for what renderApp draws (inside the shadow DOM)
//   chat.strings = { send: "…" }                     the panel's words (English or French, from `lang`)
//   <acp-chat history="about">                       History lists the chats about the current subject
//
// Events: "answering" (`detail`: true while an answer is written), "send" (typed, about to go, `detail`:
// {text, images} the images pasted: cancelable, for a page that sends it its own way), "about", "tool",
// "maximize".
//
// In the message box, ↑ / ↓ go back through the messages sent from it, and images pasted (Ctrl+V) go with the
// next message (panel/composer.ts): neither is saved.
//
// A link goes to http or https (a new tab), or to `#…` in the page itself. Each tool call of an answer
// being written fires a "tool" event (`detail`: ToolEvent, what's known of it so far), so the page can
// follow along: open what a tool looked up, say. So do the calls of an answer the panel waited for (it went on
// while the page was away: a reload); calls shown from the history fire none.
//
// Text in a right-to-left script (Arabic, Hebrew…) runs right to left, each paragraph in the direction of
// its first words, and in the page's --chat-rtl-font at --chat-rtl-size where it sets them. Once an answer
// is written (or shown from the history), `check` sees each such passage with what the answer's tools
// returned, and its verdict is shown beside it: a model may retype a quote rather than copy it, so the page
// can say which quotes it found in its sources and which it didn't.
// With chatServer's `store`, chats are saved as they go: "History" lists them, and opening one shows it
// and goes on with it (its agent resumes it, remembering everything, when it can). Each time the chat
// shown changes, the element fires an "about" event with what it's about (`detail`: About or null).
//
// Served as is, types stripped, by chatServer at <prefix>element.js; a page with a build step can import
// "acp-chat/element" instead. Answers come from a model that reads text written by strangers, so they're
// shown as text with a little Markdown (links only to http and https), never as the model's own HTML.

import type { SessionOption } from "./agent.ts";
import type { AgentInfo, WireEvent } from "./server.ts";
import type { About, AnswerPart, ChatSummary, StoredChat } from "./store.ts";
import { ENGLISH, fill, stringsFor, type Strings } from "./strings.ts";
import { AnswerView } from "./panel/answer.ts";
import { Dictation } from "./panel/dictation.ts";
import type { ModelsState } from "./models.ts";
import { History } from "./panel/history.ts";
import { problem } from "./panel/http.ts";
import {
  CHECK_ICON,
  COPY_ICON,
  FAILED_ICON,
  HISTORY_ICON,
  MAXIMIZE_ICON,
  NEW_ICON,
  RESTORE_ICON,
  SEND_ICON,
  STOP_ICON,
  TO_END_ICON,
} from "./panel/icons.ts";
import { Pasted, Recall } from "./panel/composer.ts";
import { Queue, type Queued } from "./panel/queue.ts";
import { openModels } from "./panel/models.ts";
import { STYLE } from "./panel/style.ts";
import type {
  Check,
  Cite,
  DescribeTool,
  Refs,
  RenderApp,
  Say,
  SendOptions,
  ToolEvent,
} from "./panel/types.ts";

export type {
  AppContext,
  Check,
  Cite,
  DescribeTool,
  Refs,
  RenderApp,
  SendOptions,
  ToolEvent,
  Verdict,
} from "./panel/types.ts";
export { directionOf, markdown } from "./panel/markdown.ts";

export { ENGLISH, FRENCH } from "./strings.ts";
export type { Strings } from "./strings.ts";

/** Where the panel keeps the user's choices: localStorage, or the page's own (`chat.storage`). */
export type ChoiceStorage = Pick<Storage, "getItem" | "setItem">;

const AGENT_KEY = "acp-chat-agent";
/** Each agent's model and effort, as chosen last: `acp-chat-settings:<agent>` → {model: "sonnet"}. */
const SETTINGS_KEY = "acp-chat-settings:";
/**
 * Each agent's menus as last seen (`acp-chat-menus:<agent>`), shown at once while its conversation opens: in
 * localStorage always, not `storage` (not a choice; a model list can be long).
 */
const MENUS_KEY = "acp-chat-menus:";
const LABELS: Record<string, keyof Strings> = { model: "model", thought_level: "effort" };

/** A phone or tablet: a finger is the main pointer, and the keyboard on screen takes half of it. */
function touchScreen(): boolean {
  return typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
}

export class AcpChat extends HTMLElement {
  /** Which [refs] in answers become links (they stay plain text otherwise). */
  cite: Cite | null = null;
  /** Words in answers that become links as they're written. */
  refs: Refs | null = null;
  /** What the page shows now: sent with each message for the agent to read first (not shown in the chat). */
  context: (() => string) | null = null;
  /**
   * Where the user's choices are kept (the agent, each agent's model and effort), to be found again next time:
   * the page's localStorage when null. A page whose address changes (a server on a new port at each start)
   * gives one that outlives it. Read when the agents are listed, after the panel is in the page: set it then.
   */
  storage: ChoiceStorage | null = null;
  /** Checks the right-to-left passages of each finished answer; its verdicts show beside them. */
  check: Check | null = null;
  /**
   * CSS for what the page draws inside the panel (renderApp's cards): the panel's shadow DOM keeps the
   * page's own styles out, though its CSS variables come through.
   */
  get styles(): string {
    return this.#styles.textContent ?? "";
  }

  set styles(css: string) {
    this.#styles.textContent = css;
  }

  /** Draws what the app shows in answers (its tools' proposals, as cards); without it, they're not shown. */
  renderApp: RenderApp | null = null;
  /** The page's own words for tool calls. */
  describeTool: DescribeTool | null = null;
  #log: HTMLElement;
  #toEnd: HTMLButtonElement;
  #input: HTMLTextAreaElement;
  #send: HTMLButtonElement;
  #picker: HTMLSelectElement;
  #settings: HTMLElement;
  /** The agent's menus (agent, model, effort), opened from the pill under the message. */
  #choices: HTMLElement;
  /** The model list, opened above the message box. */
  #models: HTMLElement;
  /** The settings shown, to put back when a change fails. */
  #shown: SessionOption[] = [];
  #hint: HTMLElement;
  /** The server's id for the current conversation, once opened. */
  #session: string | null = null;
  /** The conversation being opened (its settings shown when it is); null when there's none yet. */
  #opening: Promise<string | null> | null = null;
  /** Bumped by every new conversation, so one still opening for an older one is dropped. */
  #generation = 0;
  /** The agent the conversation shown talks to (the menu may be on another while switching). */
  #agent = "";
  /** What the conversation is about: the agent gets it with the first message. Kept for "New chat". */
  #startedWith = "";
  /** What the conversation is about, as the page said (to find it again in the history). */
  #about: About | null = null;
  /** The saved chats, shown in place of the conversation. */
  #past: HTMLElement;
  #answering: AbortController | null = null;
  /** The server saves chats (it has a History). */
  #saving = false;
  #loaded = false;
  #styles: HTMLStyleElement;
  #history: History;
  #dictation: Dictation;
  #recall: Recall;
  #pasted: Pasted;
  #queue: Queue;
  #agentsLoaded: Promise<void> = Promise.resolve();
  /** The words shown: the page's language's, with the page's own changes. */
  #words: Strings = ENGLISH;
  #ownWords: Partial<Strings> = {};
  /** The page's language, for dates and times (the browser's when it says none). */
  #lang: string | undefined;
  #say: Say = (key, values) => fill(this.#words[key], values);

  constructor() {
    super();
    const root = this.attachShadow({ mode: "open" });
    // A header (the title, History, New chat, Maximise), the conversation, and the composer: one card with the
    // message, then the agent's settings folded into a pill (opening them), the microphone and Send.
    root.innerHTML = `<style>${STYLE}</style>
<div class="head" part="head">
  <span class="title"></span>
  <button type="button" class="icon history" hidden></button>
  <button type="button" class="icon new"></button>
  <button type="button" class="icon maximize" part="maximize" hidden></button>
</div>
<div class="log" role="log" aria-live="polite"><p class="hint"></p></div>
<div class="past" hidden></div>
<form>
  <button type="button" class="to-end" hidden></button>
  <div class="models" hidden></div>
  <div class="choices" hidden>
    <label class="setting"><span class="agent-label"></span><select class="agents"></select></label>
    <span class="settings"></span>
  </div>
  <div class="mic-setup" role="status" hidden></div>
  <div class="queued" hidden></div>
  <div class="card">
    <div class="pasted" hidden></div>
    <textarea rows="1" dir="auto"></textarea>
    <div class="row">
      <button type="button" class="pill" aria-haspopup="true" aria-expanded="false"><span class="pill-text"></span></button>
      <span class="grow"></span>
      <span class="mic-choice" hidden><select class="mic-language" part="mic-language"></select></span>
      <button type="button" class="icon mic" part="mic" hidden></button>
      <button type="submit" class="send"></button>
    </div>
  </div>
</form>`;
    this.#styles = root.appendChild(document.createElement("style"));
    this.#log = root.querySelector(".log")!;
    this.#hint = root.querySelector(".hint")!;
    this.#input = root.querySelector("textarea")!;
    this.#toEnd = root.querySelector(".to-end")!;
    // The ↓ while there's more below what's on screen: an answer grows without moving what's read.
    this.#log.addEventListener("scroll", () => this.#drawToEnd(), { passive: true });
    this.#toEnd.addEventListener("click", () =>
      this.#log.scrollTo({ top: this.#log.scrollHeight, behavior: "smooth" }),
    );
    this.#send = root.querySelector(".send")!;
    this.#picker = root.querySelector("select")!;
    this.#settings = root.querySelector(".settings")!;
    this.#models = root.querySelector(".models")!;
    this.#choices = root.querySelector(".choices")!;
    this.#recall = new Recall(this.#input);
    this.#pasted = new Pasted(this.#input, root.querySelector(".pasted")!, this.#say);
    this.#queue = new Queue(root.querySelector(".queued")!, this.#say, (message) => this.#takeBack(message));
    root.querySelector(".pill")!.addEventListener("click", () => this.#toggleChoices());
    this.#choices.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.#models.hidden) {
        this.#toggleChoices(false);
        root.querySelector<HTMLButtonElement>(".pill")!.focus();
      }
    });
    // a click outside the menus (and outside the model list they open) closes them
    document.addEventListener("click", (event) => {
      if (this.#choices.hidden) return;
      const path = event.composedPath();
      if (
        !path.includes(this.#choices) &&
        !path.includes(this.#models) &&
        !path.some((node) => (node as Element).classList?.contains("pill"))
      ) {
        this.#toggleChoices(false);
      }
    });
    this.#past = root.querySelector(".past")!;
    this.#history = new History({
      root,
      past: this.#past,
      log: this.#log,
      call: (method, path, body) => this.#call(method, path, body),
      say: this.#say,
      lang: () => this.#lang,
      note: (text, into) => this.#note(text, into),
      current: () => this.#session,
      about: () => this.#about,
      onlyAbout: () => this.getAttribute("history") === "about",
      agentLabel: (agent) =>
        this.#picker.querySelector<HTMLOptionElement>(`option[value="${CSS.escape(agent)}"]`)?.dataset
          .label ?? agent,
      open: (id) => this.openChat(id),
      deleted: () => this.start(this.#startedWith, undefined, this.#about ?? undefined),
    });
    this.#dictation = new Dictation({
      root,
      lang: () => this.#lang,
      input: this.#input,
      say: this.#say,
      note: (text) => this.#note(text),
      url: (path) => this.#url(path),
    });
    root.querySelector(".history")!.addEventListener("click", () => {
      if (!this.#history.shown) void this.showHistory();
      else this.#history.hide();
    });
    // A click anywhere else closes the model list (composedPath: the click may come from the page outside).
    document.addEventListener("click", (event) => {
      if (this.#models.hidden) return;
      const path = event.composedPath();
      if (
        !path.includes(this.#models) &&
        !path.some((node) => (node as Element).classList?.contains("model"))
      ) {
        this.#closeModels();
      }
    });

    root.querySelector("form")!.addEventListener("submit", (event) => {
      event.preventDefault();
      // while an answer is written, the button is Stop, or Send when something is typed (it then waits)
      if (this.#answering && !this.#hasTyped()) this.stop();
      else this.#typed();
    });
    this.#input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        this.#typed();
      }
    });
    this.#input.addEventListener("input", () => {
      if (this.#answering) this.#drawSend(!this.#hasTyped());
    });
    // A finger dragging the messages puts the keyboard away: you scroll back to read. (The log following an
    // answer as it's written doesn't, nor a mouse wheel.)
    this.#log.addEventListener("touchmove", () => this.#input.blur(), { passive: true });
    // Typing is coming: open the conversation now, so its settings show and the first answer starts sooner.
    this.#input.addEventListener("focus", () => {
      if (!this.#session && !this.#opening) this.#opening = this.#open();
    });
    root
      .querySelector(".new")!
      .addEventListener("click", () => this.start(this.#startedWith, undefined, this.#about ?? undefined));
    this.#picker.addEventListener("change", () => {
      try {
        this.#choiceStore().setItem(AGENT_KEY, this.#picker.value);
      } catch {
        // storage off: the choice lasts for this page only
      }
      // mid-chat: the same chat goes on with the other agent; before anything's asked, a fresh one
      if (!this.empty && this.#session) void this.#switchAgent(this.#session);
      else this.start(this.#startedWith, undefined, this.#about ?? undefined);
    });
  }

  /** The words the panel shows: the page's language's (English or French), with these changes. */
  get strings(): Strings {
    return this.#words;
  }

  set strings(changes: Partial<Strings>) {
    this.#ownWords = { ...changes };
    this.#drawWords();
  }

  /** The words in the panel's own markup, in the page's language. */
  #drawWords(): void {
    const lang = this.closest<HTMLElement>("[lang]")?.lang ?? document.documentElement.lang ?? "";
    this.#lang = lang || undefined;
    this.#words = { ...stringsFor(lang), ...this.#ownWords };
    const root = this.shadowRoot!;
    const say = this.#say;
    this.#input.setAttribute("aria-label", say("message"));
    this.#input.placeholder = say("placeholder");
    this.#picker.setAttribute("aria-label", say("agent"));
    this.#picker.title = say("agentTitle");
    root.querySelector(".title")!.textContent = this.getAttribute("heading") ?? say("chat");
    root.querySelector(".agent-label")!.textContent = say("agent");
    const iconWithLabel = (selector: string, svg: string, label: string) => {
      const button = root.querySelector<HTMLButtonElement>(selector)!;
      button.innerHTML = svg;
      button.title = label;
      button.setAttribute("aria-label", label);
    };
    iconWithLabel(".history", HISTORY_ICON, say("historyTitle"));
    iconWithLabel(".new", NEW_ICON, say("newChatTitle"));
    iconWithLabel(".to-end", TO_END_ICON, say("toEnd"));
    root.querySelector(".pill")!.setAttribute("aria-label", say("settingsMenu"));
    this.#drawSend(this.#answering !== null);
    this.#hint.textContent = this.getAttribute("hint") ?? say("hint");
  }

  connectedCallback(): void {
    if (this.#loaded) return;
    this.#loaded = true;
    this.#drawWords();
    // the page said it can give the chat more room: offer it
    if (this.hasAttribute("maximizable")) {
      const button = this.shadowRoot!.querySelector<HTMLButtonElement>(".maximize")!;
      button.hidden = false;
      button.addEventListener("click", () => (this.maximized = !this.maximized));
      this.#drawMaximize();
    }
    this.#agentsLoaded = this.#loadAgents();
  }

  /**
   * The chat made big, or back: the button shows it, and the page gets a "maximize" event (`detail`: the
   * new state) and decides what it means for its layout. Offered when the element has `maximizable`.
   */
  get maximized(): boolean {
    return this.hasAttribute("maximized");
  }

  set maximized(on: boolean) {
    if (on === this.maximized) return;
    this.toggleAttribute("maximized", on);
    this.#drawMaximize();
    this.dispatchEvent(new CustomEvent("maximize", { detail: on }));
  }

  #drawMaximize(): void {
    const button = this.shadowRoot!.querySelector<HTMLButtonElement>(".maximize")!;
    const on = this.maximized;
    button.innerHTML = on ? RESTORE_ICON : MAXIMIZE_ICON;
    button.title = this.#say(on ? "restore" : "maximize");
    button.setAttribute("aria-label", button.title);
    button.setAttribute("aria-pressed", String(on));
  }

  /** True while nothing has been asked in this conversation. */
  get empty(): boolean {
    return !this.#log.querySelector(".user");
  }

  /**
   * A new conversation about `context` (given to the agent with the first message); asks `question` if
   * given. `about` names what it's about, to find it again (reopen) and to show in the history.
   */
  start(context = "", question?: string, about?: About): void {
    this.#leave();
    this.#session = null;
    this.#generation++;
    this.#startedWith = context;
    this.#about = about ?? null;
    this.dispatchEvent(new CustomEvent("about", { detail: this.#about }));
    this.#history.hide();
    this.#log.replaceChildren(this.#hint);
    this.#hint.hidden = false;
    this.#opening = this.#open();
    if (question) void this.send(question);
    else this.focus();
  }

  focus(): void {
    this.#input.focus();
  }

  /** Stops the answer being written. */
  stop(): void {
    if (!this.#answering) return;
    if (this.#session) void this.#call("POST", `sessions/${this.#session}/cancel`, {}).catch(() => {});
    this.#answering.abort();
    this.#answering = null;
    this.#busy(false);
    // what was sent meanwhile comes back into the box, to send again or not
    const waiting = this.#queue.take();
    if (waiting) this.#takeBack(waiting);
  }

  /**
   * Sends a message and shows the answer as it comes; `label` is shown in its place (a ready-made
   * question's name), `images` go with it for the agent to read.
   */
  async send(text: string, options: SendOptions = {}): Promise<void> {
    text = text.trim();
    if (!text || this.#answering) return;
    const images = options.images ?? [];
    if (!options.label) this.#input.value = "";
    this.#hint.hidden = true;
    this.#mine(text, options.label, images.length);
    const bubble = this.#add("div", "agent");
    const thinking = bubble.appendChild(document.createElement("div"));
    thinking.className = "thinking";
    thinking.textContent = this.#say("thinking");
    // Sent: down to it and its "Thinking", wherever the log was (a long paste grew the box below and moved
    // the bottom away). The answer then grows below without moving what's read: the ↓ goes on with it.
    this.#log.scrollTop = this.#log.scrollHeight;
    this.#drawToEnd();
    let chat: string | null = null;
    const view = this.#view(bubble, thinking, true, Date.now(), () => chat);
    const calls = new Map<string, ToolEvent>();
    let context = "";
    try {
      context = this.context?.() ?? "";
    } catch (error) {
      console.error("acp-chat: context", error);
    }
    const answering = new AbortController();
    this.#answering = answering;
    this.#busy(true);
    const generation = this.#generation;
    const sent = Date.now();
    let failed = false;

    try {
      const session = this.#session ?? (await (this.#opening ??= this.#open()));
      if (!session || answering.signal.aborted) return; // stopped, or a new conversation started meanwhile
      chat = session;
      const body = JSON.stringify({
        text,
        ...(context ? { context } : {}),
        ...(options.label ? { label: options.label } : {}),
        ...(images.length > 0 ? { images: await Promise.all(images.map(encode)) } : {}),
      });
      const post = (id: string) => {
        chat = id;
        return fetch(this.#url(`sessions/${id}/messages`), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: answering.signal,
        });
      };
      let response = await post(session);
      if (response.status === 404) {
        // gone from the server (it restarted, saving nothing): go on in a new conversation, same subject
        this.#session = null;
        const fresh = await (this.#opening = this.#open());
        if (!fresh || answering.signal.aborted) return;
        response = await post(fresh);
      }
      if (!response.ok || !response.body) throw new Error(await problem(response));
      let pending = "";
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += value;
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          if (!line.trim()) continue;
          const event = JSON.parse(line) as WireEvent;
          this.#keepScrolled(() => {
            if (event.type === "text") {
              thinking.hidden = true;
              view.text(event.text, event.messageId);
            } else if (event.type === "tool") {
              // a tool at work: thinking again until the next text
              thinking.hidden = false;
              view.tool(event.id, event);
              const known = calls.get(event.id);
              const call: ToolEvent = {
                id: event.id,
                title: event.title || known?.title || "",
                status: event.status || known?.status || "",
                input: event.input ?? known?.input,
                output: event.output ?? known?.output,
              };
              calls.set(event.id, call);
              this.dispatchEvent(new CustomEvent<ToolEvent>("tool", { detail: call }));
            } else if (event.type === "refused") {
              view.refused(event.title);
            } else if (event.type === "app") {
              view.app(event.id, event.data);
            } else if (event.type === "end" && event.stopReason !== "end_turn") {
              if (event.stopReason === "cancelled") failed = true;
              this.#note(
                event.stopReason === "cancelled"
                  ? this.#say("stopped")
                  : this.#say("ended", { reason: event.stopReason }),
                bubble,
              );
            } else if (event.type === "error") {
              throw new Error(event.message);
            }
          });
        }
      }
    } catch (error) {
      // the connection lost ("Failed to fetch"), not an error the server sent: the answer may go on without
      // this page, and is shown once it's saved
      const goesOn =
        !answering.signal.aborted &&
        error instanceof TypeError &&
        chat !== null &&
        (await this.#goesOn(chat, text, sent, generation, bubble, answering.signal));
      if (goesOn) {
        // awaited (#awaitAnswer)
      } else if (answering.signal.aborted) this.#note(this.#say("stopped"), bubble);
      else {
        const line = bubble.appendChild(document.createElement("p"));
        line.className = "error";
        line.textContent = (error as Error).message;
        failed = true;
        // The next message goes to the same conversation: the server opens it again if its agent stopped
        // (from the saved chat), or the panel starts a new one if the server lost it.
      }
    } finally {
      thinking.remove();
      this.#verify(
        view,
        [...calls.values()].flatMap((call) => (call.output ? [call.output] : [])),
      );
      const answer = view.answer;
      if (answer) bubble.append(this.#copyButton(() => answer));
      if (this.#answering === answering) {
        this.#answering = null;
        this.#busy(false);
        if (failed) this.#queue.failed();
        else this.#sendQueued();
      }
    }
  }

  /**
   * Opens a conversation with the chosen agent, about what it was started with, with this agent's saved
   * model and effort; shows the settings it offers. Null when it failed (shown) or isn't wanted anymore.
   */
  async #open(): Promise<string | null> {
    const generation = this.#generation;
    await this.#agentsLoaded;
    const agent = this.#picker.value;
    if (!agent) return null;
    // The agent takes a moment to start: its menus as last seen meanwhile, dimmed, so nothing jumps.
    this.#showSettings(this.#lastMenus(agent), true);
    try {
      const created = (await this.#call("POST", "sessions", {
        agent,
        context: this.#startedWith,
        settings: this.#saved(agent),
        ...(this.#about ? { about: this.#about } : {}),
      })) as { id: string; settings: SessionOption[] };
      if (generation !== this.#generation) {
        void this.#call("DELETE", `sessions/${created.id}`).catch(() => {});
        return null;
      }
      this.#session = created.id;
      this.#agent = agent;
      this.#showSettings(created.settings);
      try {
        localStorage.setItem(MENUS_KEY + agent, JSON.stringify(created.settings));
      } catch {
        // storage off or full: the menus wait for the agent next time
      }
      return created.id;
    } catch (error) {
      if (generation === this.#generation) {
        this.#opening = null;
        this.#settings.replaceChildren();
        const line = this.#add("p", "error");
        line.textContent = (error as Error).message;
      }
      return null;
    }
  }

  /** An agent's menus as last seen; never seen: a model placeholder. */
  #lastMenus(agent: string): SessionOption[] {
    try {
      const saved = JSON.parse(localStorage.getItem(MENUS_KEY + agent) ?? "null") as SessionOption[] | null;
      if (Array.isArray(saved)) return saved;
    } catch {
      // storage off, or not ours
    }
    return [{ id: "model", name: this.#say("model"), category: "model", current: "…", values: [] }];
  }

  /** The menus; `waiting`: shown while the conversation opens, not usable yet. */
  #showSettings(settings: SessionOption[], waiting = false): void {
    if (!waiting) this.#shown = settings;
    this.#settings.replaceChildren();
    this.#settings.classList.toggle("waiting", waiting);
    this.#closeModels();
    for (const option of settings) {
      const label = this.#settings.appendChild(document.createElement("label"));
      label.className = "setting";
      const known = LABELS[option.category];
      label.append(known ? this.#say(known) : option.name);
      if (option.category === "model") {
        const button = label.appendChild(this.#modelButton(option));
        if (waiting) button.disabled = true;
        continue;
      }
      const select = label.appendChild(document.createElement("select"));
      for (const value of option.values) {
        const entry = select.appendChild(document.createElement("option"));
        entry.value = value.value;
        entry.textContent = value.name;
        if (value.description) entry.title = value.description;
      }
      select.value = option.current;
      select.disabled = waiting || this.#answering !== null;
      select.addEventListener("change", () => void this.#change(option, select.value, select));
    }
    this.#drawPill(settings);
  }

  async #change(option: SessionOption, value: string, control: { disabled: boolean }): Promise<void> {
    const session = this.#session;
    if (!session || value === option.current) return;
    control.disabled = true;
    try {
      const { settings } = (await this.#call("POST", `sessions/${session}/settings`, {
        id: option.id,
        value,
      })) as { settings: SessionOption[] };
      this.#save(this.#picker.value, option.category, value);
      if (session === this.#session) this.#showSettings(settings);
    } catch (error) {
      this.#showSettings(this.#shown);
      const known = LABELS[option.category];
      this.#note(
        this.#say("couldntChange", {
          setting: (known ? this.#say(known) : option.name).toLowerCase(),
          error: (error as Error).message,
        }),
      );
    }
  }

  /**
   * The model: a button opening a list to search, since an agent can offer dozens (opencode's providers),
   * with "Free only" when the agent says which are free.
   */
  #modelButton(option: SessionOption): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "model";
    const current = option.values.find((value) => value.value === option.current);
    button.textContent = current?.label ?? current?.name ?? option.current;
    button.title = this.#say("chooseAnother", { value: option.current });
    button.disabled = this.#answering !== null;
    button.setAttribute("aria-haspopup", "listbox");
    button.addEventListener("click", () => {
      if (this.#models.hidden)
        openModels(
          this.#models,
          option,
          button,
          this.#say,
          (value) => void this.#change(option, value, button),
          () => this.#closeModels(),
        );
      else this.#closeModels();
    });
    return button;
  }

  #closeModels(): void {
    this.#models.hidden = true;
    this.#models.replaceChildren();
    this.#settings.querySelector(".model")?.setAttribute("aria-expanded", "false");
  }

  /** The user's choices' storage: the page's, or the one it gave (`storage`). */
  #choiceStore(): ChoiceStorage {
    return this.storage ?? localStorage;
  }

  #saved(agent: string): Record<string, string> {
    try {
      return JSON.parse(this.#choiceStore().getItem(SETTINGS_KEY + agent) ?? "{}") as Record<string, string>;
    } catch {
      return {}; // storage off, or not ours
    }
  }

  #save(agent: string, category: string, value: string): void {
    try {
      this.#choiceStore().setItem(
        SETTINGS_KEY + agent,
        JSON.stringify({ ...this.#saved(agent), [category]: value }),
      );
    } catch {
      // storage off: the choice lasts for this conversation
    }
  }

  /**
   * Away from the chat shown (a new chat, another one opened). An answer still coming goes on, out of
   * sight, and is saved with its chat when it's done: the conversation stays open on the server (asking it
   * to forget it would stop the answer). Where chats aren't saved, nobody would see it: it's stopped.
   */
  #leave(): void {
    // messages waiting for the answer belong to this chat: back into the box
    const waiting = this.#queue.take();
    if (waiting) this.#takeBack(waiting);
    if (this.#answering && this.#saving) {
      this.#answering = null;
      this.#busy(false);
      return;
    }
    this.stop();
    if (this.#session) void this.#call("DELETE", `sessions/${this.#session}`).catch(() => {});
  }

  /** The latest saved chat about `key`, opened; false when there's none (or no saved chats here). */
  async reopen(key: string): Promise<boolean> {
    try {
      const { chats } = (await this.#call("GET", `chats?about=${encodeURIComponent(key)}`)) as {
        chats: ChatSummary[];
      };
      if (!chats[0]) return false;
      await this.openChat(chats[0].id);
      return true;
    } catch {
      return false;
    }
  }

  /** A saved chat: shown as it was, and ready to go on (resumed by its agent, or replayed to a new one). */
  async openChat(id: string): Promise<void> {
    // the chat shown: back to it as it is, still answering if it was
    if (id === this.#session) {
      this.#history.hide();
      return;
    }
    const { chat, answering } = (await this.#call("GET", `chats/${id}`)) as {
      chat: StoredChat;
      answering: boolean;
    };
    this.#leave();
    const generation = ++this.#generation;
    this.#history.hide();
    this.#startedWith = chat.context;
    this.#about = chat.about ?? null;
    this.dispatchEvent(new CustomEvent("about", { detail: this.#about }));
    if ([...this.#picker.options].some((option) => option.value === chat.agent && !option.disabled)) {
      this.#picker.value = chat.agent; // no change event: that would switch the agent
      this.#agent = chat.agent;
    }
    this.#log.replaceChildren(this.#hint);
    this.#hint.hidden = chat.messages.length > 0;
    for (const message of chat.messages) this.#showStored(message);
    this.#log.scrollTop = this.#log.scrollHeight;
    this.#session = id;
    if (answering) void this.#awaitAnswer(id, chat.messages.length, generation);
    this.#opening = (async () => {
      this.#showSettings(this.#lastMenus(chat.agent), true);
      try {
        const opened = (await this.#call("POST", `sessions/${id}/open`, {})) as {
          settings: SessionOption[];
          resumed: boolean;
        };
        if (generation !== this.#generation) return null;
        this.#showSettings(opened.settings);
        if (!opened.resumed) this.#note(this.#say("pickedUp"));
        return id;
      } catch (error) {
        if (generation === this.#generation) {
          this.#settings.replaceChildren();
          this.#note(this.#say("cantGoOn", { error: (error as Error).message }));
        }
        return null;
      }
    })();
  }

  /**
   * The chat shown, gone on with the agent now chosen: the same chat and history, the new agent given the
   * chat so far (it remembers none of it). If that fails, the menu goes back to the agent it has.
   */
  async #switchAgent(session: string): Promise<void> {
    const agent = this.#picker.value;
    const label = this.#picker.selectedOptions[0]?.textContent ?? agent;
    this.#showSettings(this.#lastMenus(agent), true);
    this.#picker.disabled = true;
    try {
      await this.#opening; // still opening on the server: wait for it
      const switched = (await this.#call("POST", `sessions/${session}/agent`, {
        agent,
        settings: this.#saved(agent),
      })) as { settings: SessionOption[] };
      if (session !== this.#session) return;
      this.#agent = agent;
      this.#showSettings(switched.settings);
      try {
        localStorage.setItem(MENUS_KEY + agent, JSON.stringify(switched.settings));
      } catch {
        // storage off or full
      }
      this.#note(this.#say("nowTalkingWith", { agent: label }));
    } catch (error) {
      if (session !== this.#session) return;
      this.#picker.value = this.#agent;
      this.#showSettings(this.#shown);
      this.#note(this.#say("couldntSwitch", { agent: label, error: (error as Error).message }));
    } finally {
      this.#picker.disabled = this.#answering !== null;
    }
  }

  /**
   * The connection lost while an answer was coming (the computer slept, its network changed: Chromium drops
   * every request then, even to this computer): where chats are saved, the server goes on answering and
   * saves the answer. If it got this message, the answer is awaited as when the chat is opened again
   * (`#awaitAnswer`), in place of the part shown so far; true then. False when the message never got there
   * (or chats aren't saved): the error is shown, and the message can be sent again.
   */
  async #goesOn(
    id: string,
    text: string,
    sent: number,
    generation: number,
    bubble: HTMLElement,
    stopped: AbortSignal,
  ): Promise<boolean> {
    if (!this.#saving) return false;
    const gone = () => stopped.aborted || generation !== this.#generation || id !== this.#session;
    // the connection may take a moment to come back
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1000));
      if (gone()) return false;
      let state: { chat: StoredChat; answering: boolean };
      try {
        state = (await this.#call("GET", `chats/${id}`)) as typeof state;
      } catch {
        continue;
      }
      if (gone()) return false;
      // this message, the last one asked (sent now: the same question asked before doesn't count; a minute
      // allowed for a server whose clock is behind)
      const asked = state.chat.messages.findLastIndex((message) => message.role === "user");
      const mine = state.chat.messages[asked];
      if (!mine || mine.text !== text || mine.at < sent - 60_000) return false;
      bubble.remove();
      void this.#awaitAnswer(id, asked + 1, generation);
      return true;
    }
    return false;
  }

  /**
   * An answer that went on without this page (it was reloaded, or opened the chat from the History while
   * the agent was still writing, or the connection was lost while it came): shown as being written, Stop working and Send waiting, and put in place
   * once it's saved. The server has no way to join an answer half-way, so it asks every couple of seconds.
   */
  async #awaitAnswer(id: string, shown: number, generation: number): Promise<void> {
    const bubble = this.#add("div", "agent");
    const thinking = bubble.appendChild(document.createElement("div"));
    thinking.className = "thinking";
    thinking.textContent = this.#say("stillAnswering");
    const waiting = new AbortController();
    this.#answering = waiting;
    this.#busy(true);
    const current = () => generation === this.#generation && !waiting.signal.aborted;
    try {
      while (current()) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (!current()) break;
        let state: { chat: StoredChat; answering: boolean };
        try {
          state = (await this.#call("GET", `chats/${id}`)) as typeof state;
        } catch {
          continue; // the server is restarting, say: ask again
        }
        if (state.answering || !current()) continue;
        bubble.remove();
        const arrived = state.chat.messages.slice(shown);
        for (const message of arrived) this.#showStored(message);
        // This answer was awaited here, not read from the history: its tool calls reach the page as live ones
        // do (a tool that opens something for the reader should open it now).
        arrived.forEach((message, at) => {
          if (message.role !== "agent") return;
          const tools = message.parts
            ? message.parts.flatMap((part) => ("tool" in part ? [part.tool] : []))
            : message.tools;
          tools.forEach((tool, index) => {
            if (tool.status === "refused") return;
            const detail: ToolEvent = {
              id: `${id}:${shown + at}:${index}`,
              title: tool.title,
              status: tool.status,
              ...(tool.input ? { input: tool.input } : {}),
              ...(tool.output !== undefined ? { output: tool.output } : {}),
            };
            this.dispatchEvent(new CustomEvent<ToolEvent>("tool", { detail }));
          });
        });
        break;
      }
    } finally {
      if (waiting.signal.aborted && generation === this.#generation) {
        thinking.remove();
        this.#note(this.#say("stopped"), bubble);
      }
      if (this.#answering === waiting) {
        this.#answering = null;
        this.#busy(false);
        if (!waiting.signal.aborted) this.#sendQueued();
      }
    }
  }

  /** The saved chats, in place of the conversation (History). */
  async showHistory(): Promise<void> {
    await this.#history.show();
  }

  /** A saved message, shown as it was. */
  #showStored(message: StoredChat["messages"][number]): void {
    if (message.role === "user") {
      this.#mine(message.text, message.label, message.images ?? 0);
      return;
    }
    const bubble = this.#add("div", "agent");
    const chat = this.#session;
    const view = this.#view(bubble, null, false, message.at, () => chat);
    // in order; chats saved before had the tools, then the text
    const parts: AnswerPart[] = message.parts ?? [
      ...message.tools.map((tool) => ({ tool })),
      ...(message.text ? [{ text: message.text }] : []),
    ];
    parts.forEach((part, index) => {
      if ("text" in part) view.text(part.text, `part-${index}`);
      else if ("app" in part) view.app(part.id, part.app);
      else if (part.tool.status === "refused") view.refused(part.tool.title);
      else view.tool(String(index), part.tool);
    });
    this.#verify(
      view,
      parts.flatMap((part) => ("tool" in part && part.tool.output ? [part.tool.output] : [])),
    );
    if (message.text) bubble.append(this.#copyButton(() => message.text));
    if (message.stopped)
      this.#note(
        message.stopped === "cancelled"
          ? this.#say("stopped")
          : this.#say("ended", { reason: message.stopped }),
        bubble,
      );
  }

  async #loadAgents(): Promise<void> {
    try {
      const { agents, transcribe, languages, models } = (await this.#call("GET", "agents")) as {
        agents: AgentInfo[];
        transcribe?: boolean;
        languages?: string[];
        models?: ModelsState;
      };
      // speech to text, when the server has an engine and the browser lets the page record (its models
      // offered for download when they aren't there yet)
      if (transcribe && typeof MediaRecorder !== "undefined" && navigator.mediaDevices)
        this.#dictation.offer(languages ?? [], models);
      let saved: string | null = null;
      try {
        saved = this.#choiceStore().getItem(AGENT_KEY);
      } catch {
        // storage off
      }
      for (const agent of agents) {
        // the local agent's name is words, in the page's language; the others' are names
        if (agent.id === "local") agent.label = this.#say("localAgent");
        const option = this.#picker.appendChild(document.createElement("option"));
        option.value = agent.id;
        option.dataset.label = agent.label;
        option.textContent = agent.available
          ? agent.label
          : this.#say(agent.notRunning ? "notRunning" : "notInstalled", { agent: agent.label });
        option.disabled = !agent.available;
      }
      // History, when the server saves chats
      void this.#call("GET", "chats").then(
        () => {
          this.#saving = true;
          this.shadowRoot!.querySelector<HTMLButtonElement>(".history")!.hidden = false;
        },
        () => {},
      );
      const usable = agents.filter((agent) => agent.available);
      this.#picker.value = usable.some((agent) => agent.id === saved) ? saved! : (usable[0]?.id ?? "");
      if (usable.length === 0) {
        // what to install, linked (in a new tab, or the system's browser in a desktop app)
        const links = agents.flatMap((agent) => {
          if (!agent.install || !agent.install.startsWith("https://")) return [];
          const link = document.createElement("a");
          link.href = agent.install;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent =
            agent.id === "claude" ? "Claude Code" : agent.id === "local" ? "llama.cpp" : agent.label;
          return [link];
        });
        const list = document.createElement("span");
        list.className = "install";
        list.append(...links.flatMap((link, n) => (n ? [" · ", link] : [link])));
        this.#hint.replaceChildren(
          this.#say("noAgent"),
          ...(links.length ? [document.createElement("br"), list] : []),
        );
      }
    } catch (error) {
      this.#hint.textContent = this.#say("unavailable", { error: (error as Error).message });
      this.#send.disabled = true;
    }
  }

  /**
   * What was typed, sent with the images pasted: the page gets a "send" event first (`detail`: {text, images}),
   * and may take the message over (preventDefault: to send it with images of its own, say). The box is emptied
   * either way. Images without a word: a question about them.
   */
  #typed(): void {
    const text = this.#input.value.trim();
    if (!text && this.#pasted.count === 0) return;
    const images = this.#pasted.take();
    this.#recall.sent(text);
    // on a phone the keyboard goes away, so the answer has the screen; a computer keeps typing in the box
    if (touchScreen()) this.#input.blur();
    if (this.#answering) {
      // sent when the answer ends (queue.ts)
      this.#queue.add({ text, images });
      this.#input.value = "";
      this.#drawSend(true);
      return;
    }
    this.#deliver(text, images);
  }

  /** Something in the box to send: text, or images pasted. */
  #hasTyped(): boolean {
    return this.#input.value.trim() !== "" || this.#pasted.count > 0;
  }

  /** The messages that waited for the answer, sent as one now that it ended. */
  #sendQueued(): void {
    const waiting = this.#queue.take();
    if (!waiting) return;
    // what's being typed meanwhile stays in the box (sending empties it)
    const typed = this.#input.value;
    this.#deliver(waiting.text, waiting.images);
    this.#input.value = typed;
  }

  /** Messages taken back from the queue, into the box before what's typed there. */
  #takeBack(message: Queued): void {
    this.#input.value = [message.text, this.#input.value.trim()].filter(Boolean).join("\n\n");
    if (message.images.length > 0) this.#pasted.add(message.images);
    if (this.#answering) this.#drawSend(!this.#hasTyped());
    this.#input.focus();
  }

  /** A message the user wrote, sent: the page's "send" event first, which may take it over. */
  #deliver(text: string, images: Blob[]): void {
    const event = new CustomEvent("send", { detail: { text, images }, cancelable: true });
    if (!this.dispatchEvent(event)) {
      this.#input.value = "";
      return;
    }
    if (!text && images.length > 0) text = this.#say(images.length > 1 ? "imagesQuestion" : "imageQuestion");
    void this.send(text, images.length > 0 ? { images } : {});
  }

  /** A message of the user's: its label if it has one (the text then in its tooltip), the images sent. */
  #mine(text: string, label: string | undefined, images: number): void {
    const mine = this.#add("div", "user");
    mine.dir = "auto";
    mine.textContent = label || text;
    if (label) mine.title = text;
    if (images > 0) {
      const note = mine.appendChild(document.createElement("span"));
      note.className = "images";
      note.textContent = ` · ${this.#say("images", { count: images })}`;
    }
    this.#keepScrolled(() => this.#log.append(this.#copyButton(() => text, true)));
  }

  /** An answer's layout, with the page's hooks; `chat`: the chat it's in, for saving changes to cards. */
  #view(
    bubble: HTMLElement,
    before: Element | null,
    live: boolean,
    at: number,
    chat: () => string | null,
  ): AnswerView {
    return new AnswerView(bubble, before, {
      cite: this.cite,
      refs: this.refs,
      say: this.#say,
      describe: this.describeTool,
      app: (data, id) =>
        this.renderApp?.(data, {
          live,
          at,
          update: async (changed, said) => {
            const where = chat();
            if (!where) throw new Error("no chat");
            await this.#call("PATCH", `chats/${where}/apps/${id}`, {
              data: changed,
              ...(said !== undefined ? { text: said } : {}),
            });
          },
        }) ?? null,
    });
  }

  /** Send, or Stop while an answer is being written: a round icon button. */
  #drawSend(busy: boolean): void {
    this.#send.innerHTML = busy ? STOP_ICON : SEND_ICON;
    this.#send.title = this.#say(busy ? "stop" : "send");
    this.#send.setAttribute("aria-label", this.#send.title);
    this.#send.classList.toggle("stop", busy);
  }

  /**
   * The pill under the message: the agent, its model and its effort, as chosen ("Codex · 6.2 Sol · High");
   * pressing it opens their menus above the composer.
   */
  #drawPill(settings: SessionOption[] = this.#shown): void {
    const parts = [this.#picker.selectedOptions[0]?.textContent ?? ""];
    for (const option of settings) {
      const value = option.values.find((candidate) => candidate.value === option.current);
      if (value || option.current) parts.push(value?.label ?? value?.name ?? option.current);
    }
    this.shadowRoot!.querySelector(".pill-text")!.textContent = parts.filter(Boolean).join(" · ");
  }

  #toggleChoices(open = this.#choices.hidden): void {
    this.#choices.hidden = !open;
    this.shadowRoot!.querySelector(".pill")!.setAttribute("aria-expanded", String(open));
    if (!open) this.#closeModels();
  }

  #busy(busy: boolean): void {
    this.#drawSend(busy);
    if (busy) this.#toggleChoices(false);
    this.#picker.disabled = busy;
    for (const control of this.#settings.querySelectorAll<HTMLSelectElement | HTMLButtonElement>(
      "select, button",
    )) {
      control.disabled = busy;
    }
    if (busy) this.#closeModels();
    this.dispatchEvent(new CustomEvent("answering", { detail: busy }));
  }

  /** "Copy", for a message: its text as written (an answer's Markdown as the agent wrote it). */
  #copyButton(text: () => string, mine = false): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = mine ? "copy mine" : "copy";
    const label = this.#say(mine ? "copyMine" : "copyAnswer");
    const show = (icon: string, title: string) => {
      button.innerHTML = icon;
      button.title = title;
      button.setAttribute("aria-label", title);
    };
    show(COPY_ICON, label);
    button.addEventListener("click", async () => {
      let copied = true;
      try {
        await navigator.clipboard.writeText(text());
      } catch {
        // the clipboard API refused (not a secure page, or the browser's policy): the old way, from the page
        // itself (a selection inside the shadow DOM isn't always copied)
        const field = document.createElement("textarea");
        field.value = text();
        field.setAttribute("readonly", "");
        field.style.cssText = "position: fixed; top: 0; left: 0; opacity: 0;";
        document.body.append(field);
        field.select();
        copied = document.execCommand("copy");
        field.remove();
      }
      show(copied ? CHECK_ICON : FAILED_ICON, this.#say(copied ? "copied" : "couldntCopy"));
      button.classList.add("done");
      button.classList.toggle("failed", !copied);
      setTimeout(() => {
        show(COPY_ICON, label);
        button.classList.remove("done", "failed");
      }, 1500);
    });
    return button;
  }

  #add(tag: string, className: string): HTMLElement {
    const element = document.createElement(tag);
    element.className = className;
    this.#keepScrolled(() => this.#log.append(element));
    return element;
  }

  #note(text: string, into: HTMLElement = this.#log): void {
    const line = document.createElement("p");
    line.className = "note";
    line.textContent = text;
    this.#keepScrolled(() => into.append(line));
  }

  /** The page's verdicts on an answer's passages, shown beside them; a failing check only means none. */
  #verify(view: AnswerView, sources: string[]): void {
    const check = this.check;
    if (!check) return;
    this.#keepScrolled(() => {
      try {
        view.verify(check, sources);
      } catch (error) {
        console.error("acp-chat: check", error);
      }
    });
  }

  /**
   * Runs a change to the log without moving what's read (an answer as it's written included): the ↓ shows
   * while there's more below. Only the user moves the log, and sending goes down once to the message.
   */
  #keepScrolled(change: () => void): void {
    change();
    this.#drawToEnd();
  }

  /** The ↓ over the box while the log has more below what's on screen. */
  #drawToEnd(): void {
    const log = this.#log;
    this.#toEnd.hidden = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  }

  #url(path: string): string {
    const endpoint = this.getAttribute("endpoint") ?? "/chat/";
    return endpoint.endsWith("/") ? endpoint + path : `${endpoint}/${path}`;
  }

  async #call(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await fetch(this.#url(path), {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(await problem(response));
    return response.status === 204 ? null : response.json();
  }
}

/** An image for a message: its type and its bytes in base64. */
async function encode(image: Blob): Promise<{ mimeType: string; data: string }> {
  const bytes = new Uint8Array(await image.arrayBuffer());
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return { mimeType: image.type || "image/jpeg", data: btoa(binary) };
}

if (!customElements.get("acp-chat")) customElements.define("acp-chat", AcpChat);
