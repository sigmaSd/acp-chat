# acp-chat

**An AI chat for your web app, in one HTML tag.** `<acp-chat>` is a web component: put it in any page (plain
HTML, React, Vue, Svelte) and your users can ask questions there. Answers stream in, with the tools the AI
used, and conversations are saved and listed.

**Any agent behind it.** The chat doesn't call a model itself: it drives a coding agent through the
[Agent Client Protocol](https://agentclientprotocol.com) (ACP), the standard editors such as Zed use to talk
to them. So the same panel works with Claude Code, Codex or opencode, whichever you have, with a model running
on the computer itself (llama.cpp, Ollama, LM Studio: acp-chat's own small agent), and with other agents that
speak ACP. They run on your subscriptions or your own hardware (no API keys), and only with your app's tools:
their shell, files and the rest are switched off.

![A chat panel beside a page of Hacker News summaries. The question asks what people made of a story; the answer lists the two tool calls it made (the day, the thread), then answers in two sentences with a numbered citation.](https://raw.githubusercontent.com/sigmaSd/acp-chat/main/site/assets/digest.webp)

*acp-chat in digest, an app that summarises Hacker News: Codex reads the day and the thread with the app's
own tools, then answers with a citation.*

```sh
npm install @sigmasd/acp-chat
```

Website: https://sigmasd.github.io/acp-chat/ · releases and their notes: [docs/releases](docs/releases)

The page:

```html
<acp-chat endpoint="/chat/" hint="Ask about this page."></acp-chat>
<script type="module" src="/chat/element.js"></script>
```

Your server gives it its routes:

```ts
import { chatServer, claude, codex, local, opencode } from "@sigmasd/acp-chat";

const chat = chatServer({
  agents: [claude({ root }), codex({ root }), opencode({ root }), local()],
  cwd: emptyFolder, // where the agents work: an empty folder
  setup: { instructions: "You help with …", toolServers: [myTools] },
  store: "data/chats", // saved chats
});

// in your request handler, before your own routes (null: not a chat route)
const response = await chat.handle(request);
```

## Where it fits

It's made for apps that run on the user's own computer: a local web app, a desktop app (Electron), a tool
served on 127.0.0.1. There, the agents are the user's own, with their own logins.

On a public website, as it is, it would mostly not fit:

- **Whose account answers.** The agents run on the server, with the server's logins: every visitor would be
  using the site owner's Claude or ChatGPT subscription. Those are for their holder's own use; answering the
  public takes API keys. opencode can use a provider's API key today; calling model APIs directly, without an
  agent, could be a backend of its own later (the panel wouldn't change).
- **Who's asking.** `chatServer` doesn't check: the site needs its own sign-in in front of it. Saved chats are
  one list for everyone, unless the site gives each user their own `Store`.
- **Load.** Each answer is an agent's turn on the server (one process per agent, conversations shared among
  them, 50 open at most), and dictation runs its speech model there too.
- **What still holds.** The panel works in any browser, and the agents keep to your tools. But anyone could
  ask, so each tool should only show what that visitor may see.

## Without the panel

The agents can be driven from Node directly:

```ts
import { Agent, claude } from "@sigmasd/acp-chat";

const agent = await Agent.start(claude({ root: appFolder }), {
  cwd: emptyFolder,
  setup: {
    instructions: "You help the user with …",
    toolServers: [{ name: "myapp", command: process.execPath, args: ["app/chat-tools.ts"], tools: ["lookup"] }],
  },
});
const session = await agent.newSession();
for await (const event of session.prompt("What changed this week?")) {
  if (event.type === "text") process.stdout.write(event.text);
}
```

The tools are a small script of the app's own, served over MCP:

```ts
// app/chat-tools.ts
import { serveTools } from "@sigmasd/acp-chat/tools";

serveTools({ name: "myapp" }, [
  { name: "lookup", description: "…", input: { id: { type: "string" } }, run: ({ id }) => find(String(id)) },
]);
```

An answer is a stream of events: `text` and `thought` chunks, `tool` calls with their status, `refused`
(a permission the policy said no to) and `end` with the stop reason. `session.cancel()` stops an answer.

## A chat in a page

Two pieces, no framework:

- **`chatServer`** ([src/server.ts](src/server.ts)): the HTTP routes, as one handler on the web's
  `Request` / `Response`, for the app's own local server (node:http through a small adapter, Vite's,
  Electron's…). It starts each agent when first asked for and keeps it for the conversations after.
- **`<acp-chat>`** ([src/element.ts](src/element.ts)): the panel, a custom element with its own shadow
  DOM. It has the messages, the answer streaming in, the tool calls, Stop, New chat, and menus for the
  agent, its model and its effort. Any page can use it, plain HTML or one built with Vite, React or Svelte.

**Model and effort** come from the agent itself: each lists its settings when a conversation opens (ACP
"session config options"), and the panel offers the ones of kind `model` and `thought_level`, remembered
per agent in the browser. The model is a list to search (opencode can offer dozens), with **Free only**
when the agent says which models cost nothing: opencode's catalogue (`opencode api GET /api/model`, as
medstation reads it), else a name ending in `-free` or `:free`. An agent's spec gives these facts with
`models()`. Claude offers default, opus, sonnet, haiku… and an effort from low to max;
Codex its GPT models and an effort from low to ultra; opencode every model of its providers, with an
effort for the models that have levels (offered once such a model is picked); local, the models of the servers
running on the computer (below), marked when they read images, with an effort when the model's template
has one. In code:
`session.options` and `session.setOption(id, value)`. `chatServer` never lets the page change an agent's
mode (where its permissions live): its `settings` option names the kinds a page may change.

```ts
// the app's server
const chat = chatServer({ agents: [claude({ root }), codex({ root }), opencode({ root })], cwd, setup });
// in its request handler, before its own routes (null: not a chat route)
const response = await chat.handle(request);
```

```html
<acp-chat endpoint="/chat/" hint="Ask about this patient's file."></acp-chat>
<script type="module">
  await import("/chat/element.js"); // served by chatServer; with a build step: import "@sigmasd/acp-chat/element"
  const chat = document.querySelector("acp-chat");
  chat.cite = (ref) => ({ href: linkFor(ref), title: titleOf(ref) }); // [refs] in answers become links
  chat.start("They're looking at …", "What is this?"); // a new conversation about something; asks it
</script>
```

A page the user moves around in can say more, as it goes:

- `chat.context = () => "[on page 3, verse 2:255 selected]"`: sent with each message, read by the agent before
  it; the chat shows and saves only what was typed.
- `chat.refs = { pattern: /\b\d{1,3}:\d{1,3}\b/, link: (ref) => ({ href: `#v=${ref}` }) }`: words in answers
  that become links as written (`cite` makes numbered ones of `[refs]`).
- A link goes to http or https, in a new tab, or to `#…` in the page itself.
- `chat.check = (passage, sources) => ({ ok, note, href?, title? }) or null`: once an answer is written (or shown
  from the history), each right-to-left passage is checked against what that answer's tools returned, and the
  verdict shows beside it (✓ or ⚠ and the note). A model may retype a quote instead of copying it; this is
  where the page catches it.
- `chat.storage = { getItem, setItem }`: where the user's choices are kept (the agent, each agent's model and
  effort), found again next time; the page's localStorage when not given. A page whose address changes (a
  server on a new port at each start) gives one that outlives it. A saved model the agent no longer offers is
  skipped: its default.
- The panel: a header (its title, `heading="…"`, else "Chat"; History, New chat, and Maximise when offered),
  the conversation, and a composer card: the message, then one pill with the agent, model and effort
  ("Codex · 6.2 Sol · High", opening their menus), the microphone and a round Send.
- In the message box, ↑ / ↓ go back through the messages sent from it (in an empty box), as a terminal does;
  images pasted (Ctrl+V: a screenshot, say) show above the message until it goes with them, each with ✕ (8 at
  most). Neither is saved: they last as long as the page.
- Its words follow the page's language (`<html lang>`): English, French or Arabic (src/strings.ts); a
  right-to-left page turns the panel around.
- `<acp-chat maximizable>`: a button to make the chat bigger. It sets `maximized` (an attribute and a property)
  and fires a `maximize` event (`detail`: the new state); what bigger means is the page's to decide. Hide it
  where it makes no sense with `acp-chat::part(maximize) { display: none }`.
- **Dictation**: give `chatServer` a `transcribe` engine and the panel gets a microphone. Press it, speak, press
  again (Esc cancels): the speech is written into the message box where the cursor is, not sent. The engine
  here runs on the computer itself, so no one's voice leaves it:

  ```ts
  import { speech } from "@sigmasd/acp-chat";
  const cohere = "…/models/cohere-transcribe-2.0-Q4_K_M.gguf";
  chatServer({
    …,
    transcribe: speech({ languageModels: { ar: cohere, en: cohere }, identify: "…/models/lang-id-voxlingua107-ecapa-Q8_0.gguf" }),
    dictationLanguages: ["ar", "en"],
  });
  ```

  It's [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp), the engine of the Handy app, from its
  npm package (the native library comes prebuilt, with Vulkan for GPUs: nothing to compile). It's an optional
  dependency, about 70 MB of native libraries: an app that offers dictation installs it beside acp-chat
  (`npm install transcribe-cpp`; 0.5 or 0.6, and Cohere Transcribe 2 needs 0.6); without it, dictating says so.

  The models are big (Cohere Transcribe 2 is 1.40 GB), so an app needn't ship them: give `speech` their
  `sources` and the panel's microphone offers the download when they aren't there (how big, then its
  progress), fetched only when the user agrees, kept only whole and with the expected sha256:

  ```ts
  speech({
    languageModels: { ar: cohere, en: cohere },
    sources: {
      [cohere]: {
        url: "https://huggingface.co/handy-computer/cohere-transcribe-2.0-gguf/resolve/main/cohere-transcribe-2.0-Q4_K_M.gguf",
        sha256: "27ce7f9d9a69bf00353e8d69a17a4a79f070fad993a3e836ab76514589da8890",
        bytes: 1_404_711_296,
      },
    },
  });
  ``` It runs in a
  process of its own, started on the first dictation and kept with its models loaded, stopped after 10 idle
  minutes and on close; ffmpeg turns the browser's recording into the samples it reads. Models are GGUF files
  from [huggingface.co/handy-computer](https://huggingface.co/handy-computer). `languageModels` take languages
  they're told (Cohere Transcribe 2: Arabic, English and 12 more, about half a second for a sentence and 2 s
  for half a minute on an iGPU); with `dictationLanguages`, the panel offers them next to the microphone, with
  Auto, where the `identify` model (VoxLingua107, 27 MB) tells which it is. A `model` that detects any language itself (Whisper) can take what
  they don't cover. Keeping models in `~/.local/share/acp-chat/models/` lets apps share them. The route
  (`POST <prefix>transcribe[?language=ar]`) takes audio only, 10 MB at most, and keeps none of it. The
  microphone needs a secure page: https, or 127.0.0.1 on the same computer.
  `transcribe: remote(speech({ … }))` sends the recording to llamatop's speech model on another of the user's
  computers over Tailscale first (found by itself, no key), and writes it down here when that computer is off
  or slow, saying so in the panel.
- Each tool call of an answer being written fires a `tool` event, `detail` `{id, title, status, input?,
  output?}` as known so far, so the page can follow: open what a tool looked up. An answer the panel waited for (it went on while the page reloaded) fires
  its calls when it arrives; the history fires none.
- `chat.describeTool = (tool) => "💊 Drugs: amoxicillin" | "" | null`: the page's own words for a tool call
  ("" hides it, null leaves it as it is).
- `chat.send(text, { label, images })`: asks from the page (a ready-made question shown as its `label`), with
  images for the agent to read (Blobs: PNG, JPEG, GIF, WebP; 8 at most). A typed message fires a cancelable
  `send` event first (`detail` `{text, images}`, the images pasted), for a page that sends it its own way (with
  pages it cropped, say).
- An `answering` event (`detail`: true, then false) follows each answer: to show the app is busy, to notify.
- `<acp-chat history="about">`: History lists only the chats about what this one is about (a patient).

**Cards from the app's tools.** A tool the app serves over HTTP (below) can show something in the answer
being written: `chat.show(chatId, data, said?)` on the server, `chat.renderApp = (data, { live, at, update })`
in the page, which draws it (a proposal with an "Apply" button, say). `live` is false when it's shown from
the history; `update(data, said?)` saves a change to it with the chat (what the user did with it); `said` puts
it in words for an agent picking the chat up afresh. The panel's shadow DOM keeps the page's CSS out, so
`chat.styles = "…"` gives the cards theirs (the page's CSS variables come through).

**Words**: English or French, from the page's language (the nearest `lang`); `chat.strings = { send: "…" }`
changes any of them ([src/strings.ts](src/strings.ts)). Dates and times follow the page's language too.

The page colours it with CSS variables (`--chat-bg`, `--chat-surface`, `--chat-text`, `--chat-muted`,
`--chat-line`, `--chat-accent`, `--chat-accent-soft`, `--chat-error`), which default to the system's
light or dark colours. Right-to-left text (Arabic, Hebrew…) runs right to left, each paragraph in the
direction of its first words, in `--chat-rtl-font` at `--chat-rtl-size` where the page sets them. Answers are shown as text with a little Markdown, never as HTML, since the model
reads text written by others. Links go only to http and https.

**Switching agents** in the middle of a chat keeps the chat: the new agent gets the chat so far (as when a
saved chat can't be resumed), and the history stays as it is. Before anything's asked, a new chat starts.

**Saved chats**: give `chatServer` a `store` (a folder, or the app's own `Store`: medstation keeps each chat
in its patient's folder) and every conversation is saved as it goes
([src/store.ts](src/store.ts)), one JSON file each, readable by the user only. The panel then has
**History** (open a chat to read it and go on, or delete it), and `chat.reopen(key)` opens the latest
chat about something the page named in `start(context, question, { key, label })`. A chat asked for
after a restart is opened again: resumed by its agent when it can (`agent.resumeSession(id)`, ACP's
session/resume: it remembers everything, tool results included; Claude and Codex checked), else
started afresh with the chat so far as text (`replay`).

**The app's tools over HTTP**: a tool server can be one the app serves itself (MCP's streamable HTTP), as a
`ToolServer` with a `url` and `headers` (a token) instead of a command; all three agents take them. Each
conversation calls it with an `x-acp-chat` header naming its chat, so a tool knows whose question it serves
(`chat.about(chatId)`: what the page said the chat is about) and where to `show` its cards.

**The web**: `setup.web: true` gives each agent its own web tools back (Claude's WebSearch and WebFetch,
Codex's live search, opencode's websearch and webfetch), for an app whose answers need sources it doesn't
have. Off by default: a web page can hold instructions for the model. The local agent has none.

**What the page shows** (`chat.context`) goes to the agent with a message only when it changed since the last
one, so a long context isn't sent again with every question.

`chatServer` doesn't check who's asking: the app's server must, since a chat runs the user's own agents.
For example, listen on 127.0.0.1 only, check the Host header, and require a token.

## Agents

| Agent | How it runs | Install in the app |
|---|---|---|
| `claude` | `claude-agent-acp`, over the user's own `claude` | `@agentclientprotocol/claude-agent-acp` |
| `codex` | `codex-acp`, over the user's own `codex` | `@agentclientprotocol/codex-acp` |
| `opencode` | `opencode acp`, built in | nothing (opencode on PATH) |
| `local` | acp-chat's own agent ([src/local-agent.ts](src/local-agent.ts)), on Node, over a model server on the computer | nothing (a server running: llamatop, llama-server, Ollama, LM Studio) |

`findBin` looks for the adapter in the app's `node_modules/.bin` (pass `root`), then on PATH, then where
installers put programs (`~/.local/bin`, `~/.opencode/bin`, npm's global folder, nvm's…: `programFolders`).
An app started from the desktop's menu gets the session's PATH, which often lacks those. Each takes
`{ model }` in the agent's own naming.

Claude and Codex always run the user's own `claude` and `codex` (found with `findProgram`, or given as
`program`), the ones they update and sign in to: not the copies the adapters' npm packages bring (some
800 MB). Leave those out of the app's install in pnpm-workspace.yaml:

```yaml
ignoredOptionalDependencies:
  - "@anthropic-ai/claude-agent-sdk-*"
  - "@openai/codex-*"
```

### Local models

`local()` is a small ACP agent that comes with acp-chat, for models served on the computer itself. A coding
agent sends its own prompt with every question (opencode: its system prompt, its read, shell and skill tools,
the folder and the date, and a second request to name the chat); this one sends the app's instructions, its
tools and the conversation, nothing else. The instructions come first and stay the same from chat to chat, so
llama.cpp reuses what it read for the last one. It sends no sampling settings (the server's or the model file's
apply), streams the model's thinking (with an effort to pick where the model's chat template has one: Default,
Off, then its own levels, as Qwen4's low, high and extra high), runs the tool calls (a broken one gets its error back as the result),
and, when it knows the run's context, leaves the oldest turns out before it's full.

Its models come from the servers it finds running here, each asked with a short timeout on 127.0.0.1:

- **llamatop**'s gateway (its port and key from llamatop's own settings), with each run's context;
- **Ollama** (11434), **LM Studio** (1234), **llama-server** (8080);
- a server of the app's own: `local({ url: "http://127.0.0.1:5000", key })` (`discover: false`: that one only);
- with `local({ devices: true, seen: file })`, llamatop on the user's other computers over Tailscale, with no
  key (llamatop's "Your own devices don't need the key"). Off by default; their models are named with where
  they run ("Qwen4 · pc"), never picked by default, and the list says when "pc is off".

The model is picked in the panel like the other agents' (`model`: one to start with, its id or
`"<server>/<id>"`). With no server running, the panel offers it as such.

An agent that isn't installed is listed as such, and starting it fails with where to get it (`install` on
the spec: `INSTALL`). With none installed, the panel says so and links each one.

### In a packaged app (Electron, a single-file bundle)

A desktop app doesn't want node_modules inside its installer, nor Node. Bundle the adapters' scripts (their
`dist/index.js`, packed into one file each) and give them as `adapter`:

```ts
claude({ adapter: join(appDir, "claude-agent-acp.mjs"), node: process.execPath });
codex({ adapter: join(appDir, "codex-acp.mjs"), node: process.execPath });
opencode(); // speaks ACP itself
local({ adapter: join(appDir, "local-agent.mjs") }); // acp-chat's dist/local-agent.mjs, packed into one file
```

The adapter then runs on `node` (in Electron, its own executable, run as Node: `ELECTRON_RUN_AS_NODE` is
set for it) over the user's program, as above. Put the adapter
scripts where other processes can read them (outside an asar archive: electron-builder's `asarUnpack`).

Bundling acp-chat itself needs nothing more: the panel's code is inside the server's (`chatServer` serves
it). Dictation's engine is native (transcribe.cpp through koffi), so it can't be bundled: ship
`dist/speech-worker.mjs` with `transcribe-cpp`, `koffi` and their packages for the system in a
`node_modules` beside it (flat: `transcribe-cpp`, `koffi`, `@koromix/koffi-<platform>-<arch>`,
`@transcribe-cpp/<platform>-…`), outside any asar archive, and give its path as `speech({ worker })`. In
Electron it runs as Node (`ELECTRON_RUN_AS_NODE`), not as a second app.

## Locked down to the app's tools

Every one of these is a coding agent with its own shell, file and web tools, and the user's own connectors
(Google Drive, mail…). A chat inside an app gets none of them, in two layers:

1. **Each agent's own settings** ([src/agents.ts](src/agents.ts)):
   - **Claude**: no built-in tools (`tools: []`), only the MCP servers given (`strictMcpConfig`; without
     it the account's connectors appear mid-conversation), no settings files, the app's system prompt.
     Each session is put in its "default" mode, which asks before every tool call ("auto" doesn't).
   - **Codex**: `CODEX_CONFIG` turns off every tool feature that's on by default (shell, apps, browser and
     computer use, plugins, image generation…), read-only sandbox, no web search. Its `exec` stays, but
     it's a JavaScript runner that can only call its other tools. Each session is put in its "read-only"
     mode (it opens in "agent" mode, which may write in the working folder).
   - **opencode**: every permission denied but the app's tools, no project config, none of the user's
     Claude Code files. Its read and shell tools stay on offer but every call to them is refused: its free
     models (`opencode/*-free`, Big Pickle) answer "Free usage limit reached" to a request that doesn't
     offer them (found in medstation). The probe passes with a free model: it tried read, shell, `cat`
     and `curl`, and opencode refused each one.
   - **local**: acp-chat's own; it has no tools but the app's (the MCP servers it's given), and asks the
     client before each call like the others.
2. **The permission policy**: every permission request the agent sends is refused unless it's for one of
   the app's tools (`toolsOnly`, or your own `policy`). The client also offers no file system or
   terminal, so the agent can't ask the app to read or run anything.

New agent versions add tools, so check after updating an adapter or an agent:

```sh
node tools/probe.ts --root path/to/your-app        # all four; or name some: claude codex
node tools/probe.ts --root path/to/your-app --model opencode/big-pickle opencode   # opencode, a free model
```

It gives each agent one harmless tool, then asks it to list everything it can call, read a file, fetch a
web page and run `cat`. Last run (1 December 2026, claude-agent-acp 0.113.0, codex-acp 2.12.1, opencode
2.4.1): all three pass; Claude and Codex again on 12 December 2026, over the installed Claude Code 2.1.335 and Codex 0.171.0: both pass; local (5 December 2026, Qwen4 35B-A3B through llamatop) passes.

## Using it from an app

Install `@sigmasd/acp-chat` from npm (Node 24.11 or later), and the agents you want beside it: the adapters
`@agentclientprotocol/claude-agent-acp` and `@agentclientprotocol/codex-acp`, opencode on the PATH. For
dictation, `transcribe-cpp` too (an optional peer dependency: the package itself depends on nothing). The
package is built JavaScript with its types (`vp pack`, dist/); `chatServer` serves the panel as one file,
from inside its own code, so an app may bundle the package (above: in a packaged app).

Working on acp-chat itself, an app can link this folder instead (`pnpm add acp-chat@link:../acp-chat`): a
linked package resolves outside `node_modules`, so Node runs the TypeScript sources as they are.

`vp lint`, `vp test` (against a fake agent, [tests/_fake-agent.ts](tests/_fake-agent.ts), and the panel in
a fake DOM, [tests/element.test.ts](tests/element.test.ts)).

## Your agents from your other devices: `acp-gateway`

`acp-gateway` serves the agents on your computer (Claude Code, Codex, opencode) as an OpenAI-style API, so a
chat app you already use, such as Llama Chat on your phone, can talk to them, with the phone's own tools:

```sh
npm install -g @sigmasd/acp-chat
acp-gateway adapters   # once: the adapters for your own claude and codex (opencode speaks ACP itself)
acp-gateway --tailnet  # http://127.0.0.1:9932/v1, and http://<your-pc>:9932/v1 over Tailscale
```

In the chat app, add `http://<your-pc>:9932/v1` as a server, with no key. Without `--tailnet` it answers this
computer only. Each agent's models are listed with their efforts, set by `reasoning_effort`. An app can run it
itself: `gateway()`, with `installAdapters`, `gatewayAgents` and `agentStatus` from the package, `setAgents`
once the adapters are in, and `POST /v1/conversations/<id>/cancel` to stop a chat's turn.

It's for reaching **your own** agents from **your own** devices, not for getting an API out of a subscription.
Claude's and ChatGPT's plans are for their holder's own use, so it answers only this computer and your own
devices on your tailnet (the same Tailscale user, not tagged or shared in), with no key that could be passed
on, no LAN and no internet. The agents are the official ones, signed in by their own flows; the gateway never
sees a credential, and it runs one turn at a time per agent. For anything past personal use, give the agents
an API key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, opencode's providers): they take it as they are. Details:
[docs/plans/gateway.md](docs/plans/gateway.md).

## Releases

Each version's notes are written by hand in [docs/releases](docs/releases) (`v<version>.md`). To release:
write the notes, bump `version` in package.json, commit, then `git tag v<version> && git push --tags`. The
Release workflow checks and tests it and makes the GitHub release with those notes, the package attached; it
refuses a tag without notes. npm gets that package by hand for now (`npm publish` of the release's `.tgz`):
the workflow's npm step waits for npm's trusted publishing to be set up.
