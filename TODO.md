# To do

- [ ] What Codex still puts in a chat's prompt besides the app's instructions (seen with `codex debug
      prompt-input`, 2026-12-12, Codex 0.172.0): the user's skills list (~13k characters), their own
      ~/.codex/AGENTS.md, and the `request_user_input` tool. None of it reaches anything (no tool can read
      a skill's file), but it costs tokens and mixes the user's own instructions into an app's chat. Find the
      settings, and check the prompt with `codex debug prompt-input` in tools/probe.ts.
- [ ] npm: Settings → Publishing access → require 2FA and disallow tokens. The Release workflow publishes by
      itself since 0.5.1 (2026-12-08, with provenance), so tokens are no longer needed.
- [ ] Local model on another computer: src/local-models.ts finds servers on 127.0.0.1 only. Find llamatop on
      the user's own devices through Tailscale (no address or key to type, "pc is off" when it is), leave
      speech models out of the chat list, then voice to the PC. Needs `@sigmasd/tailnet` and llamatop's "Your
      own devices don't need the key" first. Plan: [docs/plans/remote-models.md](docs/plans/remote-models.md)
- [ ] A gateway: the agents served as an OpenAI-style API (`/v1/models`, `/v1/chat/completions`) on port 9932,
      separate from llamatop, for the user's own devices over Tailscale only (no key; the subscriptions' terms
      allow one person's own use, checked 2026-12-12). Sessions by a conversation id, the client's tools as an
      MCP server the gateway serves, a call returned as `tool_calls` and resumed by its id. The loopback-only
      first step is built (2026-12-15: `acp-gateway`, Claude and opencode, no client tools); the rest needs
      `@sigmasd/tailnet`, and the Codex item above before Codex is served. Plan, with what's still to do:
      [docs/plans/gateway.md](docs/plans/gateway.md)
