# A gateway: the agents as an OpenAI-style server

acp-chat drives Claude Code, Codex and opencode for one app, in that app's server. A gateway serves them to the
user's other devices instead, over the API every chat client speaks (`/v1/models`, `/v1/chat/completions`),
the way llamatop serves local models. The first client is Llama Chat on the phone, with the phone's own tools
(browser, reminders, alarms, files). Proposed on 2026-12-12, reviewed and rewritten the same day. Built on
2026-12-15: see "Built" and "Still to do" at the end for where it differs from the plan below.

**Separate from llamatop.** Its own server and port (9932; llamatop's gateway is 9931), its own process and
updates, and it works on a computer without llamatop. A client that wants both lists both servers (Llama Chat
needs several servers for this: its TODO.md).

**Needed first:** `@sigmasd/tailnet`
([helix-top's plan](../../../helix-top/docs/plans/tailnet-package.md)), and Codex limited to the app's tool
servers (TODO.md). The package doesn't exist yet, so src/tailnet.ts carries helix-top's code in its shape, to
be swapped for it; Codex's prompt was settled on 2026-12-15 (below).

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
changed in the history.

**What the user wrote meanwhile** (a message queued while the answer is written, a screenshot, the client's
background work) comes as user messages after the results. The agent is told in the same turn, with ACP's
`_session/steering`, once it says it has the results. Measured on 2026-12-27 (Claude, Codex, opencode, a call held
1.5 s, then a result and a message):

- in the tool's result: Claude and opencode refuse to do what it says, since a tool said it, not the user;
- steered while the call waits: Claude moves the call to the background, and its result is lost to the answer;
- `session/cancel`, then a prompt (what the gateway did until 0.7.4): the model reads that the user interrupted
  it, and its last result may be lost;
- steered once the results are in: both read, nothing interrupted, on Claude and Codex.

**When the result doesn't come.**

- Each agent's limit on how long a tool may take is measured once (a "hold a call 6 minutes" check in
  tools/probe.ts); the gateway holds a call a little less than that, then answers it with "The user's device
  didn't answer" so the turn ends cleanly.
- A result for a call that already timed out is put at the start of the next prompt as text ("The reminder you
  asked for earlier was made"), never run again.
- A user message that leaves a call without its result: the client gave the call up. The held calls are answered,
  the turn cancelled (`session/cancel`), then the new message sent.
- Stop while a call waits: the client says so, with `POST /v1/conversations/<id>/cancel`. The gateway doesn't guess
  it from the messages.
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
- a message after the results: told in the turn, nothing cancelled; a call left without its result: turn cancelled,
  the message sent;
- own device → answered; tagged or someone else's device → refused; a request with an `Origin` → refused;
- the tool endpoint refuses a wrong token.

Then by hand: Llama Chat on the phone with Claude, a reminder made through the phone's tool, a confirm card left
for two minutes.

**Later:** ACP itself over a WebSocket, for clients that want the plan, permission prompts and each tool call as
it happens.

## Built (2026-12-15)

`gateway()` (src/gateway.ts), the `acp-gateway` command (src/gateway-cli.ts), src/tailnet.ts; tests in
tests/gateway.test.ts with the fake agent (tests/_fake-agent.ts calls the client's tools over MCP) and a fake
`tailscale`. All of the plan above, with these choices:

- **Listeners:** 127.0.0.1, and, once the user turns it on (`tailnet: true`, `--tailnet`, `setTailnet()` while
  it runs), this computer's tailnet addresses on the same port when Tailscale runs (tried again every minute
  until it does). The tailnet listener checks the
  peer first (`tailscale whois`: same user, untagged), then Host (its names and addresses) and Origin, as the
  loopback one does. Chat bodies JSON only.
- **The client's tools:** an MCP endpoint per session on another 127.0.0.1 port, `/mcp/<key>` with a bearer
  token per session, streamable HTTP with plain-JSON answers. It's registered before session/new:
  Claude connects to its tool servers while the session opens. The server is called `device`; the agent's
  permission asks pass only for the session's own tools of the client (`PermissionAsk.sessionId`, new in
  `Agent`), and opencode, which allows tools per process, gets `device_*`. A request with other tools than
  the session has tells the agent (`notifications/tools/list_changed` on the GET stream it opens), and the
  next prompt waits up to 2 s for it to list them again: Claude takes the tools a turn has when it starts. A
  session opened without tools keeps none (Llama Chat sends them from the first message). No `tools`, or
  `[]`, means none, as with OpenAI: a chat's last tool round sends `[]`, and the agent's further calls in that
  turn are refused.
- **One turn at a time per agent**, through a line per agent. A turn whose answer ended with `tool_calls`
  gives its place up while it waits, and takes it again for the results (or a call's timeout): Llama Chat's
  `agent` tool runs a chat on the same agent from inside a turn, which would otherwise wait for its parent
  until the hold ran out.
- **Holding a call**, as `node tools/hold.ts` measured each agent's own wait for an MCP tool (2026-12-15,
  claude-agent-acp 0.113.0, codex-acp 2.12.1, opencode): Claude 60 s, raised to 6 minutes by the gateway
  (`MCP_TOOL_TIMEOUT`, which reaches Claude Code through its adapter: 90 s gave 90 s), so held 5 minutes;
  Codex 300 s, held 290 s; opencode over 6 minutes, held 5.
- **One-shots:** `x-one-shot: 1` instead of "no id and no tools", which would also catch every message of a
  client that sends neither (Llama Chat desktop until now). Without an id, sessions are matched by the typed
  messages and the last answer's text.
- **Instructions per session:** Claude and opencode as before (session/new `_meta`, the first prompt); Codex
  through ACP's `systemPrompt` (`AgentSpec.sessionInstructions`), which its adapter adds to the developer
  instructions.
- **Codex's prompt** (TODO.md's item, settled): `skills.include_instructions = false` drops the skills list,
  `features.deferred_tool_world_state = false` the `message_user` tools, and `instructions` replaces Codex's
  own ~28k-character prompt with the app's (all acp-chat apps, not only the gateway). The user's own
  ~/.codex/AGENTS.md has no switch in Codex 0.177.4 and stays. `node tools/probe.ts --prompt-only codex`
  checks it with `codex debug prompt-input`, nothing sent to a model.
- **Replays** carry the last 8 images of the chat, marked `[image n]` in the text.
- **Stop:** a response that goes away mid-answer stops the turn (held calls answered "The user stopped this.",
  session/cancel); one that ended with `tool_calls` doesn't: `POST /v1/conversations/<id>/cancel` (or
  `gateway.cancel(id)`) does, at once, and resolves when the turn is over. A request that edits a chat with an
  id while its turn waits for results stops that turn first.
- **Lifecycle:** the start is all or nothing (a port taken leaves nothing listening); an agent gets 60 s to
  start (`initialize`) and a session 2 minutes to open; `close()` resolves once the listeners are closed and
  the agents' processes have exited (killed after 5 s).
- **Inside an app** (Llama Chat desktop, in an Electron utility process): `installAdapters({onProgress})`,
  `adapters()` (installed versions), `gatewayAgents({node, programs})` (the adapters' scripts run on the given
  Node, Electron's executable as Node by default, so no Node on PATH), `agentStatus()`, and
  `gateway.tailnet()` / `setTailnet()` to share with the user's devices or stop without a restart. The
  adapters' versions are exact (claude-agent-acp 0.113.0, codex-acp 2.12.1).
- **Checked by hand (2026-12-15):** Claude with a client tool (the call out as `tool_calls`, the result back
  by id, "It's 17:42 (5:42 PM) on your phone"); Codex with a system message only per-session instructions
  could carry ("Bonjour !"); opencode (big-pickle, a free model) calling the client's tool; the tailnet
  listener answering this computer by its tailnet name and address; Llama Chat desktop's own client code
  against the gateway (fake agent); Claude calling a tool the chat's second request brought.
- **The adapters:** `acp-gateway adapters` puts them in ~/.local/share/acp-gateway/adapters (npm, the tested
  versions, no release under 3 days old, no install scripts, without the agents' own copies), where the
  gateway finds them without --root. It runs when started; no service (the user's choice, 2026-12-15). npm
  runs from its own script on the given Node.
- **Reviewed** by GPT-6.3 Astra (2026-12-15): tailnet opt-in, exact adapter versions, `[]` for no tools, the
  sub-chat deadlock, explicit cancel and the lifecycle came from it.

- **Models and efforts (2026-12-16):** each agent is asked for its models when it's added (a session
  opened, each model set in turn, closed; no prompt), so the first /v1/models has `claude/opus` and the rest;
  each model's efforts as `meta.efforts`, least to most, without the agent's "default" (Llama Chat's choice, so
  llamatop can say its runs' efforts in the same place; they differ by model, e.g. Claude's haiku-4-5 has
  none), as llamatop lists its runs', and `meta.agent` the agent's id. Llama Chat calls `setAgents()` after
  an adapter download (Claude in the open picker 11 s after it, the gateway not restarted).
- **Model names (2026-12-16):** `meta.title` and `meta.description` as the agent gives them ("Opus 5.5",
  "Best for everyday, complex tasks"; `claude/default`'s description names the model it stands for), and on the
  agent's own entry `meta.model`, the model its sessions open with, with that one's title; kept in the state
  file. opencode's opening model is its own pick, and changes with its providers' lists. The state file says which
  version of this each agent's lists are (`asked`): older ones are asked again at the start with /v1/models
  waiting for them, and `onModels` tells the app when the lists change. `reasoning_effort` sets the
  session's thought_level option; left out, the session keeps the one it opened with; an unknown one is a 400
  naming the levels. `setAgents()` serves agents whose adapters came after the start (Llama Chat's "Get the
  adapters" listed only opencode until a restart).

## Still to do

- **`@sigmasd/tailnet`:** done 2026-12-16, src/tailnet.ts replaced by the package's `self`, `Peers` and
  `tailnetHosts` (linked from ../tailnet until it's on npm). The listener stays the gateway's own: one port for
  127.0.0.1 and the tailnet, and OpenAI-style errors, which the package's `listen` doesn't give.
- **By hand, on the phone:** Llama Chat on the phone with Claude over the tailnet, a reminder made through the
  phone's tool, a confirm card left for two minutes.
- **Codex and opencode with a tool list that changes:** checked with Claude only.
- **Later:** ACP itself over a WebSocket, for clients that want the plan, permission prompts and each tool call
  as it happens.
