// The chat's HTTP routes against the fake agent (what the page's element does: list agents, start a
// conversation, stream answers, stop one), what they refuse, and the element itself: served as valid
// JavaScript, and its answer formatting, which must never let the model's text through as HTML.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import type { AgentSpec, Setup } from "../src/agent.ts";
import { chatServer, type WireEvent } from "../src/server.ts";

const fakeAgent = new URL("./_fake-agent.ts", import.meta.url).pathname;
const cwd = new URL(".", import.meta.url).pathname;
const setup: Setup = { instructions: "Answer about the digest.", toolServers: [] };
const fake: AgentSpec = {
  id: "fake",
  label: "Fake",
  command: process.execPath,
  args: [fakeAgent],
  prepare: () => ({ instructionsInPrompt: false }),
};
const missing: AgentSpec = { ...fake, id: "missing", label: "Missing", command: "not-installed" };

function call(path: string, init: { method?: string; json?: unknown; type?: string } = {}): Request {
  return new Request(`http://127.0.0.1/chat/${path}`, {
    method: init.method ?? (init.json === undefined ? "GET" : "POST"),
    headers: init.json === undefined ? {} : { "content-type": init.type ?? "application/json" },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
}

async function events(response: Response): Promise<WireEvent[]> {
  return (await response.text())
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as WireEvent);
}

test("server: agents are listed with whether they're installed; other paths aren't its business", async () => {
  const server = chatServer({ agents: [fake, missing], cwd, setup });
  const response = await server.handle(call("agents"));
  expect(await response!.json()).toEqual({
    agents: [
      { id: "fake", label: "Fake", available: true },
      { id: "missing", label: "Missing", available: false },
    ],
    transcribe: false,
    languages: [],
  });
  expect(await server.handle(new Request("http://127.0.0.1/elsewhere"))).toBeNull();
  server.close();
});

test("server: a conversation streams its answers, with the context before the first message only", async () => {
  const server = chatServer({ agents: [fake], cwd, setup });
  try {
    const created = await server.handle(
      call("sessions", { json: { agent: "fake", context: "About hn/1." } }),
    );
    const { id, agent } = (await created!.json()) as { id: string; agent: string };
    expect(agent).toBe("fake 1.0");

    const first = await events(
      (await server.handle(call(`sessions/${id}/messages`, { json: { text: "show" } })))!,
    );
    expect(JSON.parse((first[0] as { text: string }).text).prompt).toBe("About hn/1.\n\nshow");
    expect(first.at(-1)).toEqual({ type: "end", stopReason: "end_turn" });

    const second = await events(
      (await server.handle(call(`sessions/${id}/messages`, { json: { text: "hello" } })))!,
    );
    expect(second).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "end", stopReason: "end_turn" },
    ]);

    // a second conversation on the same agent process is its own
    const other = await server.handle(call("sessions", { json: { agent: "fake" } }));
    const otherId = ((await other!.json()) as { id: string }).id;
    const echoed = await events(
      (await server.handle(call(`sessions/${otherId}/messages`, { json: { text: "show" } })))!,
    );
    expect(JSON.parse((echoed[0] as { text: string }).text).prompt).toBe("show");

    expect((await server.handle(call(`sessions/${id}`, { method: "DELETE" })))!.status).toBe(204);
    expect((await server.handle(call(`sessions/${id}/messages`, { json: { text: "hi" } })))!.status).toBe(
      404,
    );
  } finally {
    server.close();
  }
});

test("server: one message at a time; cancel stops the answer, and the next message waits for it", async () => {
  const server = chatServer({ agents: [fake], cwd, setup });
  try {
    const created = await server.handle(call("sessions", { json: { agent: "fake" } }));
    const { id } = (await created!.json()) as { id: string };
    const waiting = await server.handle(call(`sessions/${id}/messages`, { json: { text: "wait" } }));
    const answer = events(waiting!);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const busy = await server.handle(call(`sessions/${id}/messages`, { json: { text: "hello" } }));
    expect(busy!.status).toBe(409);
    expect((await server.handle(call(`sessions/${id}/cancel`, { json: {} })))!.status).toBe(204);
    // a message right after stopping waits for the agent to confirm, instead of being refused
    const next = await server.handle(call(`sessions/${id}/messages`, { json: { text: "hello" } }));
    expect(next!.status).toBe(200);
    expect(await answer).toEqual([{ type: "end", stopReason: "cancelled" }]);
    expect((await events(next!)).at(-1)).toEqual({ type: "end", stopReason: "end_turn" });
  } finally {
    server.close();
  }
});

test("server: `answering` is told when each answer starts and ends, stopped ones too", async () => {
  const told: string[] = [];
  const server = chatServer({
    agents: [fake],
    cwd,
    setup,
    answering: () => {
      told.push("start");
      return () => told.push("end");
    },
  });
  try {
    const created = await server.handle(call("sessions", { json: { agent: "fake" } }));
    const { id } = (await created!.json()) as { id: string };
    await events((await server.handle(call(`sessions/${id}/messages`, { json: { text: "hello" } })))!);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(told).toEqual(["start", "end"]);
    const waiting = events(
      (await server.handle(call(`sessions/${id}/messages`, { json: { text: "wait" } })))!,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(told).toEqual(["start", "end", "start"]);
    await server.handle(call(`sessions/${id}/cancel`, { json: {} }));
    await waiting;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(told).toEqual(["start", "end", "start", "end"]);
  } finally {
    server.close();
  }
});

test("server: refuses form posts, unknown agents and agents that can't start, with a reason", async () => {
  const server = chatServer({ agents: [fake, missing], cwd, setup });
  try {
    const form = await server.handle(call("sessions", { json: { agent: "fake" }, type: "text/plain" }));
    expect(form!.status).toBe(415);
    const unknown = await server.handle(call("sessions", { json: { agent: "nope" } }));
    expect(unknown!.status).toBe(400);
    const broken = await server.handle(call("sessions", { json: { agent: "missing" } }));
    expect(broken!.status).toBe(502);
    expect(((await broken!.json()) as { error: string }).error).toMatch(/isn.t installed/);
    expect((await server.handle(call("nothing")))!.status).toBe(404);
  } finally {
    server.close();
  }
});

test("element: served as JavaScript a browser can load (types stripped, valid syntax)", async () => {
  const server = chatServer({ agents: [fake], cwd, setup });
  const response = await server.handle(call("element.js"));
  expect(response!.headers.get("content-type")).toMatch(/^text\/javascript/);
  const script = await response!.text();
  expect(script).toContain('customElements.define("acp-chat"');
  expect(script).not.toMatch(/cite: Cite/);
  const check = spawnSync(process.execPath, ["--check", "--input-type=module"], { input: script });
  expect(check.stderr.toString()).toBe("");
  expect(check.status).toBe(0);
  // and the words it imports, from beside it
  expect(script).toContain('from "./strings.ts"');
  // its parts too, each valid JavaScript; nothing else of the library's sources
  for (const part of ["panel/answer.ts", "panel/history.ts", "panel/markdown.ts", "panel/models.ts"]) {
    const code = await (await server.handle(call(part)))!.text();
    expect(spawnSync(process.execPath, ["--check", "--input-type=module"], { input: code }).status).toBe(0);
  }
  expect((await server.handle(call("panel/nothing.ts")))!.status).toBe(404);
  expect((await server.handle(call("server.ts")))!.status).toBe(404);
  expect((await server.handle(call("panel/../server.ts")))!.status).toBe(404);
  const words = await (await server.handle(call("strings.ts")))!.text();
  expect(words).toContain("Gratuits seulement");
  expect(spawnSync(process.execPath, ["--check", "--input-type=module"], { input: words }).status).toBe(0);
  server.close();
});

test("element: answers are escaped, with a little Markdown, safe links and numbered citations", async () => {
  // Just enough of a browser for the module to load: the element is never created here.
  Object.assign(globalThis, {
    HTMLElement: class {},
    customElements: { get: () => undefined, define: () => {} },
  });
  const { markdown } = await import("../src/panel/markdown.ts");
  const cite = (ref: string) =>
    ref.startsWith("hn/") ? { href: `https://hn.example/${ref}`, title: "A <title>" } : null;

  expect(markdown("<img src=x onerror=alert(1)> **bold** and *it*", null)).toBe(
    '<p dir="ltr">&lt;img src=x onerror=alert(1)&gt; <strong>bold</strong> and <em>it</em></p>',
  );
  expect(markdown("[click](javascript:alert(1)) [ok](https://a.example/x?a=1&b=2)", null)).toBe(
    '<p dir="ltr">[click](javascript:alert(1)) <a href="https://a.example/x?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">ok</a></p>',
  );
  expect(markdown("- one\n- two\n\n1. first\n2. second", null)).toBe(
    `<ul dir="ltr"><li dir="ltr">one</li><li dir="ltr">two</li></ul><ol dir="ltr"><li dir="ltr">first</li><li dir="ltr">second</li></ol>`,
  );
  expect(markdown("```\n<b>x</b>\n```", null)).toBe("<pre><code>&lt;b&gt;x&lt;/b&gt;</code></pre>");
  expect(markdown("see `a*b*c` here", null)).toBe('<p dir="ltr">see <code>a*b*c</code> here</p>');

  const cited = markdown("Two views [hn/1, hn/2/3] and again [hn/1] [hn/4]; unknown [other/9].", cite);
  expect(cited).toContain('title="A &lt;title&gt;"');
  expect(cited.match(/class="cite"[^>]*>(\d)</g)?.map((a) => a.at(-2))).toEqual(["1", "2", "1", "3"]);
  // one group per place, right after its word: "views¹,²" and "again¹,³"
  expect(cited).toMatch(
    /views<sup class="cites"><a [^>]+>1<\/a><a [^>]+>2<\/a><\/sup> and again<sup class="cites"><a [^>]+>1<\/a><a [^>]+>3<\/a><\/sup>;/,
  );
  expect(cited).toContain(" unknown [other/9].");

  // a link into the page itself opens there; any other kind of link isn't one
  const local = markdown("See [hn/1] and [hn/2].", (ref) =>
    ref === "hn/1" ? { href: "#post-1" } : { href: "javascript:alert(1)" },
  );
  expect(local).toContain('<a class="cite" title="hn/1" href="#post-1">1</a>');
  expect(local).toContain(" and [hn/2].");
});

test("element: the page's words become links as written; right-to-left text runs right to left", async () => {
  const { markdown } = await import("../src/panel/markdown.ts");
  const refs = {
    pattern: /\b\d{1,3}:\d{1,3}\b/,
    link: (ref: string) => (ref.startsWith("0:") ? null : { href: `#v=${ref}`, title: `verse ${ref}` }),
  };
  expect(markdown("Read 2:255 then 0:1, not `3:4` nor https://a.example/1:2", null, refs)).toBe(
    '<p dir="ltr">Read <a title="verse 2:255" href="#v=2:255">2:255</a> then 0:1, not <code>3:4</code> nor ' +
      '<a href="https://a.example/1:2" target="_blank" rel="noopener noreferrer">https://a.example/1:2</a></p>',
  );
  expect(markdown("x 1:1", null, { pattern: /1:1/g, link: () => ({ href: "javascript:x" }) })).toBe(
    '<p dir="ltr">x 1:1</p>',
  );
  // an Arabic run in an English line, an Arabic line, a Hebrew word in bold; tags and attributes untouched
  expect(markdown("The phrase «مرحبا بالعالم» (2:255)\n\n**שלום** world", null, refs)).toBe(
    '<p dir="ltr">The phrase «<span class="ar" dir="rtl">مرحبا بالعالم</span>» ' +
      '(<a title="verse 2:255" href="#v=2:255">2:255</a>)</p>' +
      '<p dir="rtl"><strong><span class="ar">שלום</span></strong> world</p>',
  );
});

test("element: an Arabic paragraph and list run right to left, their Arabic flowing with the refs in it", async () => {
  const { markdown, directionOf } = await import("../src/element.ts");
  const refs = { pattern: /\b\d{1,3}:\d{1,3}\b/, link: (ref: string) => ({ href: `#v=${ref}` }) };
  // a sentence of plain Arabic around a reference and a number, then a numbered list
  const sentence =
    "\u0627\u062D\u0641\u0638\u0647\u0627 29:5 \u0641\u064A \u0627\u0644\u0635\u0641\u062D\u0629 396.";
  const item = "\u0627\u0642\u0631\u0623 \u0645\u0631\u062A\u064A\u0646";
  const html = markdown(`${sentence}\n\n1. **29:1** ${item}\n2. ${item}`, null, refs);
  expect(html.startsWith('<p dir="rtl"><span class="ar">')).toBe(true);
  expect(html).not.toContain('dir="ltr"');
  expect(html).toContain(
    '<ol dir="rtl"><li dir="rtl"><strong><a href="#v=29:1">29:1</a></strong> <span class="ar">',
  );
  // the direction is the first letter's, as written (digits and links aside)
  expect(directionOf("29:1 \u0627\u0642\u0631\u0623")).toBe("rtl");
  expect(directionOf("[\u0627\u0642\u0631\u0623](https://a.example/x)")).toBe("rtl");
  expect(directionOf("Read \u0627\u0642\u0631\u0623")).toBe("ltr");
});

test("element: tables, set apart even right after a line of text; anything else with bars stays text", async () => {
  const { markdown } = await import("../src/panel/markdown.ts");
  expect(markdown("Compare:\n| | A | B |\n|---|:--:|---|\n| Verb | **x** | y \\| z |\nAfter.", null)).toBe(
    '<p dir="ltr">Compare:</p><div class="table"><table><thead><tr><th dir="ltr"></th><th dir="ltr">A</th><th dir="ltr">B</th></tr></thead>' +
      '<tbody><tr><td dir="ltr">Verb</td><td dir="ltr"><strong>x</strong></td><td dir="ltr">y | z</td></tr></tbody></table></div>' +
      '<p dir="ltr">After.</p>',
  );
  // a list right under a line of text, and text right after it
  expect(markdown("**Cues:**\n- one\n- two\nThen this.", null)).toBe(
    '<p dir="ltr"><strong>Cues:</strong></p><ul dir="ltr"><li dir="ltr">one</li><li dir="ltr">two</li></ul><p dir="ltr">Then this.</p>',
  );
  // no rule under the first row: not a table
  expect(markdown("| a | b |\n| c | d |", null)).toBe('<p dir="ltr">| a | b |<br>| c | d |</p>');
});

test("element: a vocalized right-to-left line is a quote of its own; prose stays in the paragraph", async () => {
  const { markdown } = await import("../src/panel/markdown.ts");
  // a vocalized sentence (not scripture: any vocalized text is laid out the same)
  const vocalized =
    "\u0630\u064E\u0647\u064E\u0628\u064E \u0627\u0644\u0648\u064E\u0644\u064E\u062F\u064F \u0625\u0650\u0644\u064E\u0649 \u0627\u0644\u0645\u064E\u062F\u0652\u0631\u064E\u0633\u064E\u0629\u0650";
  const html = markdown(`It reads:\n${vocalized} (1:2)\nThen more.`, null);
  expect(html).toBe(
    `<p dir="ltr">It reads:<span class="quote" dir="rtl"><span class="ar rtl">${vocalized}</span> (1:2)</span>Then more.</p>`,
  );
  // unvocalized Arabic, or a vocalized word inside English, stays inline
  expect(
    markdown(
      "\u0645\u0631\u062D\u0628\u0627 \u0628\u0627\u0644\u0639\u0627\u0644\u0645 \u0627\u0644\u062C\u0645\u064A\u0644 \u062C\u062F\u0627",
      null,
    ),
  ).not.toContain("quote");
  expect(markdown(`The word ${vocalized.split(" ")[0]} means went.`, null)).not.toContain("quote");
});

test("server: a chat goes on with another agent, which gets the chat so far; same chat, same history", async () => {
  const folder = mkdtempSync(join(tmpdir(), "acp-chat-switch-"));
  const other: AgentSpec = { ...fake, id: "other", label: "Other" };
  const server = chatServer({ agents: [fake, other], cwd, setup, store: folder });
  try {
    const created = await server.handle(
      call("sessions", { json: { agent: "fake", context: "About hn/1." } }),
    );
    const { id } = (await created!.json()) as { id: string };
    await events((await server.handle(call(`sessions/${id}/messages`, { json: { text: "hello" } })))!);

    const switched = await server.handle(
      call(`sessions/${id}/agent`, { json: { agent: "other", settings: { model: "large" } } }),
    );
    expect(switched!.status).toBe(200);
    const body = (await switched!.json()) as {
      id: string;
      settings: { category: string; current: string }[];
    };
    expect(body.id).toBe(id);
    expect(body.settings.find((o) => o.category === "model")?.current).toBe("large");

    const shown = await events(
      (await server.handle(call(`sessions/${id}/messages`, { json: { text: "show" } })))!,
    );
    const prompt = JSON.parse((shown[0] as { text: string }).text).prompt as string;
    expect(prompt).toContain("About hn/1.");
    expect(prompt).toContain("User: hello");
    expect(prompt).toContain("You answered: Hello");
    expect(prompt.endsWith("show")).toBe(true);

    const saved = (await (await server.handle(call(`chats/${id}`)))!.json()) as {
      chat: { agent: string; messages: { role: string; text: string }[] };
    };
    expect(saved.chat.agent).toBe("other");
    expect(saved.chat.messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual([
      "hello",
      "show",
    ]);
    // the same agent again: nothing changes; an unknown one: refused
    expect((await server.handle(call(`sessions/${id}/agent`, { json: { agent: "other" } })))!.status).toBe(
      200,
    );
    expect((await server.handle(call(`sessions/${id}/agent`, { json: { agent: "nobody" } })))!.status).toBe(
      400,
    );
  } finally {
    server.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("server: speech to text only with an engine, audio only, 10 MB at most; the engine gets bytes and type", async () => {
  const heard: { size: number; type: string; language?: string }[] = [];
  const transcribe = async (audio: Uint8Array, type: string, options?: { language?: string }) => {
    heard.push({ size: audio.length, type, ...options });
    return "hello there";
  };
  const plain = chatServer({ agents: [fake], cwd, setup });
  const speaking = chatServer({ agents: [fake], cwd, setup, transcribe, dictationLanguages: ["ar", "en"] });
  try {
    const flag = async (server: typeof plain) => {
      const { transcribe, languages } = (await (await server.handle(call("agents")))!.json()) as {
        transcribe: boolean;
        languages: string[];
      };
      return { transcribe, languages };
    };
    expect(await flag(plain)).toEqual({ transcribe: false, languages: [] });
    expect(await flag(speaking)).toEqual({ transcribe: true, languages: ["ar", "en"] });
    const post = (server: typeof plain, body: BodyInit, type: string) =>
      server.handle(
        new Request("http://127.0.0.1/chat/transcribe", {
          method: "POST",
          headers: { "content-type": type },
          body,
        }),
      );

    expect((await post(plain, new Uint8Array(10), "audio/webm"))!.status).toBe(404);
    const ok = await post(speaking, new Uint8Array(1234), "audio/webm;codecs=opus");
    expect(await ok!.json()).toEqual({ text: "hello there" });
    expect(heard).toEqual([{ size: 1234, type: "audio/webm" }]);
    // a language if the page says one (a code, nothing else)
    const said = (language: string) =>
      speaking.handle(
        new Request(`http://127.0.0.1/chat/transcribe?language=${language}`, {
          method: "POST",
          headers: { "content-type": "audio/webm" },
          body: new Uint8Array(5),
        }),
      );
    await said("ar");
    await said("x%22%3E");
    expect(heard.slice(1)).toEqual([
      { size: 5, type: "audio/webm", language: "ar" },
      { size: 5, type: "audio/webm" },
    ]);
    // what a form from another site could send, and nothing at all
    expect((await post(speaking, "x", "text/plain"))!.status).toBe(415);
    expect((await post(speaking, "x", "multipart/form-data; boundary=x"))!.status).toBe(415);
    expect((await post(speaking, new Uint8Array(0), "audio/webm"))!.status).toBe(400);
    expect((await post(speaking, new Uint8Array(10 * 1024 * 1024 + 1), "audio/webm"))!.status).toBe(413);
    expect((await speaking.handle(call("transcribe")))!.status).toBe(405);
    expect(heard).toHaveLength(3);
  } finally {
    plain.close();
    speaking.close();
  }
});

// The real engine, where its models are installed (1.6 GB: not fetched for a test)
const MODELS = `${process.env.HOME}/.local/share/acp-chat/models`;
const COHERE = `${MODELS}/cohere-transcribe-arabic-07-2026-Q4_K_M.gguf`;
const VOXLINGUA = `${MODELS}/lang-id-voxlingua107-ecapa-Q8_0.gguf`;
test.skipIf(!existsSync(COHERE) || !existsSync(VOXLINGUA))(
  "speech: transcribe.cpp writes down a spoken sentence, picked or identified, and says what's missing",
  async () => {
    const { speech } = await import("../src/speech.ts");
    // a sentence spoken by espeak-ng or flite if there's one here, as a browser would record it (opus in webm)
    const voice = ["espeak-ng", "espeak", "flite"].find(
      (name) => spawnSync("sh", ["-c", `command -v ${name}`]).status === 0,
    );
    if (!voice) return;
    const folder = mkdtempSync(join(tmpdir(), "acp-chat-speech-"));
    const wav = join(folder, "said.wav");
    spawnSync(
      voice,
      voice === "flite" ? ["-t", "the middle prayer", "-o", wav] : ["-w", wav, "the middle prayer"],
    );
    const recording = new Uint8Array(
      spawnSync(
        "ffmpeg",
        ["-hide_banner", "-loglevel", "error", "-i", wav, "-c:a", "libopus", "-f", "webm", "pipe:1"],
        { maxBuffer: 1 << 24 },
      ).stdout,
    );
    const engine = speech({ languageModels: { ar: COHERE, en: COHERE }, identify: VOXLINGUA });
    try {
      // picked, and Auto (identified among Arabic and English: no other model to fall back on)
      expect((await engine(recording, "audio/webm", { language: "en" })).toLowerCase()).toContain(
        "middle prayer",
      );
      expect((await engine(recording, "audio/webm")).toLowerCase()).toContain("middle prayer");
      await expect(engine(new Uint8Array([1, 2, 3]), "audio/webm")).rejects.toThrow(/ffmpeg/);
      await expect(engine(recording, "audio/webm", { language: "fr" })).rejects.toThrow(
        /no speech model for "fr"/,
      );
      await expect(
        speech({ languageModels: { en: join(folder, "none.gguf") } })(recording, "audio/webm"),
      ).rejects.toThrow(/no speech model at/);
    } finally {
      engine.close();
      rmSync(folder, { recursive: true, force: true });
    }
  },
  180_000,
);

test("server: the page's context goes before each message it comes with, and isn't saved as typed", async () => {
  const folder = mkdtempSync(join(tmpdir(), "acp-chat-context-"));
  const server = chatServer({ agents: [fake], cwd, setup, store: folder });
  try {
    const created = await server.handle(
      call("sessions", { json: { agent: "fake", context: "About hn/1." } }),
    );
    const { id } = (await created!.json()) as { id: string };
    const prompt = async (json: unknown) =>
      JSON.parse(
        (
          (await events((await server.handle(call(`sessions/${id}/messages`, { json })))!))[0] as {
            text: string;
          }
        ).text,
      ).prompt as string;
    expect(await prompt({ text: "show", context: "[on page 3]" })).toBe("About hn/1.\n\n[on page 3]\n\nshow");
    expect(await prompt({ text: "show", context: "[on page 4]" })).toBe("[on page 4]\n\nshow");
    expect(await prompt({ text: "show", context: 7 })).toBe("show");
    const saved = (await (await server.handle(call(`chats/${id}`)))!.json()) as {
      chat: { messages: { role: string; text: string }[] };
    };
    expect(saved.chat.messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual([
      "show",
      "show",
      "show",
    ]);
  } finally {
    server.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("server: settings come with a conversation, saved ones are applied, and only model and effort change", async () => {
  const server = chatServer({ agents: [fake], cwd, setup });
  try {
    const created = await server.handle(
      call("sessions", {
        json: { agent: "fake", settings: { thought_level: "nope", model: "large", mode: "read-only" } },
      }),
    );
    const { id, settings } = (await created!.json()) as {
      id: string;
      settings: { id: string; current: string }[];
    };
    // the mode isn't the page's to see or change; an unknown effort is left as it was
    expect(settings.map((option) => `${option.id}=${option.current}`)).toEqual(["model=large", "effort=low"]);

    const changed = await server.handle(
      call(`sessions/${id}/settings`, { json: { id: "effort", value: "high" } }),
    );
    expect(((await changed!.json()) as { settings: { current: string }[] }).settings[1]!.current).toBe(
      "high",
    );
    const mode = await server.handle(
      call(`sessions/${id}/settings`, { json: { id: "mode", value: "agent" } }),
    );
    expect(mode!.status).toBe(400);
    const bad = await server.handle(
      call(`sessions/${id}/settings`, { json: { id: "model", value: "huge" } }),
    );
    expect(bad!.status).toBe(400);

    const shown = await events(
      (await server.handle(call(`sessions/${id}/messages`, { json: { text: "settings" } })))!,
    );
    expect(shown[0]).toEqual({ type: "text", text: "model=large effort=high mode=agent" });

    // a saved effort that only the saved model has: the model goes first, so both apply
    const again = await server.handle(
      call("sessions", { json: { agent: "fake", settings: { thought_level: "high", model: "large" } } }),
    );
    const restored = ((await again!.json()) as { settings: { id: string; current: string }[] }).settings;
    expect(restored.map((option) => `${option.id}=${option.current}`)).toEqual([
      "model=large",
      "effort=high",
    ]);
  } finally {
    server.close();
  }
});

test("store: chats are saved as they go, listed, opened again after a restart, and deleted", async () => {
  const { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const cache = new URL("../node_modules/.cache/", import.meta.url).pathname;
  const { mkdirSync } = await import("node:fs");
  mkdirSync(cache, { recursive: true });
  const store = mkdtempSync(join(cache, "acp-chat-store-"));
  try {
    let server = chatServer({ agents: [fake], cwd, setup, store });
    const created = await server.handle(
      call("sessions", {
        json: { agent: "fake", context: "About hn/1.", about: { key: "day", label: "The day" } },
      }),
    );
    const { id } = (await created!.json()) as { id: string };
    // nothing asked yet: nothing saved
    expect(((await (await server.handle(call("chats")))!.json()) as { chats: unknown[] }).chats).toEqual([]);
    await events((await server.handle(call(`sessions/${id}/messages`, { json: { text: "hello" } })))!);

    const list = (
      (await (await server.handle(call("chats?about=day")))!.json()) as {
        chats: { id: string; title: string; messages: number; about: unknown }[];
      }
    ).chats;
    expect(list).toMatchObject([
      { id, title: "hello", messages: 2, about: { key: "day", label: "The day" } },
    ]);
    const saved = (
      (await (await server.handle(call(`chats/${id}`)))!.json()) as {
        chat: { messages: { role: string; text: string }[]; context: string };
      }
    ).chat;
    expect(saved.context).toBe("About hn/1.");
    expect(saved.messages.map((message) => `${message.role}:${message.text}`)).toEqual([
      "user:hello",
      "agent:Hello",
    ]);
    expect(statSync(join(store, `${id}.json`)).mode & 0o777).toBe(0o600);
    server.close();

    // a new server: the chat is opened again, resumed by the agent (its context went with the first message)
    server = chatServer({ agents: [fake], cwd, setup, store });
    const opened = (await (await server.handle(call(`sessions/${id}/open`, { json: {} })))!.json()) as {
      resumed: boolean;
      settings: unknown[];
    };
    expect(opened.resumed).toBe(true);
    expect(opened.settings).toHaveLength(2);
    const shown = await events(
      (await server.handle(call(`sessions/${id}/messages`, { json: { text: "show" } })))!,
    );
    expect(JSON.parse((shown[0] as { text: string }).text).prompt).toBe("show");
    server.close();

    // the agent lost it: started afresh, with the chat so far before the next message
    const file = join(store, `${id}.json`);
    writeFileSync(file, readFileSync(file, "utf8").replace(/"session":"[^"]+"/, '"session":"gone-1"'));
    server = chatServer({ agents: [fake], cwd, setup, store });
    const replayed = await events(
      (await server.handle(call(`sessions/${id}/messages`, { json: { text: "show" } })))!,
    );
    const prompt = JSON.parse((replayed[0] as { text: string }).text).prompt as string;
    expect(prompt).toMatch(/^This conversation is being picked up again/);
    expect(prompt).toContain("What it was about:\nAbout hn/1.");
    expect(prompt).toContain("User: hello\n\nYou answered: Hello");
    expect(prompt.endsWith("\n\nshow")).toBe(true);
    expect(
      ((await (await server.handle(call(`chats/${id}`)))!.json()) as { chat: { messages: unknown[] } }).chat
        .messages,
    ).toHaveLength(6);

    expect((await server.handle(call(`chats/${id}`, { method: "DELETE" })))!.status).toBe(204);
    expect(((await (await server.handle(call("chats")))!.json()) as { chats: unknown[] }).chats).toEqual([]);
    expect((await server.handle(call(`sessions/${id}/messages`, { json: { text: "x" } })))!.status).toBe(404);
    server.close();
  } finally {
    rmSync(store, { recursive: true, force: true });
  }
});

test("store: a chat says when it's answering, and an answer left running is still saved", async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const cache = new URL("../node_modules/.cache/", import.meta.url).pathname;
  mkdirSync(cache, { recursive: true });
  const store = mkdtempSync(join(cache, "acp-chat-store-"));
  const server = chatServer({ agents: [fake], cwd, setup, store });
  try {
    const { id } = (await (await server.handle(call("sessions", { json: { agent: "fake" } })))!.json()) as {
      id: string;
    };
    const waiting = events(
      (await server.handle(call(`sessions/${id}/messages`, { json: { text: "wait" } })))!,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const during = (await (await server.handle(call(`chats/${id}`)))!.json()) as { answering: boolean };
    expect(during.answering).toBe(true);
    await server.handle(call(`sessions/${id}/cancel`, { json: {} }));
    await waiting;
    const after = (await (await server.handle(call(`chats/${id}`)))!.json()) as {
      answering: boolean;
      chat: { messages: { role: string; stopped?: string }[] };
    };
    expect(after.answering).toBe(false);
    expect(after.chat.messages.map((message) => `${message.role}:${message.stopped ?? ""}`)).toEqual([
      "user:",
      "agent:cancelled",
    ]);
  } finally {
    server.close();
    rmSync(store, { recursive: true, force: true });
  }
});

test("answers: a note before a tool call is a step; the answer is the text after", async () => {
  const { AnswerRecord } = await import("../src/store.ts");
  // Codex: each message has its id
  const codex = new AnswerRecord();
  codex.text("I'll look up ", "m1");
  codex.text("the posts.", "m1");
  codex.tool("t1", { title: "mcp.digest.sql", status: "in_progress", input: { query: "SELECT 1" } });
  codex.tool("t1", { title: "", status: "completed", output: "1" });
  codex.text("There is ", "m2");
  codex.text("one.", "m2");
  expect(codex.parts).toEqual([
    { text: "I'll look up the posts.", step: true },
    { tool: { title: "mcp.digest.sql", status: "completed", input: { query: "SELECT 1" }, output: "1" } },
    { text: "There is one." },
  ]);
  expect(codex.answer).toBe("There is one.");

  // no ids: a tool call between texts is what splits them; two messages with no tool between stay apart
  const plain = new AnswerRecord();
  plain.text("Let me check.");
  plain.refused("Bash");
  plain.text("Done.");
  expect(plain.parts).toEqual([
    { text: "Let me check.", step: true },
    { tool: { title: "Bash", status: "refused" } },
    { text: "Done." },
  ]);
  expect(plain.answer).toBe("Done.");
  const two = new AnswerRecord();
  two.text("First.", "a");
  two.text("Second.", "b");
  expect(two.answer).toBe("First.\n\nSecond.");
});

test("store: chats can be renamed and pinned, pinned ones come first in their order, answering ones say so", async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const cache = new URL("../node_modules/.cache/", import.meta.url).pathname;
  mkdirSync(cache, { recursive: true });
  const store = mkdtempSync(join(cache, "acp-chat-store-"));
  const server = chatServer({ agents: [fake], cwd, setup, store });
  const list = async () =>
    (
      (await (await server.handle(call("chats")))!.json()) as {
        chats: { id: string; title: string; named: boolean; pinned?: number; answering: boolean }[];
      }
    ).chats;
  const patch = (id: string, json: unknown) => server.handle(call(`chats/${id}`, { method: "PATCH", json }));
  try {
    const ids: string[] = [];
    for (const text of ["first", "second", "third"]) {
      const { id } = (await (await server.handle(call("sessions", { json: { agent: "fake" } })))!.json()) as {
        id: string;
      };
      await events((await server.handle(call(`sessions/${id}/messages`, { json: { text } })))!);
      ids.push(id);
      // the list is latest first, to the millisecond: two chats saved in the same one would tie
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const [a, b, c] = ids as [string, string, string];
    expect((await list()).map((chat) => chat.title)).toEqual(["third", "second", "first"]);

    expect((await patch(a, { name: "  My first  " }))!.status).toBe(204);
    expect((await list()).find((chat) => chat.id === a)).toMatchObject({ title: "My first", named: true });
    // still in its place: renaming isn't news
    expect((await list()).map((chat) => chat.id)).toEqual([c, b, a]);

    await patch(a, { pinned: true });
    await patch(b, { pinned: true });
    expect((await list()).map((chat) => [chat.id, chat.pinned])).toEqual([
      [a, 0],
      [b, 1],
      [c, undefined],
    ]);
    await server.handle(call("chats/order", { json: { ids: [b, a] } }));
    expect((await list()).map((chat) => chat.id)).toEqual([b, a, c]);

    // a new message to the open conversation keeps its name and pin (they were changed in it too)
    await events((await server.handle(call(`sessions/${a}/messages`, { json: { text: "more" } })))!);
    expect((await list()).find((chat) => chat.id === a)).toMatchObject({ title: "My first", pinned: 1 });

    await patch(a, { name: null, pinned: false });
    expect((await list()).find((chat) => chat.id === a)).toMatchObject({ title: "first", named: false });
    expect((await list())[0]!.id).toBe(b);

    const waiting = events(
      (await server.handle(call(`sessions/${c}/messages`, { json: { text: "wait" } })))!,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await list()).find((chat) => chat.id === c)!.answering).toBe(true);
    await server.handle(call(`sessions/${c}/cancel`, { json: {} }));
    await waiting;
    expect((await patch("00000000-0000-0000-0000-000000000000", { name: "x" }))!.status).toBe(404);
  } finally {
    server.close();
    rmSync(store, { recursive: true, force: true });
  }
});

/** A store in the test cache, removed after. */
async function withStore(run: (folder: string) => Promise<void>): Promise<void> {
  const { mkdirSync } = await import("node:fs");
  const cache = new URL("../node_modules/.cache/", import.meta.url).pathname;
  mkdirSync(cache, { recursive: true });
  const folder = mkdtempSync(join(cache, "acp-chat-store-"));
  try {
    await run(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function open(
  server: ReturnType<typeof chatServer>,
  json: unknown = { agent: "fake" },
): Promise<string> {
  return ((await (await server.handle(call("sessions", { json })))!.json()) as { id: string }).id;
}

test("server: the app's tools show cards in the answer being written; a card's change is saved", async () => {
  await withStore(async (store) => {
    const server = chatServer({ agents: [fake], cwd, setup, store });
    try {
      const id = await open(server, { agent: "fake", about: { key: "p1", label: "A patient" } });
      expect(server.about(id)).toEqual({ key: "p1", label: "A patient" });
      // not answering: nowhere to show it
      expect(server.show(id, { kind: "x" })).toBe(false);
      const response = (await server.handle(call(`sessions/${id}/messages`, { json: { text: "wait" } })))!;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(server.show(id, { kind: "bilan", tests: ["NFS"] }, "Bilan proposé : NFS")).toBe(true);
      // read as it comes: the card, then changed while the answer is still being written
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      const { value } = await reader.read();
      const shown = JSON.parse(value!.split("\n")[0]!) as { type: string; id: string; data: unknown };
      expect(shown).toMatchObject({ type: "app", data: { kind: "bilan", tests: ["NFS"] } });
      const early = await server.handle(
        call(`chats/${id}/apps/${shown.id}`, {
          method: "PATCH",
          json: { data: { kind: "bilan", lines: 1 } },
        }),
      );
      expect(early!.status).toBe(204);
      await server.handle(call(`sessions/${id}/cancel`, { json: {} }));
      while (!(await reader.read()).done);

      const saved = async () =>
        ((await (await server.handle(call(`chats/${id}`)))!.json()) as { chat: { messages: any[] } }).chat;
      expect((await saved()).messages[1].parts).toContainEqual({
        app: { kind: "bilan", lines: 1 },
        id: shown.id,
        said: "Bilan proposé : NFS",
      });
      const changed = await server.handle(
        call(`chats/${id}/apps/${shown.id}`, {
          method: "PATCH",
          json: { data: { kind: "bilan", applied: true }, text: "Bilan proposé : NFS (appliqué)" },
        }),
      );
      expect(changed!.status).toBe(204);
      expect((await saved()).messages[1].parts).toContainEqual({
        app: { kind: "bilan", applied: true },
        id: shown.id,
        said: "Bilan proposé : NFS (appliqué)",
      });
      // and an agent picking it up afresh reads it in words
      const { replay } = await import("../src/store.ts");
      expect(replay((await saved()) as never)).toContain("[Bilan proposé : NFS (appliqué)]");
    } finally {
      server.close();
    }
  });
});

test("server: a message's label and images; images refused by an agent that can't read them", async () => {
  await withStore(async (store) => {
    const server = chatServer({ agents: [fake], cwd, setup, store });
    try {
      const id = await open(server);
      const png = { mimeType: "image/png", data: "iVBORw0KGgo=" };
      const answer = await events(
        (await server.handle(
          call(`sessions/${id}/messages`, { json: { text: "show", label: "Read it", images: [png, png] } }),
        ))!,
      );
      expect(JSON.parse((answer[0] as { text: string }).text).blocks).toEqual(["text", "image", "image"]);
      const { chat } = (await (await server.handle(call(`chats/${id}`)))!.json()) as { chat: any };
      expect(chat.messages[0]).toMatchObject({ role: "user", text: "show", label: "Read it", images: 2 });
      const list = (await (await server.handle(call("chats")))!.json()) as { chats: { title: string }[] };
      expect(list.chats[0]!.title).toBe("Read it");

      const bad = await server.handle(
        call(`sessions/${id}/messages`, {
          json: { text: "x", images: [{ mimeType: "text/html", data: "PGI+" }] },
        }),
      );
      expect(bad!.status).toBe(400);
    } finally {
      server.close();
    }
    const blind = chatServer({
      agents: [{ ...fake, prepare: () => ({ instructionsInPrompt: false, env: { FAKE_NO_IMAGES: "1" } }) }],
      cwd,
      setup,
    });
    try {
      const id = await open(blind);
      const refused = await blind.handle(
        call(`sessions/${id}/messages`, {
          json: { text: "x", images: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }] },
        }),
      );
      expect(refused!.status).toBe(400);
      expect(((await refused!.json()) as { error: string }).error).toMatch(/doesn't read images/);
    } finally {
      blind.close();
    }
  });
});

test("server: what the page shows goes to the agent only when it changed", async () => {
  const server = chatServer({ agents: [fake], cwd, setup });
  try {
    const id = await open(server);
    const prompt = async (context: string) =>
      JSON.parse(
        (
          (
            await events(
              (await server.handle(call(`sessions/${id}/messages`, { json: { text: "show", context } })))!,
            )
          )[0] as { text: string }
        ).text,
      ).prompt as string;
    expect(await prompt("Patient: 40 y")).toBe("Patient: 40 y\n\nshow");
    expect(await prompt("Patient: 40 y")).toBe("show");
    expect(await prompt("Patient: 40 y, 70 kg")).toBe("Patient: 40 y, 70 kg\n\nshow");
  } finally {
    server.close();
  }
});

test("server: HTTP tool servers get the chat's id", async () => {
  const server = chatServer({
    agents: [fake],
    cwd,
    setup: {
      instructions: "",
      toolServers: [
        { name: "app", url: "http://127.0.0.1:9/mcp", headers: { authorization: "Bearer t" }, tools: ["x"] },
      ],
    },
  });
  try {
    const id = await open(server);
    const shown = JSON.parse(
      (
        (
          await events((await server.handle(call(`sessions/${id}/messages`, { json: { text: "show" } })))!)
        )[0] as { text: string }
      ).text,
    );
    expect(shown.session.mcpServers).toEqual([
      {
        type: "http",
        name: "app",
        url: "http://127.0.0.1:9/mcp",
        headers: [
          { name: "authorization", value: "Bearer t" },
          { name: "x-acp-chat", value: id },
        ],
      },
    ]);
  } finally {
    server.close();
  }
});
