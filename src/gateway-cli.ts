#!/usr/bin/env node
// acp-gateway: the agents on this computer as an OpenAI-style server on port 9932 (src/gateway.ts), for the
// user's own chat clients (Llama Chat: Settings → server http://127.0.0.1:9932/v1), here and, over Tailscale,
// on the user's own devices (http://<this computer's name>:9932/v1).
//
//   acp-gateway [--port 9932] [--root <folder>] [--no-tailnet] [claude] [codex] [opencode]
//   acp-gateway install [the same options]    the adapters, and a service that runs it at login (Linux)
//   acp-gateway uninstall
//
// --no-tailnet: this computer only. --root: a folder whose node_modules/.bin holds the adapters
// (claude-agent-acp, codex-acp), as tools/probe.ts takes it; without it, the ones `install` put in
// ~/.local/share/acp-gateway/adapters (src/gateway-service.ts), then PATH and where installers put programs.
// Agents named: only those (all found, by default). Its state (each conversation's session, the agents' models)
// and the agents' empty working folder are in $XDG_STATE_HOME/acp-gateway (~/.local/state/acp-gateway).

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { claude, codex, opencode, type AgentOptions } from "./agents.ts";
import type { AgentSpec } from "./agent.ts";
import { gateway } from "./gateway.ts";
import { adaptersFolder, install, uninstall } from "./gateway-service.ts";

/** The agents it serves. */
const SERVED: Record<string, (options?: AgentOptions) => AgentSpec> = { claude, codex, opencode };
const LATER: Record<string, string> = {
  local: "local models aren't served here: reach llamatop's own gateway (port 9931) instead",
};

function usage(message: string): never {
  console.error(
    `${message}\nusage: acp-gateway [install | uninstall] [--port 9932] [--root <folder>] [--no-tailnet] [claude] [codex] [opencode]`,
  );
  process.exit(2);
}

const args = process.argv.slice(2);
const command = args[0] === "install" || args[0] === "uninstall" ? args.shift() : undefined;
let port = 9932;
let root: string | undefined;
let tailnet = true;
const names: string[] = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--port") {
    port = Number(args[++i]);
    if (!Number.isInteger(port) || port < 0 || port > 65535) usage("--port: a port number");
  } else if (arg === "--root") {
    root = args[++i];
    if (!root) usage("--root: a folder");
  } else if (arg === "--no-tailnet") tailnet = false;
  else if (arg === "--help" || arg === "-h") usage("The agents on this computer as an OpenAI-style server.");
  else if (LATER[arg]) usage(LATER[arg]);
  else if (SERVED[arg]) names.push(arg);
  else usage(`no agent "${arg}" (served: ${Object.keys(SERVED).join(", ")})`);
}

if (command) {
  const say = (line: string) => console.log(`acp-gateway: ${line}`);
  try {
    // the service starts elsewhere: --root as an absolute path
    const kept = args.map((arg, i) => (args[i - 1] === "--root" ? resolve(arg) : arg));
    if (command === "install") install(process.argv[1], kept, say);
    else uninstall(say);
  } catch (error) {
    console.error(`acp-gateway ${command}: ${(error as Error).message}`);
    process.exit(1);
  }
  process.exit(0);
}

const state =
  process.platform === "win32"
    ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "acp-gateway")
    : process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "acp-gateway")
      : join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "acp-gateway");
const cwd = join(state, "work");
mkdirSync(cwd, { recursive: true });

const agents = (names.length > 0 ? names : Object.keys(SERVED)).map((name) =>
  SERVED[name]({ root: root ?? adaptersFolder() }),
);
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
  ...(tailnet ? {} : { tailnet: false as const }),
  state: join(state, "state.json"),
  log: (line) => console.error(`${stamp()} ${line}`),
}).catch((error: Error) => {
  console.error(`acp-gateway: can't listen on 127.0.0.1:${port}: ${error.message}`);
  process.exit(1);
});
console.log(`acp-gateway: http://127.0.0.1:${served.port}/v1`);
const own = served.tailnet();
console.log(
  own.length > 0
    ? `and for your own devices over Tailscale: http://${own[0]}:${served.port}/v1`
    : tailnet
      ? "not on the tailnet yet (Tailscale not running?): this computer only, tried again every minute"
      : "this computer only (--no-tailnet)",
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void served.close().then(() => process.exit(0));
  });
}
