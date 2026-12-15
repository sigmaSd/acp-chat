// What an app needs to run the gateway itself (Llama Chat desktop, in an Electron utility process) and the
// `acp-gateway adapters` command: the adapters in a folder of the gateway's own, at their tested versions and
// without the copies of Claude Code and Codex they would bring (the gateway runs the user's own); what's
// installed there; and the agents' specs, the adapters run on a given Node (Electron's own executable, as Node).
//
//   await installAdapters({ onProgress: (line) => … });   // npm, once, and again to update
//   const agents = gatewayAgents({ node });                 // for gateway({ agents, … })
//   agentStatus({ node })                                   // which can answer, and what's missing

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { AgentSpec } from "./agent.ts";
import { claude, codex, findBin, findProgram, opencode, programFolders } from "./agents.ts";

/** The adapters the gateway runs, at the versions acp-chat was probed with (README, "Locked down"). */
export const ADAPTERS = {
  claude: {
    agent: "claude",
    package: "@agentclientprotocol/claude-agent-acp",
    version: "0.113.0",
    bin: "claude-agent-acp",
  },
  codex: { agent: "codex", package: "@agentclientprotocol/codex-acp", version: "2.12.1", bin: "codex-acp" },
} as const;

/** Like this project's pnpm settings: a release younger than 3 days isn't taken. */
const RELEASE_AGE_MS = 3 * 24 * 3_600_000;

/** Where the gateway keeps the adapters it gets. */
export function gatewayHome(env = process.env, platform = process.platform): string {
  if (platform === "win32")
    return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "acp-gateway");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "acp-gateway");
  return join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "acp-gateway");
}

/** The folder whose node_modules holds the adapters `installAdapters` put there. */
export const adaptersFolder = (env = process.env, platform = process.platform) =>
  join(gatewayHome(env, platform), "adapters");

/** An adapter in the gateway's folder: the version wanted, the one installed (null: none) and its script. */
export type AdapterInfo = {
  agent: keyof typeof ADAPTERS;
  package: string;
  wanted: string;
  installed: string | null;
  /** The adapter's script (its package's bin), run on Node; null when it isn't installed. */
  script: string | null;
};

/** The adapters in `folder`: installed or not, which version, where their scripts are. */
export function adapters(folder = adaptersFolder()): AdapterInfo[] {
  return (Object.keys(ADAPTERS) as (keyof typeof ADAPTERS)[]).map((agent) => {
    const { package: name, version } = ADAPTERS[agent];
    const info: AdapterInfo = { agent, package: name, wanted: version, installed: null, script: null };
    const home = join(folder, "node_modules", ...name.split("/"));
    try {
      const pkg = JSON.parse(readFileSync(join(home, "package.json"), "utf8")) as {
        version?: unknown;
        bin?: string | Record<string, string>;
      };
      const bin = typeof pkg.bin === "string" ? pkg.bin : Object.values(pkg.bin ?? {})[0];
      const script = bin ? join(home, bin) : null;
      if (typeof pkg.version === "string" && script && existsSync(script)) {
        info.installed = pkg.version;
        info.script = script;
      }
    } catch {
      // not installed
    }
    return info;
  });
}

export type InstallOptions = {
  /** Where (adaptersFolder() by default). */
  folder?: string;
  /** npm's output and what's being done, line by line. */
  onProgress?: (line: string) => void;
  /** Stops npm. */
  signal?: AbortSignal;
  /** npm, if not found on PATH and where installers put programs. */
  npm?: string;
  /** The Node that runs npm's script: this process's (in Electron, its executable as Node). */
  node?: string;
};

/**
 * Installs (or updates) the adapters in `folder` with npm: the tested versions, no release under 3 days old, no
 * install scripts, without the agents' own copies. Resolves with what's installed then.
 */
export async function installAdapters(options: InstallOptions = {}): Promise<AdapterInfo[]> {
  const folder = options.folder ?? adaptersFolder();
  const say = options.onProgress ?? (() => {});
  const npm = npmCommand(options);
  mkdirSync(folder, { recursive: true });
  const before = new Date(Date.now() - RELEASE_AGE_MS).toISOString();
  const wanted = Object.values(ADAPTERS).map((adapter) => `${adapter.package}@${adapter.version}`);
  say(`adapters: ${wanted.join(", ")} → ${folder}`);
  const args = [
    "install",
    "--prefix",
    folder,
    "--omit=optional", // their own Claude Code and Codex (some 800 MB): the user's are run instead
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--save-exact",
    "--loglevel=http", // each download, as progress
    `--before=${before}`,
    ...wanted,
  ];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(npm.command, [...npm.args, ...args], {
      env: { ...process.env, ...npm.env },
      stdio: ["ignore", "pipe", "pipe"],
      signal: options.signal,
      shell: npm.shell,
    });
    let tail = "";
    const lines = (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        tail = line;
        say(line);
      }
    };
    child.stdout!.on("data", lines);
    child.stderr!.on("data", lines);
    child.once("error", (error) =>
      reject(options.signal?.aborted ? new Error("stopped") : new Error(`npm: ${error.message}`)),
    );
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else if (options.signal?.aborted) reject(new Error("stopped"));
      else reject(new Error(`npm failed (${signal ?? `exit ${code}`}): ${tail}`));
    });
  });
  const now = adapters(folder);
  for (const adapter of now) say(`${adapter.package}: ${adapter.installed ?? "not installed"}`);
  return now;
}

/** How to run npm: its script on `node` where it is one (so Electron needs no Node on PATH), else itself. */
function npmCommand(options: InstallOptions): {
  command: string;
  args: string[];
  env: Record<string, string>;
  shell: boolean;
} {
  const windows = process.platform === "win32";
  const found =
    options.npm ??
    findProgram("npm") ??
    (windows
      ? programFolders()
          .map((folder) => join(folder, "npm.cmd"))
          .find((file) => existsSync(file))
      : undefined);
  if (!found)
    throw new Error("npm isn't installed: the adapters come from npm (install Node.js: https://nodejs.org)");
  let real = found;
  try {
    real = realpathSync(found);
  } catch {
    // as found
  }
  const script = [
    real.endsWith(".js") ? real : null,
    join(dirname(found), "node_modules", "npm", "bin", "npm-cli.js"),
    join(dirname(real), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ].find((file): file is string => file !== null && existsSync(file));
  if (script) {
    const node = options.node ?? process.execPath;
    return {
      command: node,
      args: [script],
      env: process.versions.electron && node === process.execPath ? { ELECTRON_RUN_AS_NODE: "1" } : {},
      shell: false,
    };
  }
  // npm.cmd runs only through the shell
  return { command: found, args: [], env: {}, shell: windows && /\.cmd$/i.test(found) };
}

export type GatewayAgentsOptions = {
  /** The adapters' folder (adaptersFolder() by default). */
  folder?: string;
  /** A folder whose node_modules/.bin holds the adapters, used instead of `folder` (the CLI's --root). */
  root?: string;
  /** The Node that runs the adapters: this process's (in Electron, its executable as Node). */
  node?: string;
  /** The user's own programs, where `findProgram` wouldn't find them. */
  programs?: { claude?: string; codex?: string; opencode?: string };
};

/**
 * The agents the gateway serves: Claude and Codex through the adapters in `folder`, their scripts run on
 * `node` (no Node on PATH needed), over the user's own `claude` and `codex`; opencode, which speaks ACP
 * itself. An adapter not in `folder` is looked for on PATH; with `root`, in its node_modules/.bin first.
 */
export function gatewayAgents(options: GatewayAgentsOptions = {}): AgentSpec[] {
  const installed = options.root ? [] : adapters(options.folder);
  const run = (agent: keyof typeof ADAPTERS) => {
    const script = installed.find((adapter) => adapter.agent === agent)?.script;
    const program = options.programs?.[agent];
    return {
      ...(script ? { adapter: script, node: options.node } : { root: options.root }),
      ...(program ? { program } : {}),
    };
  };
  const opencodeProgram = options.programs?.opencode;
  return [
    claude(run("claude")),
    codex(run("codex")),
    opencode(opencodeProgram ? { command: opencodeProgram } : { root: options.root }),
  ];
}

/** Whether an agent can answer, and what's missing when it can't. */
export type AgentStatus = {
  id: string;
  label: string;
  /** The user's own program (claude, codex, opencode), where it is; null: not installed. */
  program: string | null;
  /**
   * Claude's and Codex's adapter: its script or command, and its version when it's the gateway's own;
   * null: not installed (`installAdapters`). opencode: null, it has none.
   */
  adapter: { path: string; version: string | null } | null;
  /** All it needs is there: the gateway lists it and can start it. */
  available: boolean;
  /** Where to get the program. */
  install: string | undefined;
};

/** What each agent gatewayAgents(options) gives has: its program, its adapter, whether it can answer. */
export function agentStatus(options: GatewayAgentsOptions = {}): AgentStatus[] {
  const installed = options.root ? [] : adapters(options.folder);
  return gatewayAgents(options).map((spec) => {
    // findBin and overProgram give back the bare name when something is missing
    const ready = isAbsolute(spec.command);
    const status: AgentStatus = {
      id: spec.id,
      label: spec.label,
      program: null,
      adapter: null,
      available: ready,
      install: spec.install,
    };
    const adapter = ADAPTERS[spec.id as keyof typeof ADAPTERS];
    if (!adapter) {
      status.program = ready ? spec.command : null;
      return status;
    }
    status.program = options.programs?.[adapter.agent] ?? findProgram(spec.id);
    const own = installed.find((candidate) => candidate.agent === spec.id);
    const bin = ready && !own?.script ? spec.command : findBin(adapter.bin, options.root);
    if (own?.script) status.adapter = { path: own.script, version: own.installed };
    else if (isAbsolute(bin)) status.adapter = { path: bin, version: null };
    status.available = ready && status.program !== null && status.adapter !== null;
    return status;
  });
}
