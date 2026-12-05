# A fourth agent: `local`, for local models

Local models only reach acp-chat through opencode today, and opencode sends its whole coding-agent prompt with
them: its system prompt, its read and shell tools (offered, then refused), the folder and the date, the user's
global AGENTS.md and plugins, and a second request to name the session. Measured on an RX 7600 XT (Qwen4
35B-A3B through llamatop, ~750 tokens/s reading), its first prompt is 10.4k tokens: ~14 s before the first word,
a third of a 32k context. (Measured again on 5 December 2026 through acp-chat's own `opencode()` spec, opencode
2.3.2, one echo tool: 1,313 tokens for the question and a 505-token request to name the chat; `local`: 203.)
`local` is a small ACP agent of acp-chat's own that sends only what the app gives it.
It stays an ACP agent, so the rest of acp-chat doesn't change: the same sessions, cancel, tool events, policy
and probe.

**The pieces.**

- `src/local-agent.ts` (built to `dist/local-agent.mjs`): the agent side of ACP over stdio, on `src/rpc.ts`.
  `initialize`, `session/new`, `session/resume` (a session this process still has; else the client replays
  the chat), `session/prompt`, `session/cancel`, `session/set_config_option` (the model). Its system prompt is
  the app's instructions, as they are (sent in session/new's `_meta`), so every chat starts with the same
  tokens and llama.cpp reuses what it already read; the tools come next, in a fixed order. It runs the tool
  loop: streamed text and `reasoning_content` become message and thought chunks, each tool call is announced
  (`tool_call`), asked for (`session/request_permission`, so the app's policy still decides) and run, and its
  result goes back to the model. A broken call (arguments that aren't JSON, a tool that doesn't exist, a tool
  that fails) gets its error back as the result. No sampling settings are sent, and no request to name the chat.
- `src/local-mcp.ts`: a minimal MCP client (initialize, tools/list, tools/call), over stdio (on `rpc.ts`) and
  streamable HTTP (JSON or SSE answers, the session id kept, the `x-acp-chat` header passed on).
- `src/local-models.ts`: finding servers on this computer. llamatop's gateway (port and key from llamatop's
  settings file, as Inktyset reads them), Ollama (11434), LM Studio (1234), llama-server (8080) and any `url`
  given; localhost only, short timeouts. Each model's context size and whether it reads images, when the server
  says (llamatop's `meta.n_ctx`, llama-server's `/props`, Ollama's `/api/show`, LM Studio's `/api/v0/models`).
  Used by the agent (its model option) and by the spec's `models()` (the panel's facts).
- `src/agents.ts`: `local({ url, model, key, adapter, node })`, run with `node` (Electron's own, as Node) on the
  script inside the package; in `AGENTS`, the README and the probe.

**Context.** When the run's size is known, the oldest turns are dropped before a request would not fit (the
estimate is calibrated on the server's own `usage.prompt_tokens`), down to about 60% so that it doesn't happen
again on the next message (each trim makes llama.cpp read the whole prompt again). A server that answers "too
big" anyway (llama-server's `exceed_context_size_error`, which names its `n_ctx`) is trimmed for and asked again,
once.

**Open questions.** An effort setting (Qwen's thinking on or off through `chat_template_kwargs`) is left for
later. Images go only to models known to read them (else the model is told one was attached). Sessions live in
the agent's memory only: after a restart a saved chat is replayed as text, as with opencode's.
