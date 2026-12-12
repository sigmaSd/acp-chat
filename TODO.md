# To do

- [ ] Codex gets the user's own MCP servers: `CODEX_CONFIG` turns features off (src/agents.ts `CODEX_OFF`)
      but keeps every `[mcp_servers.*]` from `~/.codex/config.toml`. Seen in digest 0.1.3: Codex called
      `node_repl` (added by the ChatGPT desktop app) and imported `node:fs/promises`, though digest's README
      promises "three read-only tools: no files, no shell, no web". Codex sessions should get only the app's
      tool servers; add a test with a config that declares one.
- [ ] npm: Settings → Publishing access → require 2FA and disallow tokens. The Release workflow publishes by
      itself since 0.5.1 (2026-12-08, with provenance), so tokens are no longer needed.
- [ ] Local model on another computer: src/local-models.ts finds servers on 127.0.0.1 only. Find llamatop on
      the user's own devices through Tailscale (no address or key to type, "pc is off" when it is), leave
      speech models out of the chat list, then voice to the PC. Needs `@sigmasd/tailnet` and llamatop's "Your
      own devices don't need the key" first. Plan: [docs/plans/remote-models.md](docs/plans/remote-models.md)
- [ ] A gateway: the agents served as an OpenAI-style API (`/v1/models`, `/v1/chat/completions`) on port 9932,
      separate from llamatop, for the user's own devices over Tailscale only (no key; the subscriptions' terms
      allow one person's own use, checked 2026-12-12). Sessions by a conversation id, the client's tools as an
      MCP server the gateway serves, a call returned as `tool_calls` and resumed by its id. Needs
      `@sigmasd/tailnet`, and the Codex item above before Codex is served. Plan:
      [docs/plans/gateway.md](docs/plans/gateway.md)
