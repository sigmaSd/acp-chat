# acp-chat

Chat with Claude, Codex or opencode from a Node app, through the
[Agent Client Protocol](https://agentclientprotocol.com) (ACP), with the agent limited to the app's own
tools. The app uses your subscriptions through the agents themselves; no model API keys.

```ts
import { Agent, claude } from "acp-chat";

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
import { serveTools } from "acp-chat/tools";

serveTools({ name: "myapp" }, [
  { name: "lookup", description: "…", input: { id: { type: "string" } }, run: ({ id }) => find(String(id)) },
]);
```

An answer is a stream of events: `text` and `thought` chunks, `tool` calls with their status, `refused`
(a permission the policy said no to) and `end` with the stop reason. `session.cancel()` stops an answer.

## Agents

| Agent | How it runs | Install in the app |
|---|---|---|
| `claude` | `claude-agent-acp`, which bundles its own Claude Code (~185 MB) | `@agentclientprotocol/claude-agent-acp` |
| `codex` | `codex-acp`, which bundles its own Codex (~175 MB) | `@agentclientprotocol/codex-acp` |
| `opencode` | `opencode acp`, built in | nothing (opencode on PATH) |

`findBin` looks for the adapter in the app's `node_modules/.bin` (pass `root`), then on PATH. Each takes
`{ model }` in the agent's own naming. A local model works through opencode, configured with a local
provider (llama.cpp, Ollama, LM Studio).

## Locked down to the app's tools

Every one of these is a coding agent with its own shell, file and web tools, and the user's own connectors
(Google Drive, mail…). A chat inside an app gets none of them, in two layers:

1. **Each agent's own settings** ([src/agents.ts](src/agents.ts)):
   - **Claude**: no built-in tools (`tools: []`), only the MCP servers given (`strictMcpConfig`; without
     it the account's connectors appear mid-conversation), no settings files, the app's system prompt.
   - **Codex**: `CODEX_CONFIG` turns off every tool feature that's on by default (shell, apps, browser and
     computer use, plugins, image generation…), read-only sandbox, no web search. Its `exec` stays, but
     it's a JavaScript runner that can only call its other tools.
   - **opencode**: every permission denied but the app's tools, no project config, none of the user's
     Claude Code files.
2. **The permission policy**: every permission request the agent sends is refused unless it's for one of
   the app's tools (`toolsOnly`, or your own `policy`). The client also offers no file system or
   terminal, so the agent can't ask the app to read or run anything.

New agent versions add tools, so check after updating an adapter or an agent:

```
node tools/probe.ts --root ~/dev/digest            # all three; or name some: claude codex
```

It gives each agent one harmless tool, then asks it to list everything it can call, read a file, fetch a
web page and run `cat`. Last run (1 December 2026, claude-agent-acp 0.113.0, codex-acp 2.12.1, opencode
2.4.1): all three pass.

## Using it from an app

Until it's published, link it: `pnpm add link:../acp-chat`. A linked package resolves to this folder,
outside `node_modules`, so Node runs the TypeScript as is.

`vp lint`, `vp test` (against a fake agent, [tests/_fake-agent.ts](tests/_fake-agent.ts)).
