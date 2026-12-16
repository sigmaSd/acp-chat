// acp-chat: chat with any ACP agent (Claude, Codex, opencode) from a Node app, limited to the app's own tools.
//
//   const agent = await Agent.start(claude({ root: appFolder }), { cwd: emptyFolder, setup });
//   const session = await agent.newSession();
//   for await (const event of session.prompt("What did people think?")) …
//
// The app's tools are served by a script of its own (see ./tools, `serveTools`). For a chat in a page,
// `chatServer` gives the HTTP routes and ./element the <acp-chat> panel that talks to them. `gateway` serves
// the agents to the user's own chat clients as an OpenAI-style API (the acp-gateway command, or inside an app:
// `installAdapters`, `gatewayAgents` and `agentStatus` give it its agents).

export { Agent, Session, toolsOnly } from "./agent.ts";
export type {
  AgentSpec,
  ChatEvent,
  Image,
  ModelFacts,
  PermissionAsk,
  Policy,
  SessionOption,
  SessionExtras,
  Setup,
  StartOptions,
  ToolServer,
} from "./agent.ts";
export {
  AGENTS,
  claude,
  codex,
  findBin,
  findProgram,
  INSTALL,
  local,
  opencode,
  programFolders,
} from "./agents.ts";
export { findModels } from "./local-models.ts";
export type { LocalModel, LocalOptions, LocalServer } from "./local-models.ts";
export type { AgentOptions, Where } from "./agents.ts";
export { RpcError, RpcPeer } from "./rpc.ts";
export { chatServer } from "./server.ts";
export { gateway, GatewayError } from "./gateway.ts";
export type { Gateway, GatewayOptions, TailnetStatus } from "./gateway.ts";
export {
  ADAPTERS,
  adapters,
  adaptersFolder,
  agentStatus,
  gatewayAgents,
  gatewayHome,
  installAdapters,
} from "./gateway-adapters.ts";
export type { AdapterInfo, AgentStatus, GatewayAgentsOptions, InstallOptions } from "./gateway-adapters.ts";
export type { TailscaleRunner } from "@sigmasd/tailnet";
export { AnswerRecord, ChatStore, inOrder, replay, summary } from "./store.ts";
export type {
  About,
  AnswerPart,
  ChatSummary,
  Store,
  StoredChat,
  StoredMessage,
  StoredTool,
} from "./store.ts";
export type { AgentInfo, ChatServer, ChatServerOptions, WireEvent } from "./server.ts";
export { speech } from "./speech.ts";
export { remote, type RemoteSpeechOptions } from "./remote-speech.ts";
export type { Speech, SpeechOptions, Transcribe } from "./speech.ts";
