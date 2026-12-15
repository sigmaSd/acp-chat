# A gateway: the agents as an OpenAI-style server

acp-chat drives Claude Code, Codex and opencode for one app, in that app's server. A gateway serves them to the
user's other devices instead, over the API every chat client speaks (`/v1/models`, `/v1/chat/completions`),
the way llamatop serves local models. The first client is Llama Chat on the phone, with the phone's own tools
(browser, reminders, alarms, files). Proposed on 2026-12-12, reviewed and rewritten the same day. A first,
loopback-only step was built on 2026-12-15: see "Built so far" and "Still to do" at the end.

**Separate from llamatop.** Its own server and port (9932; llamatop's gateway is 9931), its own process and
updates, and it works on a computer without llamatop. A client that wants both lists both servers (Llama Chat
needs several servers for this: its TODO.md).

**Needs first:** `@sigmasd/tailnet`
([helix-top's plan](../../../helix-top/docs/plans/tailnet-package.md)), and Codex limited to the app's tool
servers (TODO.md, first item): until then the gateway serves Claude and opencode only.

## The providers' terms (checked 2026-12-12)

The gateway runs on the user's Claude and ChatGPT subscriptions, so it has to stay what both allow: one person,
the official agents, the person's own devices.

- **Anthropic** ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance), "Authentication
  and credential use"): subscription sign-in is for the plan's purchaser and "ordinary use of Claude Code and
  other native Anthropic applications"; advertised limits "assume ordinary, individual usage of Claude Code and
  the Agent SDK". Not allowed: offering Claude.ai login in a third-party app, routing requests through plan
  credentials "on behalf of their users", collecting or intermediating credentials or session tokens.
  Allowed: "an end user signing in to the unmodified Claude Code binary with their own Claude subscription".
  Developers building products or services on the Agent SDK are told to use API keys. Enforcement can come
  "without prior notice". Nothing is said about ACP or editors.
- **OpenAI** ([terms of use](https://openai.com/policies/terms-of-use/), 2026-01-01;
  [Codex with your ChatGPT plan](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan)):
  signing the Codex CLI in with ChatGPT is supported. Not allowed: making the account "available to anyone
  else", sharing credentials or tokens, circumventing rate limits, and "automatically or programmatically"
  extracting data or Output (not defined; Codex's own app-server and ACP adapter are programs driving it).

What the gateway does to stay inside them:

- **Only the person signed in on that computer, from their own devices.** Hard-coded, not a setting: loopback,
  and tailnet devices of the same Tailscale user that aren't tagged or shared in. No key that could be handed
  to someone else, no LAN, no internet, no "share with". The README says so, and why.
- **The official agents, unmodified, signed in through their own flows.** The gateway never reads, stores or
  passes on a credential or token. It talks ACP to `claude-agent-acp` and `codex-acp`, as acp-chat does today.
- **Ordinary use.** One turn at a time per agent (a second request waits), no retries in a loop, no batch or
  background use. It's a chat with a person on the other end.
- **Not sold as "your subscription as an API".** The README presents it as reaching your own agents from your
  phone, not as a way to get API access out of a plan.
- **Where it's unclear, the plan's own risk:** a program driving the agents through ACP isn't named by either
  provider (acp-chat already is one), and Anthropic points products built on the Agent SDK to API keys. Each
  agent also takes an API key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, opencode's providers); the gateway passes
  that through when it is set, and the README says that's the safe choice for anything past personal use. Look
  again before publishing: both pages changed in 2026.

## What it is

A library export, `gateway({ agents, port })`, and a command, `acp-gateway`, that runs it with the agents found
on the computer (`probe`).

**Listeners.** 127.0.0.1 and, through `listen()`, the tailnet addresses (own devices only, as above). Both
refuse a request whose Host isn't the address it came to or whose `Origin` is set (a web page), as llamatop's
gateway does (llamatop src/gateway.ts), and take JSON bodies only. The tool endpoint (below) listens on
127.0.0.1 only, with a token per session.

**`GET /v1/models`** answers at once from a cache: one model per agent (`claude`, `codex`, `opencode`), with
its own models as `claude/sonnet`… once a session has listed them, each with `meta.ready: true` (Llama Chat
polls this while it waits). acp-chat's `local` agent is left out: the phone reaches llamatop directly.

**`POST /v1/chat/completions`**, streamed or not: text deltas, the agent's thinking as `reasoning_content` (as
llama-server sends it), images passed on when the agent takes them. Unknown fields (`chat_template_kwargs`)
are ignored, not refused. While the agent starts, replays or thinks without output, an SSE comment every 15 s
keeps the client's read timeout (Llama Chat: 180 s) from firing. No `timings` or `n_ctx` for now: Llama Chat
cuts old tool results when it sees them, which a live session doesn't need.

## Conversations and sessions

A chat request carries the whole conversation; an agent keeps its own. So:

- **A conversation id** in an `x-conversation` header picks the session (Llama Chat sends its
  `Conversation.id`). The new input is everything after the last assistant message: tool results, an
  automatic message with a screenshot, the user's next message.
- **A rewind or edit** (the user's typed messages differ from what the session saw, by count and hash) starts a
  new session with the history replayed.
- **Without an id** (other clients), the typed user messages are matched the same way; no match starts a
  session.
- **One-shots** (no id and no tools: Llama Chat's chat titles, Rewrite, Translate) run in a short session
  closed at the end.
- **Instructions and tools are per session**, not per agent process: the request's `system` message becomes the
  session's instructions (Claude takes them with `session/new`; Codex and opencode in the first prompt), and
  its tools the session's tool server. acp-chat's `Agent` fixes both at start today (src/agent.ts `Setup`), so
  this is new there. A request without `tools` (Llama Chat's last round) stays in its session.
- **The replay** is built from the request's OpenAI messages, tool results included and capped, not from
  acp-chat's `replay` (which takes a stored chat and drops tool results and images).
- **Idle sessions** are forgotten after 30 minutes, the conversation id → agent session id kept on disk, and
  picked up with `resumeSession` when the chat comes back hours later. An agent process stops when its last
  session goes.

## The client's tools

The request's `tools` become an MCP server the gateway serves itself, one per session (a `ToolServer` with `url`
and a token header, which acp-chat already takes). The agent's own tools stay off (shell, files, web), in an
empty folder, as in every acp-chat app.

**A call.** The gateway names the call (`call_…`), ends the streamed answer with `finish_reason: "tool_calls"`,
and holds the agent's MCP request. Calls that arrive within ~100 ms go out together; a later one waits in the
session's queue and starts the next response. The agent's events are read by the session, not by one HTTP
response, so nothing is lost between requests.

**The result.** The next request's `tool` messages answer held calls by `tool_call_id` alone, whatever else
changed in the history. A screenshot sent as a separate user message is folded into that call's result as
an image.

**When the result doesn't come.**

- Each agent's limit on how long a tool may take is measured once (a "hold a call 6 minutes" check in
  tools/probe.ts); the gateway holds a call a little less than that, then answers it with "The user's device
  didn't answer" so the turn ends cleanly.
- A result for a call that already timed out is put at the start of the next prompt as text ("The reminder you
  asked for earlier was made"), never run again.
- Tool results followed by a new user message (the user tapped Stop during a confirm card, then wrote): the held
  calls are answered, the turn cancelled (`session/cancel`), then the new message sent.
- A client that hands the chat on and never comes back (Llama Chat's `new_chat`): the held call times out as
  above. Llama Chat could send the result anyway; not needed for v1.
- The phone's app killed mid-turn: the same timeout.

## Tests

Fake agent over ACP, fake `tailscale`:

- a plain answer streams, with keep-alive comments while it's silent;
- the next request with the same conversation id continues the session; a changed typed message starts a new
  one with a replay that keeps tool results;
- a tool call ends the response with `tool_calls`; the result resumes the turn by id, even with older results
  cut from the history; two calls together go out together, a late one starts the next response;
- a call past its hold time is answered with the error, and its late result is sent as text;
- Stop then a new message: calls answered, turn cancelled, the message sent;
- own device → answered; tagged or someone else's device → refused; a request with an `Origin` → refused;
- the tool endpoint refuses a wrong token.

Then by hand: Llama Chat on the phone with Claude, a reminder made through the phone's tool, a confirm card left
for two minutes.

**Later:** ACP itself over a WebSocket, for clients that want the plan, permission prompts and each tool call as
it happens.

## Built so far (2026-12-15)

The loopback-only first step, before `@sigmasd/tailnet` exists: `gateway()` (src/gateway.ts) and the
`acp-gateway` command (src/gateway-cli.ts), serving Claude and opencode; tests in tests/gateway.test.ts.

- **Listener:** 127.0.0.1 only, port 9932. Host must be 127.0.0.1, localhost or [::1] on that port; a request
  with an `Origin` is refused; chat bodies are JSON only (415 otherwise), 64 MB at most. Any `Authorization` is
  ignored: no key, no credential handled.
- **`/v1/models`:** one model per installed agent, then each agent's own models (`claude/sonnet`) once a session
  has listed them (kept in the state file across restarts), all `meta.ready: true`, `meta.kind: "chat"`.
- **`/v1/chat/completions`:** streamed or whole; text, thinking as `reasoning_content`, OpenAI finish reasons;
  errors after the headers as a `data: {"error": …}` event. Images as `data:` URLs only (the gateway fetches
  nothing); an agent that doesn't read images gets a 400. Unknown fields are ignored. `tools` are ignored too
  for now: the agent answers without them.
- **Sessions:** by `x-conversation` when sent, else by the typed user messages plus the last answer's text
  (two chats begun alike stay apart). A rewind or edit opens a new session with the chat replayed (tool calls
  and results included, capped). A message stopped before any answer, sent again with the next (Llama Chat
  leaves the empty answer out), isn't sent twice. The system message is the session's instructions (new in
  `Agent`: `SessionExtras.instructions`); the model asked for is set on the session.
- **Lifetimes:** sessions idle 30 minutes are closed (`Agent.closeSession`: ACP's session/close where the agent
  has it, Claude's adapter does); at most 20 open; an agent with no session left is stopped. A conversation
  id's session is kept in the state file (`~/.local/state/acp-gateway/state.json`) and resumed
  (session/resume) when the chat comes back, also after a restart; if the agent can't, the chat is replayed.
- **Terms:** one turn at a time per agent (a second request waits, with keep-alives), no retries. Stop (the
  client goes away) cancels the turn; an agent that doesn't confirm within 15 s loses that session. A
  comment every 15 s while nothing is sent; a turn past 30 minutes is stopped.
- **Checked by hand:** one short Claude turn with curl (3 s, through digest's `claude-agent-acp`); Llama Chat
  desktop's own client code (its `Gateway`, `apiMessages`) against the gateway with the fake agent: models,
  streaming, thinking, and a chat going on in its session without `x-conversation`.

Differs from the plan above: without an id, a request with no tools isn't a one-shot closed at the end (Llama
Chat desktop sends neither id nor tools with every message); every session is matched, and a title request
(another system message) opens a session of its own that's closed when idle or past the 20.

## Still to do

- **Tailnet listeners** (needs `@sigmasd/tailnet`): the tailnet addresses, own untagged devices only, same Host
  and Origin rules; then the phone.
- **The client's tools** as an MCP server the gateway serves per session (127.0.0.1 only, a token per session):
  calls out as `tool_calls`, held calls resumed by `tool_call_id`, ~100 ms batching, the hold-time probe in
  tools/probe.ts, late results as text, Stop during a held call (answer it, `session/cancel`, then the new
  message). Instructions per session work already; the tool servers are still per agent process (`Setup`).
- **Codex**, once TODO.md's first item is settled. Its instructions are per process (`CODEX_CONFIG`
  `developer_instructions`), so per-session instructions need another way there (the first prompt).
- **Images in a replay** are said as "[n image(s), not kept]"; a screenshot folded into a tool result comes
  with the tools.
- **README** section before it ships in a release (the bin is in package.json): your own agents from your own
  devices, why there's no key, the API key choice for anything past personal use. Look at both providers'
  terms again then.
- **Llama Chat:** send `x-conversation` (its `Conversation.id`), list several servers (llamatop and this), and
  maybe mark title/rewrite requests as one-shots (a header) so they don't hold a session open.

