// `acp-gateway install` and `uninstall`: the gateway started at login, without a terminal. The adapters go in a
// folder of the gateway's own (npm, their tested versions, without the copies of Claude Code and Codex they
// would bring: the gateway runs the user's own), and on Linux a systemd user service runs `acp-gateway` with the
// arguments given to install. Elsewhere only the adapters: start it from a login item.

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { findProgram } from "./agents.ts";

/** The adapters the gateway runs, at the versions acp-chat was probed with (README, "Locked down"). */
export const ADAPTERS = {
  "@agentclientprotocol/claude-agent-acp": "^0.113.0",
  "@agentclientprotocol/codex-acp": "^2.12.1",
};

const SERVICE = "acp-gateway.service";
/** Like this project's pnpm settings: a release younger than 3 days isn't taken. */
const RELEASE_AGE_MS = 3 * 24 * 3_600_000;

/** Where the gateway keeps its own things: the adapters (and, under state/, its state). */
export function gatewayHome(env = process.env, platform = process.platform): string {
  if (platform === "win32")
    return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "acp-gateway");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "acp-gateway");
  return join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "acp-gateway");
}

/** The folder whose node_modules/.bin holds the adapters `install` put there. */
export const adaptersFolder = (env = process.env, platform = process.platform) =>
  join(gatewayHome(env, platform), "adapters");

/** A systemd unit's word: quoted, with its backslashes, quotes and specifiers (%) escaped. */
const word = (text: string) => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;

/** The user service's unit file: `command` (node and the script, then the arguments) with this PATH. */
export function unitFile(command: string[], path: string): string {
  return [
    "[Unit]",
    "Description=acp-gateway: your agents as an OpenAI-style server for your own devices (port 9932)",
    "",
    "[Service]",
    `ExecStart=${command.map(word).join(" ")}`,
    // the agents and their adapters are found as in the shell install ran from (systemd's own PATH is short)
    `Environment=${word(`PATH=${path}`)}`,
    "Restart=on-failure",
    "RestartSec=10",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** Installs (or updates) the adapters in `adaptersFolder()`. */
export function installAdapters(log: (line: string) => void): void {
  const npm = findProgram("npm") ?? join(dirname(process.execPath), "npm");
  const folder = adaptersFolder();
  mkdirSync(folder, { recursive: true });
  const before = new Date(Date.now() - RELEASE_AGE_MS).toISOString();
  const wanted = Object.entries(ADAPTERS).map(([name, range]) => `${name}@${range}`);
  log(`adapters: ${wanted.join(", ")} → ${folder}`);
  execFileSync(
    npm,
    [
      "install",
      "--prefix",
      folder,
      "--omit=optional", // their own Claude Code and Codex (some 800 MB): the user's are run instead
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      `--before=${before}`,
      ...wanted,
    ],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
}

const unitPath = () =>
  join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", SERVICE);

/**
 * The adapters, then (Linux) the service: `acp-gateway <args>` at every login, started now. `script` is the
 * command's own file: one in npx's cache would be gone later, so that is refused.
 */
export function install(script: string, args: string[], log: (line: string) => void): void {
  if (/[\\/]_npx[\\/]/.test(script)) {
    throw new Error(
      "install the command first (npm install -g @sigmasd/acp-chat), then run acp-gateway install",
    );
  }
  installAdapters(log);
  if (process.platform !== "linux") {
    log(
      `adapters installed. Start "acp-gateway ${args.join(" ")}" from a login item to have it run on its own.`,
    );
    return;
  }
  const systemctl = findProgram("systemctl") ?? "systemctl";
  const unit = unitPath();
  mkdirSync(dirname(unit), { recursive: true });
  writeFileSync(unit, unitFile([process.execPath, script, ...args], process.env.PATH ?? "/usr/bin:/bin"));
  execFileSync(systemctl, ["--user", "daemon-reload"], { stdio: "inherit" });
  execFileSync(systemctl, ["--user", "enable", SERVICE], { stdio: "inherit" });
  // restart, not start: an install that updates takes effect now
  execFileSync(systemctl, ["--user", "restart", SERVICE], { stdio: "inherit" });
  log(`service: ${unit}, started, and at every login from now on`);
  log("its log: journalctl --user -u acp-gateway -f");
}

/** Stops and removes the service and the adapters (its state, the conversations' sessions, stays). */
export function uninstall(log: (line: string) => void): void {
  if (process.platform === "linux") {
    const systemctl = findProgram("systemctl") ?? "systemctl";
    try {
      execFileSync(systemctl, ["--user", "disable", "--now", SERVICE], { stdio: "inherit" });
    } catch {
      // not installed
    }
    rmSync(unitPath(), { force: true });
    execFileSync(systemctl, ["--user", "daemon-reload"], { stdio: "inherit" });
    log("service stopped and removed");
  }
  rmSync(adaptersFolder(), { recursive: true, force: true });
  log(`adapters removed (${adaptersFolder()})`);
}
