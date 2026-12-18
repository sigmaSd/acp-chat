// @vitest-environment happy-dom
//
// The <acp-chat> panel itself, in a fake DOM (happy-dom), against the real chatServer and the fake agent: the
// page's fetch goes straight to chatServer.handle. What a page sees: its words (French from `lang`), a
// question and its answer streaming in, tool calls in the page's words, cards drawn by the page and saved
// with the chat, the "answering" and "send" events, and the History.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import type { AgentSpec, Setup } from "../src/agent.ts";
import type { AcpChat, ToolEvent } from "../src/element.ts";
import { chatServer, type ChatServer } from "../src/server.ts";

// Node's own paths: happy-dom's URL stands in for the global one here
const cwd = dirname(fileURLToPath(import.meta.url));
const fakeAgent = join(cwd, "_fake-agent.ts");
const setup: Setup = { instructions: "Answer.", toolServers: [] };
const fake: AgentSpec = {
  id: "fake",
  label: "Fake",
  command: process.execPath,
  args: [fakeAgent],
  prepare: () => ({ instructionsInPrompt: false }),
};

let server: ChatServer;
let store: string;

beforeEach(async () => {
  const cache = join(cwd, "..", "node_modules", ".cache");
  mkdirSync(cache, { recursive: true });
  store = mkdtempSync(join(cache, "acp-chat-element-"));
  server = chatServer({ agents: [fake], cwd, setup, store });
  // the page's requests go to the server as they would over HTTP
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), "http://127.0.0.1/");
    const response = await server.handle(new Request(url, init as RequestInit));
    return response ?? new Response("not found", { status: 404 });
  }) as typeof fetch;
  await import("../src/element.ts");
});

afterEach(() => {
  server?.close();
  document.body.replaceChildren();
  rmSync(store, { recursive: true, force: true });
});

/** The panel in the page, its agents loaded. */
async function panel(attributes: Record<string, string> = {}, lang = "en"): Promise<AcpChat> {
  const page = document.createElement("div");
  page.lang = lang;
  const chat = document.createElement("acp-chat") as AcpChat;
  chat.setAttribute("endpoint", "/chat/");
  for (const [name, value] of Object.entries(attributes)) chat.setAttribute(name, value);
  page.append(chat);
  document.body.append(page);
  await until(() => chat.shadowRoot!.querySelector("select.agents option") !== null);
  return chat;
}

async function until(done: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const $ = (chat: AcpChat, selector: string) => chat.shadowRoot!.querySelector<HTMLElement>(selector);
const $$ = (chat: AcpChat, selector: string) => [...chat.shadowRoot!.querySelectorAll<HTMLElement>(selector)];

test("panel: its words in the page's language, the page's own changes on top", async () => {
  const chat = await panel({}, "fr");
  expect($(chat, ".send")!.getAttribute("aria-label") ?? $(chat, ".send")!.title).toMatch(/Envoyer/);
  expect($(chat, "textarea")!.getAttribute("placeholder")).toMatch(/Votre question/);
  chat.strings = { placeholder: "Une question sur ce patient…" };
  expect($(chat, "textarea")!.getAttribute("placeholder")).toBe("Une question sur ce patient…");
  const english = await panel({ hint: "Ask about this page." });
  expect($(english, ".hint")!.textContent).toBe("Ask about this page.");
});

test("panel: a question and its answer as it streams; the label shown, the events in order", async () => {
  const chat = await panel();
  const answering: boolean[] = [];
  chat.addEventListener("answering", (event) => answering.push((event as CustomEvent<boolean>).detail));
  await chat.send("hello", { label: "Say hello" });
  const mine = $(chat, ".user")!;
  expect(mine.textContent).toBe("Say hello");
  expect(mine.title).toBe("hello"); // what was sent, in its tooltip
  expect($(chat, ".agent .text")!.textContent).toBe("Hello");
  expect(answering).toEqual([true, false]);
  expect(chat.empty).toBe(false);
  // copy buttons on both
  expect($$(chat, ".copy")).toHaveLength(2);
});

test("panel: the user's choices kept where the page says (storage), found again there", async () => {
  const kept = new Map<string, string>([["acp-chat-settings:fake", JSON.stringify({ model: "large" })]]);
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
  };
  localStorage.clear();
  const page = document.createElement("div");
  const chat = document.createElement("acp-chat") as AcpChat;
  chat.setAttribute("endpoint", "/chat/");
  page.append(chat);
  document.body.append(page);
  chat.storage = storage; // after it's in the page, as a page does: read once the agents are listed
  await until(() => $(chat, "select.agents option") !== null);
  // the model chosen last time, from the page's storage
  await chat.send("settings");
  expect($(chat, ".agent .text")!.textContent).toMatch(/model=large/);
  // another effort: kept there, not in localStorage
  const effort = $(chat, ".settings select") as HTMLSelectElement;
  const other = [...effort.options].find((option) => option.value !== effort.value)!.value;
  effort.value = other;
  effort.dispatchEvent(new Event("change"));
  await until(() => kept.get("acp-chat-settings:fake")?.includes(other) ?? false);
  expect(JSON.parse(kept.get("acp-chat-settings:fake")!)).toEqual({ model: "large", thought_level: other });
  expect(localStorage.getItem("acp-chat-settings:fake")).toBeNull();
});

/** Types `text` in the box and presses Enter; waits for the answer. */
async function type(chat: AcpChat, text: string): Promise<void> {
  const box = $(chat, "textarea") as HTMLTextAreaElement;
  box.value = text;
  box.dispatchEvent(new Event("input"));
  const answers = $$(chat, ".agent").length;
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
  await until(() => $$(chat, ".agent .text").length > answers && !$(chat, ".agent:last-child .thinking"));
}

/** A key in the box; whether the panel took it (preventDefault). */
function key(chat: AcpChat, name: string): boolean {
  const event = new KeyboardEvent("keydown", { key: name, cancelable: true });
  $(chat, "textarea")!.dispatchEvent(event);
  return event.defaultPrevented;
}

test("panel: ↑ / ↓ in the box go back through the messages sent, then to what was being typed", async () => {
  const chat = await panel();
  const box = $(chat, "textarea") as HTMLTextAreaElement;
  await type(chat, "first");
  await type(chat, "second");
  expect(key(chat, "ArrowUp")).toBe(true);
  expect(box.value).toBe("second");
  key(chat, "ArrowUp");
  expect(box.value).toBe("first");
  expect(key(chat, "ArrowUp")).toBe(true); // the oldest: it stays
  expect(box.value).toBe("first");
  key(chat, "ArrowDown");
  expect(box.value).toBe("second");
  key(chat, "ArrowDown");
  expect(box.value).toBe("");
  expect(key(chat, "ArrowDown")).toBe(false);
  // something typed: ↑ is the box's own (moves in it), nothing brought back over it
  box.value = "my own";
  box.dispatchEvent(new Event("input"));
  expect(key(chat, "ArrowUp")).toBe(false);
  expect(box.value).toBe("my own");
});

/** Pastes `files` in the box, as the browser does (its clipboard's items); whether the text paste was stopped. */
function paste(chat: AcpChat, files: File[], text = false): boolean {
  const event = new Event("paste", { cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })),
      types: [...(text ? ["text/plain"] : []), "Files"],
    },
  });
  $(chat, "textarea")!.dispatchEvent(event);
  return event.defaultPrevented;
}

test("panel: images pasted show above the message (✕ removes one) and go with it", async () => {
  const chat = await panel();
  const png = () => new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
  expect(paste(chat, [png()])).toBe(true); // an image alone: nothing written in the box
  expect(paste(chat, [png()], true)).toBe(false); // with its text: the text too
  expect($$(chat, ".pasted .thumb")).toHaveLength(2);
  $(chat, ".pasted .unpaste")!.click();
  expect($$(chat, ".pasted .thumb")).toHaveLength(1);
  // not an image: the paste is the browser's
  expect(paste(chat, [new File(["x"], "a.txt", { type: "text/plain" })], true)).toBe(false);
  expect($$(chat, ".pasted .thumb")).toHaveLength(1);
  const sent: { text: string; images: Blob[] }[] = [];
  chat.addEventListener("send", (event) => sent.push((event as CustomEvent).detail));
  await type(chat, "show");
  expect(sent[0].images).toHaveLength(1);
  expect($(chat, ".pasted")!.hidden).toBe(true);
  expect($(chat, ".user .images")!.textContent).toMatch(/1 image/);
  expect(JSON.parse($(chat, ".agent:last-child .text")!.textContent!).blocks).toEqual(["text", "image"]);
});

test("panel: a typed message fires a cancelable send event, which the page may take over", async () => {
  const chat = await panel();
  const box = $(chat, "textarea") as HTMLTextAreaElement;
  let taken = "";
  chat.addEventListener("send", (event) => {
    taken = (event as CustomEvent<{ text: string }>).detail.text;
    event.preventDefault();
  });
  box.value = "with my pages";
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(taken).toBe("with my pages");
  expect(box.value).toBe(""); // emptied either way
  expect($(chat, ".user")).toBeNull(); // not sent by the panel
});

test("panel: on a phone, sending and dragging the messages put the keyboard away; a computer keeps the box", async () => {
  const chat = await panel();
  const box = $(chat, "textarea") as HTMLTextAreaElement;
  const coarse = (yes: boolean) =>
    (globalThis.matchMedia = ((query: string) => ({
      matches: yes && query === "(pointer: coarse)",
    })) as never);
  const focused = () => chat.shadowRoot!.activeElement === box;
  const original = globalThis.matchMedia;
  try {
    coarse(false);
    box.focus();
    await type(chat, "on a computer");
    expect(focused()).toBe(true);
    coarse(true);
    await type(chat, "on a phone");
    expect(focused()).toBe(false);
    box.focus();
    $(chat, ".log")!.dispatchEvent(new Event("touchmove"));
    expect(focused()).toBe(false);
  } finally {
    globalThis.matchMedia = original;
  }
});

test("panel: an answer grows without moving what's read; the ↓ shows while there's more below", async () => {
  const chat = await panel();
  const log = $(chat, ".log")!;
  const toEnd = $(chat, ".to-end") as HTMLButtonElement;
  // happy-dom lays nothing out: a log 300px high, as tall as its messages say
  let height = 200;
  Object.defineProperty(log, "clientHeight", { get: () => 300 });
  Object.defineProperty(log, "scrollHeight", { get: () => height });
  expect(toEnd.hidden).toBe(true);
  await type(chat, "a question");
  log.scrollTop = 0; // reading from the top of the answer
  height = 1000;
  chat.shadowRoot!.querySelector(".agent")!.append("more of the answer"); // as the answer grows
  log.dispatchEvent(new Event("scroll"));
  expect(log.scrollTop).toBe(0);
  expect(toEnd.hidden).toBe(false);
  expect(toEnd.getAttribute("aria-label")).toBe("To the end");
  let to = -1;
  log.scrollTo = ((options: ScrollToOptions) => (to = options.top ?? -1)) as typeof log.scrollTo;
  toEnd.click();
  expect(to).toBe(1000);
  log.scrollTop = 700;
  log.dispatchEvent(new Event("scroll"));
  expect(toEnd.hidden).toBe(true);
});

test("panel: a message typed while an answer is written waits over the box, and goes when the answer ends", async () => {
  const chat = await panel();
  const box = $(chat, "textarea") as HTMLTextAreaElement;
  const answered = chat.send("slow");
  await until(() => $(chat, ".send")!.classList.contains("stop"));
  box.value = "and then?";
  box.dispatchEvent(new Event("input"));
  expect($(chat, ".send")!.classList.contains("stop")).toBe(false); // Send, for what's typed
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(box.value).toBe("");
  expect($(chat, ".queued")!.hidden).toBe(false);
  expect($(chat, ".queued-state")!.textContent).toBe("Sent when the answer ends");
  expect($(chat, ".queued-text")!.textContent).toBe("and then?");
  box.value = "still typing";
  await answered;
  await until(() => $$(chat, ".user").length === 2);
  expect($$(chat, ".user").map((m) => m.textContent)).toEqual(["slow", "and then?"]);
  expect($(chat, ".queued")!.hidden).toBe(true);
  expect(box.value).toBe("still typing"); // what's typed meanwhile stays
});

test("panel: Stop brings the messages that waited back into the box", async () => {
  const chat = await panel();
  const box = $(chat, "textarea") as HTMLTextAreaElement;
  void chat.send("wait");
  await until(() => $(chat, ".send")!.classList.contains("stop"));
  for (const text of ["first", "second"]) {
    box.value = text;
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  }
  expect($$(chat, ".queued-item")).toHaveLength(2);
  // ✕ takes one off before it goes
  $(chat, ".unqueue")!.click();
  expect($$(chat, ".queued-text").map((t) => t.textContent)).toEqual(["second"]);
  box.value = "third";
  chat.stop();
  expect(box.value).toBe("second\n\nthird");
  expect($(chat, ".queued")!.hidden).toBe(true);
  expect($$(chat, ".user")).toHaveLength(1);
});

test("panel: tool calls in the page's words; one the page hides isn't shown", async () => {
  const chat = await panel();
  const seen: ToolEvent[] = [];
  chat.addEventListener("tool", (event) => seen.push((event as CustomEvent<ToolEvent>).detail));
  chat.describeTool = (tool) =>
    tool.title.includes("sql")
      ? ""
      : tool.title.includes("thread")
        ? `🧵 Thread ${String(tool.input?.ref)}`
        : null;
  await chat.send("calls");
  const lines = $$(chat, ".tools li");
  expect(lines.map((line) => [line.hidden, line.querySelector("summary")!.textContent])).toEqual([
    [false, "✓ 🧵 Thread hn/1"],
    [true, "✓ digest: sql SELECT 1"],
  ]);
  // what the tool answered, when the line is opened
  expect(lines[0]!.querySelector(".call")!.textContent).toContain("the thread");
  expect(seen.at(-1)).toMatchObject({ status: "completed" });
});

test("panel: the app's cards are drawn by the page, live, and what's done with them is saved", async () => {
  const chat = await panel();
  const drawn: { live: boolean; data: unknown }[] = [];
  let update: ((data: unknown, said?: string) => Promise<void>) | null = null;
  chat.renderApp = (data, context) => {
    drawn.push({ live: context.live, data });
    update = (changed, said) => context.update(changed, said);
    const card = document.createElement("div");
    card.className = "card-from-page";
    card.textContent = (data as { title: string }).title;
    return card;
  };
  chat.styles = ".card-from-page { color: green; }";
  const asking = chat.send("wait");
  // saved as soon as it's asked
  let id = "";
  await until(() => {
    void fetch("/chat/chats")
      .then((response) => response.json())
      .then((body: { chats: { id: string; answering: boolean }[] }) => {
        if (body.chats[0]?.answering) id = body.chats[0].id;
      });
    return id !== "";
  });
  expect(server.show(id, { title: "A proposal" }, "A proposal — not applied")).toBe(true);
  await until(() => $(chat, ".card-from-page") !== null);
  chat.stop();
  await asking;
  expect(drawn).toEqual([{ live: true, data: { title: "A proposal" } }]);
  expect($(chat, ".app .card-from-page")!.textContent).toBe("A proposal");
  expect(chat.shadowRoot!.textContent).toContain(".card-from-page { color: green; }");

  await update!({ title: "A proposal", applied: true }, "A proposal — applied");
  const { chat: saved } = await (await fetch(`/chat/chats/${id}`)).json();
  expect(saved.messages[1].parts).toContainEqual(
    expect.objectContaining({ app: { title: "A proposal", applied: true }, said: "A proposal — applied" }),
  );

  // opened again from the History: drawn again, not live, with what was done
  drawn.length = 0;
  chat.start();
  await chat.openChat(id);
  expect(drawn).toEqual([{ live: false, data: { title: "A proposal", applied: true } }]);
});

test("panel: the History lists the chats, only those about the same thing with history=about", async () => {
  const chat = await panel({ history: "about" });
  chat.start("", undefined, { key: "patient-1", label: "Patient 1" });
  await chat.send("first patient");
  chat.start("", undefined, { key: "patient-2", label: "Patient 2" });
  await chat.send("second patient");
  await chat.showHistory();
  expect($(chat, ".past")!.hidden).toBe(false);
  expect($(chat, "form")!.hidden).toBe(true); // the message box belongs to the chat
  expect($$(chat, ".past li .title").map((title) => title.textContent)).toEqual(["second patient"]);
  // Back: the chat again
  $(chat, ".past-head .icon")!.click();
  expect($(chat, ".past")!.hidden).toBe(true);
  expect($(chat, "form")!.hidden).toBe(false);

  const all = await panel();
  await all.showHistory();
  expect($$(all, ".past li .title").map((title) => title.textContent)).toEqual([
    "second patient",
    "first patient",
  ]);
});

/** The page's messages lost on the way: `when` the request reached the server ("after") or not ("before"). */
function loseMessages(when: "before" | "after"): void {
  const reach = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    const message = init?.method === "POST" && url.endsWith("/messages");
    if (!message) return reach(input, init);
    if (when === "after") await reach(input, init); // the server has it, and answers on its own
    throw new TypeError("Failed to fetch"); // what Chromium says when the computer slept, say
  }) as typeof fetch;
}

test("panel: the connection lost while answering: the answer is shown once it's saved", async () => {
  const chat = await panel();
  await until(() => !$(chat, ".history")!.hidden); // chats are saved here
  loseMessages("after");
  await chat.send("hello");
  expect($(chat, ".error")).toBeNull();
  await until(() => $(chat, ".agent .text")?.textContent === "Hello");
  expect($$(chat, ".agent")).toHaveLength(1);
  expect($(chat, ".send")!.classList.contains("stop")).toBe(false);
});

test("panel: a message lost on its way: the error, and it can be sent again", async () => {
  const chat = await panel();
  await until(() => !$(chat, ".history")!.hidden);
  loseMessages("before");
  await chat.send("hello");
  expect($(chat, ".error")!.textContent).toBe("Failed to fetch");
  expect($(chat, ".send")!.classList.contains("stop")).toBe(false);
});

test("panel: the connection lost while a long answer is written: still answering, and Stop stops it", async () => {
  const chat = await panel();
  await until(() => !$(chat, ".history")!.hidden);
  loseMessages("after");
  await chat.send("wait");
  expect($(chat, ".error")).toBeNull();
  expect($(chat, ".agent .thinking")!.textContent).toBe("Still answering");
  expect($(chat, ".send")!.classList.contains("stop")).toBe(true); // Stop, not Send
  chat.stop();
  await until(() => $$(chat, ".note").some((note) => note.textContent === "Stopped."));
  expect($(chat, ".send")!.classList.contains("stop")).toBe(false);
});

test("panel: with no agent installed, it says so and links where to get each one", async () => {
  server.close();
  const missing = (id: string, label: string, install: string): AgentSpec => ({
    ...fake,
    id,
    label,
    command: id, // not a full path: not installed
    install,
  });
  server = chatServer({
    agents: [
      missing("claude", "Claude", "https://github.com/anthropics/claude-code"),
      missing("codex", "Codex", "https://github.com/openai/codex"),
      missing("evil", "Evil", "javascript:alert(1)"),
      // the local agent: installed (it's Node), but no model server running
      {
        ...missing("local", "Local", "https://github.com/ggml-org/llama.cpp"),
        command: process.execPath,
        ready: async () => false,
      },
    ],
    cwd,
    setup,
  });
  const chat = await panel();
  await until(() => ($(chat, ".hint")?.textContent ?? "").includes("No agent is installed"));
  const links = $$(chat, ".hint .install a");
  expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
    ["Claude Code", "https://github.com/anthropics/claude-code"],
    ["Codex", "https://github.com/openai/codex"],
    ["llama.cpp", "https://github.com/ggml-org/llama.cpp"],
  ]);
  expect($$(chat, "select.agents option").map((option) => option.textContent)).toEqual([
    "Claude (not installed)",
    "Codex (not installed)",
    "Evil (not installed)",
    "Local model (no model server running)",
  ]);
  expect(links[0].getAttribute("target")).toBe("_blank");
});

test("panel: without its speech model, the microphone offers the download, shows it going, then works", async () => {
  // a browser that can record (happy-dom can't)
  const page = globalThis as unknown as { MediaRecorder?: unknown };
  page.MediaRecorder ??= class {};
  Object.defineProperty(navigator, "mediaDevices", { value: {}, configurable: true });
  server.close();
  let polls = -1; // -1: not started; then each look moves it on
  const models = {
    state: () =>
      polls < 0
        ? { missing: 1_560_000_000 }
        : polls++ < 1
          ? { missing: 1_560_000_000, downloading: { done: 780_000_000, total: 1_560_000_000 } }
          : { missing: 0 },
    start: () => void (polls = 0),
  };
  const transcribe = Object.assign(async () => "", { close() {}, models });
  server = chatServer({ agents: [fake], cwd, setup, transcribe });
  const chat = await panel();
  const mic = $(chat, ".mic")!;
  await until(() => !mic.hidden);
  expect(mic.classList.contains("setup")).toBe(true);
  expect(mic.title).toBe("Dictation: set it up");
  mic.click();
  const box = $(chat, ".mic-setup")!;
  expect(box.hidden).toBe(false);
  expect(box.textContent).toContain("1.56 GB");
  $$(chat, ".mic-setup button")[0].click(); // Download
  await until(() => box.querySelector("progress") !== null);
  await until(() => box.hidden === true, 8000);
  expect(mic.classList.contains("setup")).toBe(false);
  expect(mic.title).toBe("Dictate: speak, then press again (Esc cancels)");
  expect($$(chat, ".note").map((note) => note.textContent)).toContain(
    "Dictation is ready: press the microphone and speak.",
  );
});
