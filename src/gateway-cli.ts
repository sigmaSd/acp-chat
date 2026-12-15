#!/usr/bin/env node
// acp-gateway: the agents on this computer as an OpenAI-style server on 127.0.0.1:9932 (src/gateway.ts), for
// the user's own chat clients (Llama Chat: Settings → server http://127.0.0.1:9932/v1).
//
//   acp-gateway [--port 9932] [--root <folder>] [claude] [opencode]
//
// --root: a folder whose node_modules/.bin holds the adapters (claude-agent-acp), as tools/probe.ts takes it;
// without it they're looked for on PATH and where installers put them. Agents named: only those (all found,
// by default). Its state (each conversation's session, the agents' models) and the agents' empty working folder
// are in $XDG_STATE_HOME/acp-gateway (~/.local/state/acp-gateway).

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { claude, opencode, type AgentOptions } from "./agents.ts";
import type { AgentSpec } from "./agent.ts";
import { gateway } from "./gateway.ts";

/** The agents it serves. Codex waits for its prompt to carry only the app's instructions (TODO.md). */
const SERVED: Record<string, (options?: AgentOptions) => AgentSpec> = { claude, opencode };
const LATER: Record<string, string> = {
  codex:
    "Codex isn't served yet: its prompt still carries the user's own skills and instructions (acp-chat's TODO.md)",
  local: "local models aren't served here: reach llamatop's own gateway (127.0.0.1:9931) instead",
};

function usage(message: string): never {
  console.error(`${message}\nusage: acp-gateway [--port 9932] [--root <folder>] [claude] [opencode]`);
  process.exit(2);
}

const args = process.argv.slice(2);
let port = 9932;
let root: string | undefined;
const names: string[] = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--port") {
    port = Number(args[++i]);
    if (!Number.isInteger(port) || port < 0 || port > 65535) usage("--port: a port number");
  } else if (arg === "--root") {
    root = args[++i];
    if (!root) usage("--root: a folder");
  } else if (arg === "--help" || arg === "-h")
    usage("The agents on this computer as an OpenAI-style server.");
  else if (LATER[arg]) usage(LATER[arg]);
  else if (SERVED[arg]) names.push(arg);
  else usage(`no agent "${arg}" (served: ${Object.keys(SERVED).join(", ")})`);
}

const state =
  process.platform === "win32"
    ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "acp-gateway")
    : process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "acp-gateway")
      : join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "acp-gateway");
const cwd = join(state, "work");
mkdirSync(cwd, { recursive: true });

const agents = (names.length > 0 ? names : Object.keys(SERVED)).map((name) => SERVED[name]({ root }));
for (const spec of agents) {
  // findBin gives back the bare name when it found nothing
  console.log(
    isAbsolute(spec.command)
      ? `${spec.label}: ${spec.command}`
      : `${spec.label}: not installed (${spec.install})`,
  );
}

const stamp = () => new Date().toISOString().slice(11, 19);
const served = await gateway({
  agents,
  cwd,
  port,
  state: join(state, "state.json"),
  log: (line) => console.error(`${stamp()} ${line}`),
}).catch((error: Error) => {
  console.error(`acp-gateway: can't listen on 127.0.0.1:${port}: ${error.message}`);
  process.exit(1);
});
console.log(`acp-gateway: http://127.0.0.1:${served.port}/v1 (this computer only)`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void served.close().then(() => process.exit(0));
  });
}
