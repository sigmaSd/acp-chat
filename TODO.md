# To do

- [ ] Codex gets the user's own MCP servers: `CODEX_CONFIG` turns features off (src/agents.ts `CODEX_OFF`)
      but keeps every `[mcp_servers.*]` from `~/.codex/config.toml`. Seen in digest 0.1.3: Codex called
      `node_repl` (added by the ChatGPT desktop app) and imported `node:fs/promises`, though digest's README
      promises "three read-only tools: no files, no shell, no web". Codex sessions should get only the app's
      tool servers; add a test with a config that declares one.
- [ ] npm: Settings → Publishing access → require 2FA and disallow tokens. The Release workflow publishes by
      itself since 0.5.1 (2026-12-08, with provenance), so tokens are no longer needed.
- [ ] Local model on another computer: src/local-models.ts finds servers on 127.0.0.1 only and reads
      llamatop's key from its settings file on this machine. Let the user type an address and key (a llamatop
      gateway reached over Tailscale, see llamatop's remote setting in ~/dev/todo/todo.md), kept with the
      app's settings, listed with the servers found. Plan (UI, where the setting lives, tests):
      [docs/plans/remote-models.md](docs/plans/remote-models.md)
