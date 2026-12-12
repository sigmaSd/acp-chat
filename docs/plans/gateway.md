# A gateway: the agents as an OpenAI-style server

acp-chat drives Claude Code, Codex, opencode and `local` for one app, in that app's server. A gateway serves them
to any client instead, over the API every chat client speaks (`/v1/models`, `/v1/chat/completions`), the way
llamatop serves local models: Llama Chat on the phone, scripts, other apps. It runs on the user's subscriptions
on that computer, for the user's own devices only. Proposed on 2026-12-12, not built yet.

**Separate from llamatop.** Its own server and port (9932; llamatop's gateway is 9931), its own process and
updates, and it works on a computer without llamatop. A client that wants both lists both servers (Llama Chat
needs several servers for this: its TODO.md).

**Needs first:** `@sigmasd/tailnet`
([helix-top's plan](../../../helix-top/docs/plans/tailnet-package.md)), for `listen()` and the owner check.

**What it is.** A library export, `gateway({ agents, port })`, and a command, `acp-gateway`, that runs it with
the agents found on the computer (`probe`). 127.0.0.1 always; the tailnet through `listen()`: the user's own
devices (same Tailscale user, not tagged) get in without a key, anything else is refused. No key on
loopback either: this computer is the user's. Never on a LAN or the internet: these are the user's
subscriptions, not for others.

**The API.**

- `GET /v1/models`: one model per agent found (`claude`, `codex`, `opencode`, `local`), with the agent's own
  models as `claude/sonnet`… when it lists them.
- `POST /v1/chat/completions`, streamed or not: the answer as text deltas; the agent's thinking as
  `reasoning_content` (as llama-server sends it); images in the request passed on when the agent takes them.
- The agent's own tools stay off (shell, files, web), in an empty folder, as in every acp-chat app.

**Sessions.** A chat request carries the whole conversation; an agent keeps its own. The gateway keeps one
live session per conversation and matches a request to it by its messages: the session that has seen exactly
the request's messages but the last user (or tool) message goes on. Anything else (an edited message, a chat
that moved to this agent from another model) starts a new session with the history replayed as the first
prompt (acp-chat's `replay`). Sessions idle for 30 minutes are closed.

**The client's tools** (the new part). Llama Chat's tools are the phone's (browser, reminders, alarms, files);
the agent must call them, not its own. The request's `tools` become an MCP server the gateway serves itself, at
a per-session URL (a `ToolServer` with `url`, which acp-chat already takes). When the agent calls one:

1. the gateway ends the streamed answer with `finish_reason: "tool_calls"` and the call, and holds the agent's
   MCP request open;
2. the client runs the tool (with its own confirm card) and sends the next request with the result as a `tool`
   message;
3. the gateway finds the waiting session by its messages, answers the held MCP call with the result, and
   streams the rest of the agent's turn.

A client that doesn't come back within 5 minutes gets the call answered with an error and the turn ended. The
tools change only with the request's `tools`: a different list starts a new session.

**Tests** (fake agent over ACP, fake `tailscale`): a plain answer streams; the next request continues the same
session; an edited history starts a new one with the replay; a tool call ends the response with `tool_calls`
and the result resumes the turn; the timeout ends it; own device without a key → answered, someone else's →
refused. Then by hand: Llama Chat on the phone with Claude, a reminder made through the phone's tool.

**Later:** ACP itself over a WebSocket, for clients that want the plan, permission prompts and each tool call as
it happens.
