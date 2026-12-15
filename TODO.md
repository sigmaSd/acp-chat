# To do

- [ ] npm: Settings → Publishing access → require 2FA and disallow tokens. The Release workflow publishes by
      itself since 0.5.1 (2026-12-08, with provenance), so tokens are no longer needed.
- [ ] Local model on another computer: src/local-models.ts finds servers on 127.0.0.1 only. Find llamatop on
      the user's own devices through Tailscale (no address or key to type, "pc is off" when it is), leave
      speech models out of the chat list, then voice to the PC. Needs `@sigmasd/tailnet` and llamatop's "Your
      own devices don't need the key" first. Plan: [docs/plans/remote-models.md](docs/plans/remote-models.md)
- [ ] The gateway (`acp-gateway`, built 2026-12-15): move src/tailnet.ts into `@sigmasd/tailnet` once it
      exists, measure each agent's tool-call hold time (tools/probe.ts), and try it by hand from the phone with
      Llama Chat. Plan, with what's built and what's left: [docs/plans/gateway.md](docs/plans/gateway.md)
