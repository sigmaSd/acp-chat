// `acp-gateway adapters`: the adapters the gateway runs, in a folder of its own, so it finds them without --root.
// npm, at their tested versions, without the copies of Claude Code and Codex they would bring (the gateway runs
// the user's own). Run it again to update them; delete the folder to remove them.

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { findProgram } from "./agents.ts";

/** The adapters the gateway runs, at the versions acp-chat was probed with (README, "Locked down"). */
export const ADAPTERS = {
  "@agentclientprotocol/claude-agent-acp": "^0.113.0",
  "@agentclientprotocol/codex-acp": "^2.12.1",
};

/** Like this project's pnpm settings: a release younger than 3 days isn't taken. */
const RELEASE_AGE_MS = 3 * 24 * 3_600_000;

/** Where the gateway keeps the adapters it gets. */
export function gatewayHome(env = process.env, platform = process.platform): string {
  if (platform === "win32")
    return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "acp-gateway");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "acp-gateway");
  return join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "acp-gateway");
}

/** The folder whose node_modules/.bin holds the adapters `acp-gateway adapters` put there. */
export const adaptersFolder = (env = process.env, platform = process.platform) =>
  join(gatewayHome(env, platform), "adapters");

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
