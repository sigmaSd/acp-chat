# To do

- [ ] Codex's own tools that CODEX_OFF doesn't reach: the probe (2026-12-12, codex-acp 2.12.1, Codex 0.172.0)
      still lists `functions.exec` (a JavaScript runner, which couldn't run `cat` or read the file),
      `collaboration.*` (spawn_agent and the rest, though `multi_agent` is off), `apply_patch` (though
      `include_apply_patch_tool` is false; the sandbox is read-only) and the MCP resource tools. Find which
      settings turn them off, and make the probe fail on any tool that isn't the app's.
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
