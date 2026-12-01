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
// Events: "answering" (`detail`: true while an answer is written), "send" (typed, about to go: cancelable,
// for a page that sends it its own way), "about", "tool", "maximize".
//
// A link goes to http or https (a new tab), or to `#…` in the page itself. Each tool call of an answer
// being written fires a "tool" event (`detail`: ToolEvent, what's known of it so far), so the page can
// follow along: open what a tool looked up, say. Calls shown from the history fire none.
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
import type { About, AnswerPart, ChatSummary, StoredChat, StoredTool } from "./store.ts";
import { ENGLISH, fill, stringsFor, type Strings } from "./strings.ts";

export { ENGLISH, FRENCH } from "./strings.ts";
export type { Strings } from "./strings.ts";

/** Fills in one of the panel's words. */
type Say = (key: keyof Strings, values?: Record<string, string | number>) => string;

/** A ref the page knows, as a link. */
export type Cite = (ref: string) => { href: string; title?: string } | null;

/**
 * Words the page links where they're written: every match of `pattern` (in the answer's text, escaped as
 * HTML) whose `link` isn't null.
 */
export type Refs = { pattern: RegExp; link: (match: string) => { href: string; title?: string } | null };

/** What the page says of a passage: found (ok) or not, in a few words, maybe with a link (http(s) or #…). */
export type Verdict = { ok: boolean; note: string; href?: string; title?: string };
// (an empty note shows the mark alone: ✓, its title saying more)

/**
 * Checks a right-to-left passage of a finished answer against `sources`, what the answer's tools returned
 * (as text). Null: nothing to say (not a quote).
 */
export type Check = (passage: string, sources: string[]) => Verdict | null;

/** A tool call as known so far: each update adds to what came before. */
export type ToolEvent = {
  id: string;
  title: string;
  status: string;
  input?: Record<string, unknown>;
  output?: string;
};

/**
 * The page's own words for a tool call ("💊 Drugs: amoxicillin"): a string to show instead of the call's name
 * and arguments, "" to hide it (a card shows it already), null to leave it as it is.
 */
export type DescribeTool = (tool: ToolEvent) => string | null | undefined;

/** Where something the app showed is drawn, and what the page can do with it. */
export type AppContext = {
  /** Shown as it comes (true), or from the history (false: what it proposed may no longer apply). */
  live: boolean;
  /** When it was shown (ms), as saved: a page can treat an old one differently. */
  at: number;
  /**
   * Saves a change to it with the chat (a card applied: what was done), and `said`, what it is now in
   * words for an agent picking the chat up afresh. Fails when the chat isn't saved.
   */
  update(data: unknown, said?: string): Promise<void>;
};

/** Draws what the app showed in an answer (chatServer's `show`: a tool's proposal, as a card). */
export type RenderApp = (data: unknown, context: AppContext) => Node | null;

/** A message sent by the page: shown as `label` if given; `images` go with it, for the agent to read. */
export type SendOptions = { label?: string; images?: Blob[] };

const AGENT_KEY = "acp-chat-agent";
/** The dictation language last picked ("" for Auto). */
const DICTATION_KEY = "acp-chat-dictation-language";
/** Each agent's model and effort, as chosen last: `acp-chat-settings:<agent>` → {model: "sonnet"}. */
const SETTINGS_KEY = "acp-chat-settings:";
/** Each agent's menus as last seen (`acp-chat-menus:<agent>`), shown at once while its conversation opens. */
const MENUS_KEY = "acp-chat-menus:";
const LABELS: Record<string, keyof Strings> = { model: "model", thought_level: "effort" };
/** "Free only" in the model list, as left last. */
const FREE_KEY = "acp-chat-free-only";

const STYLE = `
:host { display: flex; flex-direction: column; min-height: 0; font: inherit; color: var(--chat-text, CanvasText);
  background: var(--chat-bg, Canvas);
  --_muted: var(--chat-muted, color-mix(in srgb, currentColor 60%, transparent));
  --_line: var(--chat-line, color-mix(in srgb, currentColor 16%, transparent));
  --_surface: var(--chat-surface, color-mix(in srgb, currentColor 4%, var(--chat-bg, Canvas)));
  --_accent: var(--chat-accent, LinkText);
  --_accent-soft: var(--chat-accent-soft, color-mix(in srgb, var(--_accent) 14%, var(--chat-bg, Canvas)));
  --_error: var(--chat-error, #b3261e); }
[hidden] { display: none !important; }
.log { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 1rem;
  display: flex; flex-direction: column; gap: 1rem; }
.hint { margin: auto; max-width: 22rem; text-align: center; color: var(--_muted); font-size: .9rem; }
.check { display: inline-block; margin-inline: .3em; padding: 0 .4rem; border: 1px solid currentColor; border-radius: 999px;
  font: 600 .7rem/1.35 system-ui, sans-serif; vertical-align: middle; white-space: nowrap; text-decoration: none;
  color: var(--_accent); }
.check.warn { color: var(--_error); }
a.check:hover { background: var(--_accent-soft); }
.rtl { font-family: var(--chat-rtl-font, inherit); font-size: var(--chat-rtl-size, 1em); line-height: 1; }
/* Lines with right-to-left words get room for them, all alike (the words themselves don't push lines apart) */
.agent p:has(.rtl), .agent li:has(.rtl) { line-height: 2.1; }
/* A quoted line (vocalized right-to-left text): a line of its own, right to left, in the page's quote size */
.agent .quote { display: block; margin: .35em 0; font-size: var(--chat-quote-size, 1.25em); line-height: 2;
  font-family: var(--chat-rtl-font, inherit); }
.agent .quote .rtl { font-size: 1em; }
/* Emphasis on right-to-left words: in the accent colour (fonts for them often have no bold, and a faked one
   smears their marks) */
strong .rtl { font-synthesis: none; color: var(--_accent); }
.user { align-self: flex-end; max-width: 85%; padding: .5rem .8rem; border-radius: 14px 14px 4px 14px;
  background: var(--_accent-soft); white-space: pre-wrap; overflow-wrap: anywhere; }
.agent { line-height: 1.55; overflow-wrap: anywhere; }
.mic { gap: .25rem; }
/* a narrow panel: the settings pill gives way (its text ends in …), the buttons keep their size */
.card > .row .pill { min-width: 0; }
.card > .row .mic, .card > .row .mic-choice, .card > .row .send { flex-shrink: 0; }
/* the language choice: a pill like the settings one, its ▾ drawn at the end of the text whichever way the page
   runs (a native select puts its arrow on the right even in Arabic) */
.mic-choice { position: relative; display: inline-flex; flex-shrink: 0; }
.mic-choice::after { content: "▾"; position: absolute; inset-inline-end: .55rem; top: 50%; transform: translateY(-50%);
  font-size: .7rem; color: var(--_muted); pointer-events: none; }
.mic-language { appearance: none; -webkit-appearance: none; max-width: 7.5rem; padding-block: .22rem;
  padding-inline: .65rem 1.4rem; font-size: .78rem; color: var(--_muted); background: var(--chat-bg, Canvas);
  border: 1px solid var(--_line); border-radius: 999px; cursor: pointer; }
.mic-language:hover, .mic-language:focus-visible { color: var(--chat-text, CanvasText); border-color: var(--_muted); outline: none; }
.mic.recording { color: var(--_error);
  box-shadow: 0 0 0 calc(var(--level, 0) * 7px) color-mix(in srgb, var(--_error) 30%, transparent); }
.mic .time { font-size: .75rem; font-variant-numeric: tabular-nums; }
.mic.working { cursor: progress; animation: pulse 1.2s ease-in-out infinite; }
.copy { display: inline-flex; align-items: center; justify-content: center; color: var(--_muted); background: none;
  border: 0; padding: .25rem; border-radius: 6px; cursor: pointer; }
.copy svg { width: 15px; height: 15px; }
.copy.failed { color: var(--_error); }
.copy:hover { color: var(--chat-text, CanvasText); background: var(--_surface); }
.copy.mine { align-self: flex-end; margin-top: -.85rem; }
.agent > .copy { margin: .25rem 0 0 -.3rem; }
/* with a mouse: shown on the message it copies; on a touch screen, always */
@media (hover: hover) {
  .copy { opacity: 0; transition: opacity .15s; }
  .user:hover + .copy, .agent:hover > .copy, .copy:hover, .copy:focus-visible, .copy.done { opacity: 1; }
}
.agent > .text > :first-child { margin-top: 0; }
.agent > .text > :last-child { margin-bottom: 0; }
.agent > .step { font-size: .84rem; color: var(--_muted); margin-bottom: .25rem; }
.agent > .tools + .text { margin-top: .35rem; }
/* what the app shows (a card): its own markup, given room */
.agent > .app { margin: .5rem 0; }
.user .images { color: var(--_muted); font-size: .85em; }
.agent p, .agent ul, .agent ol, .agent pre { margin: .55em 0; }
.agent ul, .agent ol { padding-inline-start: 1.3em; }
.agent li { margin: .15em 0; }
.agent a { color: var(--_accent); }
.agent code { font-size: .88em; background: var(--_surface); border: 1px solid var(--_line); border-radius: 4px;
  padding: 0 .25em; }
.agent pre { overflow-x: auto; padding: .55rem .7rem; background: var(--_surface); border: 1px solid var(--_line);
  border-radius: 8px; font-size: .85em; }
.agent pre code { background: none; border: 0; padding: 0; }
.agent .table { overflow-x: auto; margin: .55em 0; }
.agent table { border-collapse: collapse; font-size: .92em; }
.agent th, .agent td { border: 1px solid var(--_line); padding: .3rem .55rem; vertical-align: top; text-align: start; }
.agent th { background: var(--_surface); font-weight: 600; }
.cites { font-size: .68em; line-height: 0; margin-left: .1em; }
.cite { font-weight: 600; text-decoration: none; }
.cite + .cite::before { content: ","; margin-right: .1em; color: var(--_muted); }
.tools { list-style: none; margin: 0 0 .45rem; padding: 0; font-size: .78rem; color: var(--_muted); }
.tools li { margin: .1rem 0; }
.tools .refused { color: var(--_error); }
.tools summary { cursor: pointer; list-style: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tools summary::-webkit-details-marker { display: none; }
.tools summary:hover { color: var(--chat-text, CanvasText); }
.tools .arg { opacity: .75; }
.tools .call { margin: .3rem 0 .5rem 1rem; padding: .45rem .6rem; border: 1px solid var(--_line); border-radius: 8px;
  background: var(--_surface); color: var(--chat-text, CanvasText); }
.tools .call b { display: block; font-size: .72rem; font-weight: 600; color: var(--_muted); margin: .25rem 0 .15rem; }
.tools .call b:first-child { margin-top: 0; }
.tools .call pre { margin: 0; max-height: 14rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere;
  font-size: .75rem; }
.thinking { color: var(--_muted); font-size: .85rem; }
.thinking::after { content: "…"; display: inline-block; animation: pulse 1.2s ease-in-out infinite; }
@keyframes pulse { 50% { opacity: .2; } }
.note { margin: .4rem 0 0; font-size: .78rem; color: var(--_muted); }
.error { margin: .4rem 0 0; font-size: .85rem; color: var(--_error); }
.head { display: flex; align-items: center; gap: .15rem; padding: .45rem .6rem .45rem .9rem;
  border-bottom: 1px solid var(--_line); }
.head .title { flex: 1; font-weight: 600; font-size: .95rem; }
form { position: relative; display: flex; flex-direction: column; padding: .2rem .6rem .6rem; }
/* the composer: the message, then the settings pill, the microphone and Send, in one card */
.card { display: flex; flex-direction: column; gap: .25rem; padding: .35rem .4rem .4rem; border: 1px solid var(--_line);
  border-radius: 16px; background: var(--_surface); }
.card:focus-within { border-color: color-mix(in srgb, var(--_accent) 55%, var(--_line)); }
.grow { flex: 1; }
.pill { display: inline-flex; align-items: center; gap: .3rem; max-width: 70%; padding: .22rem .65rem; font-size: .78rem;
  color: var(--_muted); background: var(--chat-bg, Canvas); border: 1px solid var(--_line); border-radius: 999px;
  cursor: pointer; }
.pill::after { content: "▾"; font-size: .7rem; }
.pill:hover, .pill[aria-expanded="true"] { color: var(--chat-text, CanvasText); border-color: var(--_muted); }
.pill-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* the agent's menus, opened from the pill: above the composer */
.choices { position: absolute; inset-inline: .6rem; bottom: calc(100% - .1rem); z-index: 1; display: flex; flex-wrap: wrap;
  align-items: center; gap: .5rem .9rem; padding: .6rem .7rem; background: var(--chat-bg, Canvas);
  border: 1px solid var(--_line); border-radius: 12px; box-shadow: 0 -8px 28px rgb(0 0 0 / .18); }
.model { max-width: 12rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left;
  background: var(--chat-bg, Canvas); border: 1px solid var(--_line); border-radius: 8px; padding: .28rem .55rem;
  cursor: pointer; }
.model::after { content: " ▾"; color: var(--_muted); }
.model:disabled { cursor: default; opacity: .6; }
.models { position: absolute; left: .6rem; right: .6rem; bottom: calc(100% - .2rem); z-index: 2; display: flex;
  flex-direction: column; gap: .4rem; max-height: min(26rem, 60vh); padding: .5rem; background: var(--chat-bg, Canvas);
  border: 1px solid var(--_line); border-radius: 12px; box-shadow: 0 -8px 28px rgb(0 0 0 / .18); }
.models input[type=search] { font: inherit; font-size: .88rem; color: inherit; padding: .4rem .6rem;
  background: var(--_surface); border: 1px solid var(--_line); border-radius: 8px; }
.models .free { display: flex; align-items: center; gap: .35rem; font-size: .8rem; color: var(--_muted); }
.models ul { list-style: none; margin: 0; padding: 0; overflow-y: auto; overscroll-behavior: contain; }
.models li { display: flex; align-items: baseline; gap: .45rem; padding: .35rem .5rem; border-radius: 7px;
  cursor: pointer; font-size: .86rem; }
.models li.active { background: var(--_accent-soft); }
.models li[aria-selected="true"] .name { font-weight: 650; }
.models li[aria-selected="true"] .name::after { content: " ✓"; color: var(--_accent); }
.models .id { margin-left: auto; font-size: .72rem; color: var(--_muted); overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; min-width: 0; }
.models .tag { font-size: .68rem; font-weight: 600; color: var(--_accent);
  border: 1px solid currentColor; border-radius: 999px; padding: 0 .4rem; }
.models li.empty { cursor: default; color: var(--_muted); }
textarea { font: inherit; color: inherit; resize: none; min-height: 2.6rem; max-height: 12rem; field-sizing: content;
  padding: .4rem .45rem; background: transparent; border: 0; outline: none; }
/* empty, the box runs the page's way (dir="auto" alone would set its placeholder left to right) */
textarea:placeholder-shown { unicode-bidi: isolate; direction: inherit; }
.row { display: flex; align-items: center; gap: .3rem; }
.past { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: .8rem 1rem; }
.past-head { display: flex; align-items: center; gap: .35rem; margin-bottom: .6rem; }
.icon { display: inline-flex; align-items: center; justify-content: center; color: var(--_muted); background: none;
  border: 0; border-radius: 7px; padding: .3rem; cursor: pointer; }
.icon svg { width: 16px; height: 16px; }
.icon:hover { color: var(--chat-text, CanvasText); background: var(--_surface); }
.past ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .35rem; }
.past li { position: relative; display: flex; align-items: stretch; gap: .2rem; }
.past .group { margin: .8rem 0 .35rem; font-size: .72rem; font-weight: 600; letter-spacing: .06em; text-transform: uppercase;
  color: var(--_muted); }
.past .group:first-of-type { margin-top: .2rem; }
.past .top { display: flex; align-items: center; gap: .45rem; min-width: 0; }
.past .spinner { flex: none; width: 11px; height: 11px; border-radius: 50%; border: 2px solid var(--_line);
  border-top-color: var(--_accent); animation: spin .8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .past .spinner { animation-duration: 3s; } }
.past .more { align-self: center; opacity: .55; }
.past li:hover .more, .past li:focus-within .more, .past .more[aria-expanded="true"] { opacity: 1; }
.past .rename { font: inherit; font-size: .9rem; color: inherit; min-width: 0; flex: 1; padding: .1rem .3rem;
  background: var(--chat-bg, Canvas); border: 1px solid var(--_accent); border-radius: 6px; }
.past .menu { position: absolute; right: 0; top: calc(100% - .2rem); z-index: 2; min-width: 11rem; display: flex;
  flex-direction: column; padding: .3rem; background: var(--chat-bg, Canvas); border: 1px solid var(--_line);
  border-radius: 10px; box-shadow: 0 10px 28px rgb(0 0 0 / .22); }
.past .menu button { display: flex; justify-content: space-between; gap: 1rem; font: inherit; font-size: .85rem;
  color: inherit; text-align: left; background: none; border: 0; border-radius: 7px; padding: .35rem .55rem;
  cursor: pointer; }
.past .menu button:hover, .past .menu button:focus-visible { background: var(--_surface); outline: none; }
.past .menu kbd { font: inherit; font-size: .75rem; color: var(--_muted); }
.past .menu .danger { color: var(--_error); }
.past .menu hr { border: 0; border-top: 1px solid var(--_line); margin: .25rem 0; width: 100%; }
.past li.dragging { opacity: .45; }
.past li.drop-before::before, .past li.drop-after::after { content: ""; position: absolute; left: 0; right: 0;
  height: 2px; background: var(--_accent); border-radius: 1px; }
.past li.drop-before::before { top: -.25rem; }
.past li.drop-after::after { bottom: -.25rem; }
.past li[data-sure="1"] .open { border-color: var(--_error); }
.past .open { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: .1rem; text-align: left; font: inherit;
  color: inherit; padding: .45rem .65rem; background: var(--_surface); border: 1px solid var(--_line);
  border-radius: 10px; cursor: pointer; }
.past .open:hover { border-color: var(--_muted); }
.past li.current .open { border-color: var(--_accent); }
.past .title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: .9rem; }
.past .meta { font-size: .74rem; color: var(--_muted); }
.settings { display: contents; }
.settings.waiting .setting { opacity: .55; }
.setting { display: inline-flex; align-items: center; gap: .3rem; font-size: .75rem; color: var(--_muted); }
select, button { font: inherit; font-size: .82rem; color: inherit; }
select { max-width: 10rem; text-overflow: ellipsis; }
select { background: var(--chat-bg, Canvas); border: 1px solid var(--_line); border-radius: 8px; padding: .28rem .45rem; }
/* Send: a round button; Stop while an answer is being written */
.send { display: inline-flex; align-items: center; justify-content: center; width: 2rem; height: 2rem; padding: 0;
  border: 0; border-radius: 50%; cursor: pointer; color: var(--chat-bg, Canvas); background: var(--_accent); }
.send svg { width: 16px; height: 16px; }
.send.stop { color: var(--chat-text, CanvasText); background: var(--chat-bg, Canvas); box-shadow: inset 0 0 0 1px var(--_line); }
.send:disabled { opacity: .5; cursor: default; }
`;

export class AcpChat extends HTMLElement {
  /** Which [refs] in answers become links (they stay plain text otherwise). */
  cite: Cite | null = null;
  /** Words in answers that become links as they're written. */
  refs: Refs | null = null;
  /** What the page shows now: sent with each message for the agent to read first (not shown in the chat). */
  context: (() => string) | null = null;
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
  /** The next refresh of the History's spinners. */
  #historyTimer: ReturnType<typeof setTimeout> | undefined;
  #loaded = false;
  #styles: HTMLStyleElement;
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
  <div class="models" hidden></div>
  <div class="choices" hidden>
    <label class="setting"><span class="agent-label"></span><select class="agents"></select></label>
    <span class="settings"></span>
  </div>
  <div class="card">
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
    this.#send = root.querySelector(".send")!;
    this.#picker = root.querySelector("select")!;
    this.#settings = root.querySelector(".settings")!;
    this.#models = root.querySelector(".models")!;
    this.#choices = root.querySelector(".choices")!;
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
    this.#past.addEventListener("click", (event) => {
      if (!(event.target as Element).closest(".menu, .more")) this.#closeMenus();
    });
    root.querySelector(".history")!.addEventListener("click", () => {
      if (this.#past.hidden) void this.showHistory();
      else this.#hideHistory();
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
      if (this.#answering) this.stop();
      else this.#typed();
    });
    this.#input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        if (!this.#answering) this.#typed();
      }
    });
    // Typing is coming: open the conversation now, so its settings show and the first answer starts sooner.
    this.#input.addEventListener("focus", () => {
      if (!this.#session && !this.#opening) this.#opening = this.#open();
    });
    root
      .querySelector(".new")!
      .addEventListener("click", () => this.start(this.#startedWith, undefined, this.#about ?? undefined));
    this.#picker.addEventListener("change", () => {
      try {
        localStorage.setItem(AGENT_KEY, this.#picker.value);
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

  /** The recording in progress: Esc or the button's second press ends it. */
  #recording: {
    recorder: MediaRecorder;
    stream: MediaStream;
    chunks: Blob[];
    started: number;
    tick: ReturnType<typeof setInterval>;
    audio: AudioContext | null;
    cancelled: boolean;
  } | null = null;

  #offerMicrophone(languages: string[]): void {
    const mic = this.shadowRoot!.querySelector<HTMLButtonElement>(".mic")!;
    mic.hidden = false;
    if (languages.length > 0) {
      // Auto (detected), or a language to tell the engine: each named in the page's own language
      const choice = this.shadowRoot!.querySelector<HTMLSelectElement>(".mic-language")!;
      const page = this.closest<HTMLElement>("[lang]")?.lang || document.documentElement.lang || navigator.language;
      let names: Intl.DisplayNames | null = null;
      try {
        names = new Intl.DisplayNames([page], { type: "language" });
      } catch {
        // no names for this locale: the codes then
      }
      choice.append(
        new Option(this.#say("dictateAuto"), ""),
        ...languages.map((code) => new Option(names?.of(code) ?? code, code)),
      );
      try {
        const kept = localStorage.getItem(DICTATION_KEY) ?? "";
        if (languages.includes(kept)) choice.value = kept;
      } catch {
        // storage off: Auto
      }
      choice.title = this.#say("dictateLanguage");
      choice.setAttribute("aria-label", choice.title);
      choice.addEventListener("change", () => {
        try {
          localStorage.setItem(DICTATION_KEY, choice.value);
        } catch {
          // storage off: for this page only
        }
      });
      choice.parentElement!.hidden = false;
    }
    this.#drawMicrophone();
    mic.addEventListener("click", () => {
      if (mic.classList.contains("working")) return;
      if (this.#recording) this.#endRecording(false);
      else void this.#record();
    });
    this.shadowRoot!.addEventListener("keydown", (event) => {
      if ((event as KeyboardEvent).key === "Escape" && this.#recording) {
        event.preventDefault();
        this.#endRecording(true);
      }
    });
  }

  #drawMicrophone(state: "idle" | "recording" | "working" = "idle", seconds = 0): void {
    const mic = this.shadowRoot!.querySelector<HTMLButtonElement>(".mic")!;
    mic.classList.toggle("recording", state === "recording");
    mic.classList.toggle("working", state === "working");
    mic.innerHTML = state === "recording" ? STOP_ICON : MIC_ICON;
    if (state === "recording") {
      const time = mic.appendChild(document.createElement("span"));
      time.className = "time";
      time.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    }
    mic.title = this.#say(state === "recording" ? "dictateStop" : state === "working" ? "transcribing" : "dictate");
    mic.setAttribute("aria-label", mic.title);
    mic.setAttribute("aria-pressed", String(state === "recording"));
  }

  /** Starts recording from the microphone (the browser asks the first time). */
  async #record(): Promise<void> {
    if (!isSecureContext) {
      this.#note(this.#say("needsSecurePage"));
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      this.#note(this.#say("noMicrophone", { error: (error as Error).message }));
      return;
    }
    const type = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/webm"].find((candidate) =>
      MediaRecorder.isTypeSupported(candidate),
    );
    const recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    const chunks: Blob[] = [];
    recorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    });
    // how loud: a ring around the button that follows the voice
    let audio: AudioContext | null = null;
    let level: AnalyserNode | null = null;
    try {
      audio = new AudioContext();
      level = audio.createAnalyser();
      level.fftSize = 256;
      audio.createMediaStreamSource(stream).connect(level);
    } catch {
      audio = null; // no meter, the recording still works
    }
    const mic = this.shadowRoot!.querySelector<HTMLButtonElement>(".mic")!;
    const samples = new Uint8Array(128);
    const started = Date.now();
    const tick = setInterval(() => {
      const seconds = Math.floor((Date.now() - started) / 1000);
      if (seconds >= MAX_RECORDING_S) return this.#endRecording(false);
      if (level) {
        level.getByteTimeDomainData(samples);
        const peak = samples.reduce((top, sample) => Math.max(top, Math.abs(sample - 128)), 0) / 128;
        mic.style.setProperty("--level", peak.toFixed(2));
      }
      const time = mic.querySelector(".time");
      if (time) time.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    }, 100);
    this.#recording = { recorder, stream, chunks, started, tick, audio, cancelled: false };
    recorder.addEventListener("stop", () => void this.#recorded(recorder.mimeType || type || "audio/webm", chunks));
    recorder.start();
    this.#drawMicrophone("recording");
  }

  /** Stops recording: cancelled (Esc), nothing more; else the speech goes to be written down. */
  #endRecording(cancel: boolean): void {
    const recording = this.#recording;
    if (!recording) return;
    recording.cancelled = cancel;
    clearInterval(recording.tick);
    for (const track of recording.stream.getTracks()) track.stop();
    void recording.audio?.close().catch(() => {});
    if (recording.recorder.state !== "inactive") recording.recorder.stop();
    this.shadowRoot!.querySelector<HTMLElement>(".mic")!.style.removeProperty("--level");
    if (cancel) {
      this.#recording = null;
      this.#drawMicrophone();
    }
  }

  /** The recording, written down by the server, put in the box where the cursor is (not sent). */
  async #recorded(type: string, chunks: Blob[]): Promise<void> {
    const recording = this.#recording;
    this.#recording = null;
    if (!recording || recording.cancelled || chunks.length === 0) {
      this.#drawMicrophone();
      return;
    }
    this.#drawMicrophone("working");
    try {
      const language = this.shadowRoot!.querySelector<HTMLSelectElement>(".mic-language")!.value;
      const response = await fetch(this.#url(`transcribe${language ? `?language=${encodeURIComponent(language)}` : ""}`), {
        method: "POST",
        headers: { "content-type": type },
        body: new Blob(chunks, { type }),
      });
      if (!response.ok) throw new Error(await problem(response));
      const { text } = (await response.json()) as { text: string };
      if (text) this.#insert(text);
    } catch (error) {
      this.#note(this.#say("couldntTranscribe", { error: (error as Error).message }));
    } finally {
      this.#drawMicrophone();
    }
  }

  /** Text put in the message box at the cursor, spaced from what's around it. */
  #insert(text: string): void {
    const box = this.#input;
    const start = box.selectionStart ?? box.value.length;
    const end = box.selectionEnd ?? start;
    const before = box.value.slice(0, start);
    const after = box.value.slice(end);
    const piece = `${before && !/\s$/.test(before) ? " " : ""}${text}${after && !/^\s/.test(after) ? " " : ""}`;
    box.setRangeText(piece, start, end, "end");
    box.dispatchEvent(new Event("input", { bubbles: true }));
    box.focus();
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
    this.#hideHistory();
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
    // the bottom away), and the answer is followed from there.
    this.#log.scrollTop = this.#log.scrollHeight;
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
      if (answering.signal.aborted) this.#note(this.#say("stopped"), bubble);
      else {
        const line = bubble.appendChild(document.createElement("p"));
        line.className = "error";
        line.textContent = (error as Error).message;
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
        const entry = select.appendChild(new Option(value.name, value.value));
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
    button.textContent = current?.name ?? option.current;
    button.title = this.#say("chooseAnother", { value: option.current });
    button.disabled = this.#answering !== null;
    button.setAttribute("aria-haspopup", "listbox");
    button.addEventListener("click", () => {
      if (this.#models.hidden) this.#openModels(option, button);
      else this.#closeModels();
    });
    return button;
  }

  #openModels(option: SessionOption, button: HTMLButtonElement): void {
    const box = this.#models;
    const anyFree = option.values.some((value) => value.free);
    box.innerHTML = `<input type="search">
<label class="free"${anyFree ? "" : " hidden"}><input type="checkbox"> </label>
<ul role="listbox"></ul>`;
    const search = box.querySelector<HTMLInputElement>("input[type=search]")!;
    const freeOnly = box.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    const list = box.querySelector("ul")!;
    search.placeholder = this.#say("searchModels", { count: option.values.length });
    search.setAttribute("aria-label", this.#say("searchModelsLabel"));
    freeOnly.after(this.#say("freeOnly"));
    list.setAttribute("aria-label", this.#say("models"));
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
            tag.textContent = this.#say("free");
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
        empty.textContent = this.#say("noModel");
      }
      list.querySelector(".active")?.scrollIntoView({ block: "nearest" });
    };
    const pick = (index: number) => {
      const value = shown[index];
      if (!value) return;
      this.#closeModels();
      button.focus();
      void this.#change(option, value.value, button);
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
      search.focus();
    });
    search.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        active = (active + (event.key === "ArrowDown" ? 1 : -1) + shown.length) % Math.max(shown.length, 1);
        draw();
      } else if (event.key === "Enter") {
        event.preventDefault();
        pick(active);
      } else if (event.key === "Escape") {
        event.preventDefault();
        this.#closeModels();
        button.focus();
      }
    });
    list.addEventListener("click", (event) => {
      const item = (event.target as HTMLElement).closest<HTMLElement>("li[data-index]");
      if (item) pick(Number(item.dataset.index));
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
    search.focus();
  }

  #closeModels(): void {
    this.#models.hidden = true;
    this.#models.replaceChildren();
    this.#settings.querySelector(".model")?.setAttribute("aria-expanded", "false");
  }

  #saved(agent: string): Record<string, string> {
    try {
      return JSON.parse(localStorage.getItem(SETTINGS_KEY + agent) ?? "{}") as Record<string, string>;
    } catch {
      return {}; // storage off, or not ours
    }
  }

  #save(agent: string, category: string, value: string): void {
    try {
      localStorage.setItem(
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
      this.#hideHistory();
      return;
    }
    const { chat, answering } = (await this.#call("GET", `chats/${id}`)) as {
      chat: StoredChat;
      answering: boolean;
    };
    this.#leave();
    const generation = ++this.#generation;
    this.#hideHistory();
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
   * An answer that went on without this page (it was reloaded, or opened the chat from the History while
   * the agent was still writing): shown as being written, Stop working and Send waiting, and put in place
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
        for (const message of state.chat.messages.slice(shown)) this.#showStored(message);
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
      }
    }
  }

  /**
   * The saved chats, in place of the conversation, as in Claude's own app: the pinned ones first (drag
   * to reorder), then the latest; a spinner on those still answering; each with a "⋯" menu (rename, pin,
   * move, delete). On a row, R renames, P pins, D deletes (twice), ↑ ↓ move between rows, Esc goes back.
   */
  async showHistory(): Promise<void> {
    let chats: ChatSummary[];
    try {
      chats = ((await this.#call("GET", this.#historyPath())) as { chats: ChatSummary[] }).chats;
    } catch (error) {
      this.#note(this.#say("noHistory", { error: (error as Error).message }));
      return;
    }
    this.#drawHistory(chats);
    this.#log.hidden = true;
    // the message box and menus belong to the chat: away while the list is shown (Back brings them back)
    this.shadowRoot!.querySelector("form")!.hidden = true;
    this.#past.hidden = false;
    (
      this.#past.querySelector<HTMLElement>("li .open") ?? this.#past.querySelector<HTMLElement>(".icon")
    )?.focus();
  }

  /** The list again from the server, keeping the focus on the same chat. */
  async #refreshHistory(): Promise<void> {
    if (this.#past.hidden) return;
    const focused = (this.shadowRoot!.activeElement as HTMLElement | null)?.closest("li")?.dataset.id;
    try {
      const { chats } = (await this.#call("GET", this.#historyPath())) as { chats: ChatSummary[] };
      if (this.#past.hidden) return;
      this.#drawHistory(chats);
      if (focused) this.#past.querySelector<HTMLElement>(`li[data-id="${focused}"] .open`)?.focus();
    } catch {
      // the server went away: the list stays as it was
    }
  }

  /** The History's chats: all of them, or with `history="about"`, those about what this chat is about. */
  #historyPath(): string {
    return this.getAttribute("history") === "about" && this.#about
      ? `chats?about=${encodeURIComponent(this.#about.key)}`
      : "chats";
  }

  #drawHistory(chats: ChatSummary[]): void {
    const past = this.#past;
    clearTimeout(this.#historyTimer);
    past.replaceChildren();
    const head = past.appendChild(document.createElement("div"));
    head.className = "past-head";
    const back = head.appendChild(iconButton(BACK_ICON, this.#say("back")));
    back.addEventListener("click", () => this.#hideHistory());
    head.append(Object.assign(document.createElement("strong"), { textContent: this.#say("earlierChats") }));
    if (chats.length === 0) {
      past.append(
        Object.assign(document.createElement("p"), {
          className: "hint",
          textContent: this.#say("noSavedChats"),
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
    group(this.#say("pinned"), pinned, true);
    group(this.#say("recent"), recent, false);
    // the spinners follow the chats still answering
    if (chats.some((chat) => chat.answering)) {
      this.#historyTimer = setTimeout(() => {
        if (!past.querySelector("input, .menu")) void this.#refreshHistory();
        else this.#historyTimer = setTimeout(() => void this.#refreshHistory(), 2000);
      }, 2000);
    }
  }

  #historyRow(summary: ChatSummary, movable: boolean, index: number, list: ChatSummary[]): HTMLLIElement {
    const item = document.createElement("li");
    item.dataset.id = summary.id;
    if (summary.id === this.#session) item.classList.add("current");
    const open = item.appendChild(document.createElement("button"));
    open.type = "button";
    open.className = "open";
    const top = open.appendChild(document.createElement("span"));
    top.className = "top";
    if (summary.answering) {
      top.append(
        Object.assign(document.createElement("span"), {
          className: "spinner",
          title: this.#say("stillAnswering"),
        }),
      );
    }
    top.append(
      Object.assign(document.createElement("span"), { className: "title", textContent: summary.title }),
    );
    const label = this.#picker.querySelector<HTMLOptionElement>(
      `option[value="${CSS.escape(summary.agent)}"]`,
    );
    const meta = [
      summary.about?.label,
      label?.dataset.label ?? summary.agent,
      when(summary.updated, this.#say, this.#lang),
    ]
      .filter(Boolean)
      .join(" · ");
    open.append(Object.assign(document.createElement("span"), { className: "meta", textContent: meta }));
    open.addEventListener(
      "click",
      () => void this.openChat(summary.id).catch((error: Error) => this.#note(error.message)),
    );

    const more = item.appendChild(iconButton(MORE_ICON, this.#say("more")));
    more.classList.add("more");
    more.setAttribute("aria-haspopup", "menu");
    more.addEventListener("click", (event) => {
      event.stopPropagation();
      if (item.querySelector(".menu")) this.#closeMenus();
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
        const rows = [...this.#past.querySelectorAll<HTMLElement>("li .open")];
        rows[rows.indexOf(open) + (key === "arrowdown" ? 1 : -1)]?.focus();
      } else if (key === "escape") this.#hideHistory();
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
        if (!this.#past.querySelector(".dragging")) return;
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
        this.#closeMenus();
        const title = item.querySelector<HTMLElement>(".title")!;
        const field = document.createElement("input");
        field.className = "rename";
        field.value = summary.title;
        field.setAttribute("aria-label", this.#say("renameLabel"));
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
          void this.#call("PATCH", `chats/${summary.id}`, { name: name || null }).then(() =>
            this.#refreshHistory(),
          );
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
        this.#closeMenus();
        await this.#call("PATCH", `chats/${summary.id}`, { pinned: summary.pinned === undefined });
        await this.#refreshHistory();
      },
      move: (by: number) => {
        this.#closeMenus();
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
          if (armed) armed.textContent = this.#say("deleteSure");
          else this.#note(this.#say("deleteAgain"), this.#past);
          setTimeout(() => delete item.dataset.sure, 4000);
          return;
        }
        this.#closeMenus();
        void this.#call("DELETE", `chats/${summary.id}`).then(() => {
          if (summary.id === this.#session)
            this.start(this.#startedWith, undefined, this.#about ?? undefined);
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
    this.#closeMenus();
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
    const say = this.#say;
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
        this.#closeMenus();
        item.querySelector<HTMLElement>(".more")?.focus();
      }
    });
    menu.querySelector("button")?.focus();
  }

  #closeMenus(): void {
    for (const menu of this.#past.querySelectorAll(".menu")) menu.remove();
    for (const more of this.#past.querySelectorAll(".more")) more.setAttribute("aria-expanded", "false");
  }

  async #order(ids: string[]): Promise<void> {
    await this.#call("POST", "chats/order", { ids });
    await this.#refreshHistory();
  }

  #hideHistory(): void {
    clearTimeout(this.#historyTimer);
    this.#past.hidden = true;
    this.#past.replaceChildren();
    this.#log.hidden = false;
    this.shadowRoot!.querySelector("form")!.hidden = false;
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
      const { agents, transcribe, languages } = (await this.#call("GET", "agents")) as {
        agents: AgentInfo[];
        transcribe?: boolean;
        languages?: string[];
      };
      // speech to text, when the server has an engine and the browser lets the page record
      if (transcribe && typeof MediaRecorder !== "undefined" && navigator.mediaDevices)
        this.#offerMicrophone(languages ?? []);
      let saved: string | null = null;
      try {
        saved = localStorage.getItem(AGENT_KEY);
      } catch {
        // storage off
      }
      for (const agent of agents) {
        const option = this.#picker.appendChild(document.createElement("option"));
        option.value = agent.id;
        option.dataset.label = agent.label;
        option.textContent = agent.available
          ? agent.label
          : this.#say("notInstalled", { agent: agent.label });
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
      if (usable.length === 0) this.#hint.textContent = this.#say("noAgent");
    } catch (error) {
      this.#hint.textContent = this.#say("unavailable", { error: (error as Error).message });
      this.#send.disabled = true;
    }
  }

  /**
   * What was typed, sent: the page gets a "send" event first (`detail`: {text}), and may take the message
   * over (preventDefault: to send it with images of its own, say). The box is emptied either way.
   */
  #typed(): void {
    const text = this.#input.value.trim();
    const event = new CustomEvent("send", { detail: { text }, cancelable: true });
    if (!this.dispatchEvent(event)) {
      this.#input.value = "";
      return;
    }
    void this.send(text);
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
      if (value || option.current) parts.push(value?.name ?? option.current);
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

  /** Runs a change, and keeps the log at the bottom if it was there (not if the user scrolled up to read). */
  #keepScrolled(change: () => void): void {
    const log = this.#log;
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    change();
    if (atBottom) log.scrollTop = log.scrollHeight;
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

const STATUS: Record<string, string> = { pending: "…", in_progress: "…", completed: "✓", failed: "✗" };

// The copy button's icons: two sheets (copy), a check (copied), a cross (couldn't).
const ICON = (paths: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const COPY_ICON = ICON(
  '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
);
const CHECK_ICON = ICON('<path d="M20 6 9 17l-5-5"/>');
const BACK_ICON = ICON('<path d="M19 12H5M12 19l-7-7 7-7"/>');
const MAXIMIZE_ICON = ICON('<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>');
const MIC_ICON = ICON(
  '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/>',
);
const STOP_ICON = ICON('<rect x="6" y="6" width="12" height="12" rx="2"/>');
const SEND_ICON = ICON('<path d="M12 19V5M5 12l7-7 7 7"/>');
const HISTORY_ICON = ICON('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l4 2"/>');
const NEW_ICON = ICON('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>');
/** A dictation's longest: a message, not a lecture (and the server takes 10 MB at most). */
const MAX_RECORDING_S = 120;
const RESTORE_ICON = ICON('<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>');
const MORE_ICON = ICON(
  '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
);

/** A button that's an icon, named for screen readers and in its tooltip. */
function iconButton(icon: string, label: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "icon";
  button.innerHTML = icon;
  button.title = label;
  button.setAttribute("aria-label", label);
  return button;
}
const FAILED_ICON = ICON('<path d="M18 6 6 18M6 6l12 12"/>');

/** An image for a message: its type and its bytes in base64. */
async function encode(image: Blob): Promise<{ mimeType: string; data: string }> {
  const bytes = new Uint8Array(await image.arrayBuffer());
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return { mimeType: image.type || "image/jpeg", data: btoa(binary) };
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

/**
 * An answer laid out in the order it came: a note from the agent ("I'll look up…"), its tool calls, then
 * the answer itself. A new message, or text after a tool call, starts a new text block; a text block
 * followed by a tool call is a step, shown small, as on its way to the answer. (The server saves answers
 * by the same rule: store.ts, AnswerRecord.)
 */
/** What an answer's layout takes from the page. */
type ViewHooks = {
  cite: Cite | null;
  refs: Refs | null;
  say: Say;
  describe: DescribeTool | null;
  /** Draws what the app showed; null: nothing to draw. */
  app: (data: unknown, id: string) => Node | null;
};

class AnswerView {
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
function toolName(title: string): string {
  return title.replace(/^mcp(?:__|\.)/, "").replace(/^([\w-]+)(?:__|\.)(\w)/, "$1: $2");
}

async function problem(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: string };
    if (body.error) return body.error;
  } catch {
    // not JSON
  }
  return `${response.status} ${response.statusText}`;
}

function escape(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * The answer as HTML: the text escaped first, then a little Markdown on it (paragraphs, lists, headings as
 * bold lines, **bold**, *italics*, `code`, fenced code, [links](https://…), bare links) and citations:
 * `[hn/123]` or `[hn/123, hn/456/789]` become numbered links where `cite` knows the ref, and `refs`' words
 * links as written. Paragraphs and list items take the direction of their first words; right-to-left runs
 * are marked (class "rtl") for their font.
 */
export function markdown(text: string, cite: Cite | null, refs: Refs | null = null): string {
  const links = { cite, refs };
  const numbers = new Map<string, number>();
  const parts = text.split(/```[\w-]*\n?([\s\S]*?)(?:```|$)/);
  let html = "";
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (index % 2 === 1) {
      html += `<pre><code>${escape(part.replace(/\n$/, ""))}</code></pre>`;
      continue;
    }
    for (const block of tablesApart(part).split(/\n\s*\n/)) {
      const lines = block.split("\n").filter((line) => line.trim());
      if (lines.length === 0) continue;
      const bullet = /^\s*[-*•]\s+/;
      const numbered = /^\s*\d+[.)]\s+/;
      if (
        lines.length >= 2 &&
        ROW.test(lines[0]!) &&
        RULE.test(lines[1]!) &&
        lines.every((line) => ROW.test(line))
      ) {
        const row = (line: string, tag: string) =>
          `<tr>${cells(line)
            .map((cell) => {
              const dir = directionOf(cell);
              return `<${tag} dir="${dir}">${inline(cell, links, numbers, dir === "rtl")}</${tag}>`;
            })
            .join("")}</tr>`;
        const [head, , ...body] = lines;
        html += `<div class="table"><table><thead>${row(head!, "th")}</thead><tbody>${body
          .map((line) => row(line, "td"))
          .join("")}</tbody></table></div>`;
      } else if (lines.every((line) => bullet.test(line)) || lines.every((line) => numbered.test(line))) {
        // the list runs the way its first item does (its markers on that side); each item its own way
        const marker = lines.every((line) => bullet.test(line)) ? bullet : numbered;
        const items = lines.map((line) => line.replace(marker, ""));
        const tag = marker === bullet ? "ul" : "ol";
        html += `<${tag} dir="${directionOf(items[0]!)}">${items
          .map((item) => {
            const dir = directionOf(item);
            return `<li dir="${dir}">${inline(item, links, numbers, dir === "rtl")}</li>`;
          })
          .join("")}</${tag}>`;
      } else {
        // a quoted line is a block of its own: no line break needed around it
        const dir = directionOf(lines.join(" "));
        const rtl = dir === "rtl";
        const parts = lines.map((line) => {
          const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
          if (heading)
            return { block: false, html: `<strong>${inline(heading[1]!, links, numbers, rtl)}</strong>` };
          if (quoted(line))
            return {
              block: true,
              html: `<span class="quote" dir="rtl">${inline(line, links, numbers, true)}</span>`,
            };
          return { block: false, html: inline(line, links, numbers, rtl) };
        });
        html += `<p dir="${dir}">${parts
          .map(
            (part, index) => (index > 0 && !part.block && !parts[index - 1]!.block ? "<br>" : "") + part.html,
          )
          .join("")}</p>`;
      }
    }
  }
  return html;
}

const REF_TEXT = String.raw`[\w-]+\/[\w-]+(?:\/[\w-]+)?`;
const BRACKETS = String.raw`\[${REF_TEXT}(?:\s*[,;]\s*${REF_TEXT})*\]`;
const REF = new RegExp(REF_TEXT, "g");
const CITATIONS = new RegExp(String.raw`\s*${BRACKETS}(?:\s*${BRACKETS})*`, "g");

/** A table's row (`| a | b |`) and the rule under its head (`|---|:--:|`). */
const ROW = /^\s*\|.*\|\s*$/;
const RULE = /^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/;

/** A row's cells, trimmed (`\|` stays a bar in its cell). */
function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.replace(/\\\|/g, "|").trim());
}

/** A list item (`- x`, `* x`, `1. x`). */
const ITEM = /^\s*(?:[-*\u2022]|\d+[.)])\s+/;

/**
 * Tables and lists written right after a line of text (no blank line between, as models often do) set apart
 * as blocks of their own, and the text after them too.
 */
function tablesApart(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let kind: "table" | "list" | null = null;
  lines.forEach((line, index) => {
    const blank = !line.trim();
    const tableStarts = kind !== "table" && ROW.test(line) && RULE.test(lines[index + 1] ?? "");
    const next: typeof kind = blank
      ? null
      : tableStarts || (kind === "table" && ROW.test(line))
        ? "table"
        : ITEM.test(line)
          ? "list"
          : // a list item's wrapped line stays with it
            kind === "list" && /^\s{2,}/.test(line)
            ? "list"
            : null;
    if (!blank && next !== kind && out.length > 0 && out.at(-1)!.trim()) out.push("");
    out.push(line);
    kind = blank ? null : next;
  });
  return out.join("\n");
}

/**
 * A line that quotes right-to-left text rather than talks about it: nearly all its letters right-to-left, and
 * vocalized (as scripture is quoted; prose isn't). Shown as a line of its own.
 */
function quoted(line: string): boolean {
  const rtl = line.match(new RegExp(`[${RTL}]`, "g"))?.length ?? 0;
  const ltr = line.replace(/\b\d+:\d+(?:-\d+)?\b/g, "").match(/[A-Za-z]/g)?.length ?? 0;
  const marks = line.match(/[\u064B-\u065F\u0670\u06D6-\u06ED\u0591-\u05C7]/g)?.length ?? 0;
  return rtl >= 8 && ltr <= rtl * 0.1 && marks / rtl >= 0.25;
}

/** Where an answer may link: the web, in a new tab, or a place in the page itself. */
function anchor(href: string, label: string, attributes = ""): string | null {
  if (href.startsWith("#")) return `<a${attributes} href="${escape(href)}">${label}</a>`;
  if (/^https?:\/\//.test(href))
    return `<a${attributes} href="${escape(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  return null;
}

/** Letters of the right-to-left scripts: Hebrew, Arabic, Syriac, Thaana, N'Ko… and their presentation forms. */
const RTL = String.raw`\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF`;
const RTL_RUN = new RegExp(`[${RTL}](?:[${RTL}\\s\\u200C\\u200D]*[${RTL}])?`, "g");

/**
 * Which way a paragraph runs: the way of its first letter, as dir="auto" would decide, but decided here, on
 * the text as written. (dir="auto" skips text in elements with a dir of their own, and the right-to-left runs
 * are such elements: an Arabic paragraph would come out left to right.)
 */
export function directionOf(text: string): "rtl" | "ltr" {
  const first = new RegExp(`[A-Za-z\\u00C0-\\u024F\\u0370-\\u052F]|[${RTL}]`).exec(
    // a link's address isn't its text
    text.replace(/\]\([^)]*\)/g, "]").replace(/https?:\/\/\S+/g, ""),
  );
  return first && !/[A-Za-z\u00C0-\u024F\u0370-\u052F]/.test(first[0]) ? "rtl" : "ltr";
}

/** Vocalized (as scripture is quoted; prose isn't): shown in the page's right-to-left font. */
function vocalized(run: string): boolean {
  const marks = run.match(/[\u064B-\u065F\u0670\u06D6-\u06ED\u0591-\u05C7]/g)?.length ?? 0;
  const letters = run.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u0591-\u05C7\s]/g, "").length;
  return letters > 0 && marks / letters >= 0.3;
}

/**
 * A line as HTML. Right-to-left runs are marked (class "ar", which the page's check looks at; "rtl" too when
 * vocalized, for its font). In a left-to-right paragraph they're isolated (dir="rtl"), so an Arabic phrase in
 * English keeps its order; in a right-to-left one they flow with the rest.
 */
function inline(
  line: string,
  { cite, refs }: { cite: Cite | null; refs: Refs | null },
  numbers: Map<string, number>,
  rtl = false,
): string {
  // Code spans are set aside first, so nothing inside them is touched.
  const codes: string[] = [];
  let html = escape(line).replace(/`([^`]+)`/g, (_, code: string) => {
    codes.push(`<code>${code}</code>`);
    return `\uE000${codes.length - 1}\uE000`;
  });
  const links: string[] = [];
  const keep = (anchor: string) => {
    links.push(anchor);
    return `\uE001${links.length - 1}\uE001`;
  };
  html = html
    // already escaped: the href's & is &amp; as it should be
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label: string, href: string) =>
      keep(`<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`),
    )
    .replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"&]/g, (href) =>
      keep(`<a href="${href}" target="_blank" rel="noopener noreferrer">${href}</a>`),
    )
    // `[a] [b, c]` is one group of citations, "1, 2, 3", set against the word before it.
    .replace(CITATIONS, (whole: string) => {
      if (!cite) return whole;
      const anchors = whole.match(REF)!.map((ref) => {
        const target = cite(ref);
        if (!target) return null;
        if (!numbers.has(ref)) numbers.set(ref, numbers.size + 1);
        return anchor(
          target.href,
          String(numbers.get(ref)),
          ` class="cite" title="${escape(target.title ?? ref)}"`,
        );
      });
      return anchors.every(Boolean) ? keep(`<sup class="cites">${anchors.join("")}</sup>`) : whole;
    });
  if (refs) {
    const pattern = new RegExp(refs.pattern.source, refs.pattern.flags.replace("g", "") + "g");
    // only in the text between the links and code set aside
    html = html
      .split(/([\uE000\uE001]\d+[\uE000\uE001])/)
      .map((piece, index) =>
        index % 2 === 1
          ? piece
          : piece.replace(pattern, (match: string) => {
              const target = refs.link(match);
              const link =
                target && anchor(target.href, match, target.title ? ` title="${escape(target.title)}"` : "");
              return link ? keep(link) : match;
            }),
      )
      .join("");
  }
  html = html
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, "$1<em>$2</em>")
    .replace(/\uE001(\d+)\uE001/g, (_, n: string) => links[Number(n)]!)
    .replace(/\uE000(\d+)\uE000/g, (_, n: string) => codes[Number(n)]!);
  // right-to-left runs, in the text between tags
  return html
    .split(/(<[^>]*>)/)
    .map((piece, index) =>
      index % 2 === 1
        ? piece
        : piece.replace(
            RTL_RUN,
            (run) =>
              `<span class="${vocalized(run) ? "ar rtl" : "ar"}"${rtl ? "" : ' dir="rtl"'}>${run}</span>`,
          ),
    )
    .join("");
}

if (!customElements.get("acp-chat")) customElements.define("acp-chat", AcpChat);
