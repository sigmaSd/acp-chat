// acp-chat: chat with any ACP agent (Claude, Codex, opencode) from a Node app, limited to the app's own tools.
//
//   const agent = await Agent.start(claude({ root: appFolder }), { cwd: emptyFolder, setup });
//   const session = await agent.newSession();
//   for await (const event of session.prompt("What did people think?")) …
//
// The app's tools are served by a script of its own (see ./tools, `serveTools`).

export { Agent, Session, toolsOnly } from "./agent.ts";
export type {
  AgentSpec,
  ChatEvent,
  PermissionAsk,
  Policy,
  Setup,
  StartOptions,
  ToolServer,
} from "./agent.ts";
export { AGENTS, claude, codex, findBin, opencode } from "./agents.ts";
export type { AgentOptions } from "./agents.ts";
export { RpcError, RpcPeer } from "./rpc.ts";
