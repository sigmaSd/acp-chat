// How to run each agent over ACP, locked down to the app's tools. Every agent here is a coding agent with its
// own tools (shell, files, web, browser) and the user's own connectors (Google Drive, mail…); a chat in an
// app gets none of them, only the app's tool servers. Each agent turns things off differently, and new
// versions add new tools, so this is checked by `node tools/probe.ts`, which asks each agent what it can call.
//
//   Claude    @agentclientprotocol/claude-agent-acp over the user's own `claude`: no built-in tools,
//             only the MCP servers given (not the account's connectors), no settings files, our system prompt.
//   Codex     @agentclientprotocol/codex-acp over the user's own `codex`: CODEX_CONFIG turns off every tool
//             feature on by default and the user's own MCP servers (~/.codex/config.toml), gives a model
//             catalog without the tools a model brings itself (codexCatalog), read-only sandbox, no web
//             search, no skills list or message_user tools (CODEX_PROMPT); our instructions in place of
//             Codex's own prompt.
//   opencode  `opencode acp` (built in): every permission denied but the app's tools (read and shell offered
//             but refused, which its free models need), no project config and none of the user's Claude Code
//             files; instructions go before the first message.
//   local     acp-chat's own agent (src/local-agent.ts), for the model servers on this computer (llamatop,
//             llama-server, Ollama, LM Studio): it has no tools but the app's, and sends only its instructions.
//
// An app whose setup allows the web (`web: true`) gets each agent's own web tools back: Claude's WebSearch
// and WebFetch, Codex's live search, opencode's websearch and webfetch.
//
// The adapters are the app's dependencies (or on PATH); `findBin` looks in the app's node_modules/.bin first,
// then on PATH, then where installers put programs (`programFolders`). They always run over the user's own
// `claude` or `codex` (`overProgram`), found where it was installed and signed in to their subscription, never
// over the copies their npm packages bring (some 800 MB, which apps leave out: ignoredOptionalDependencies).
// Not found, the agent is offered as not installed, with `install`, where to get it.
//
// A packaged app (Electron, a single-file bundle) doesn't carry node_modules: it bundles the small adapter
// scripts and gives them as `adapter`, run on `node` (Electron's own, as Node).

import { execFile } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentSpec, ModelFacts, Setup } from "./agent.ts";
import { findModels } from "./local-models.ts";

/** Codex features that are on by default and give the model something to do beyond the app's tools. */
const CODEX_OFF = [
  "apps",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "code_mode_host",
  "computer_use",
  "goals",
  "hooks",
  "image_generation",
  "in_app_browser",
  "multi_agent",
  "plugins",
  "plugin_sharing",
  "remote_plugin",
  "shell_tool",
  "skill_mcp_dependency_install",
  "skill_search",
  "sleep_tool",
  "tool_suggest",
  "unified_exec",
  "view_image",
];

export type AgentOptions = {
  /** The adapter's executable, if not found by `findBin`. */
  command?: string;
  /** Where to look for node_modules/.bin (the app's folder). */
  root?: string;
  /** A model to ask for, in the agent's own naming. */
  model?: string;
  /**
   * Claude and Codex: the adapter's script, bundled with the app (its `dist/index.js` packed into one file),
   * run on `node` instead of the adapter's command from node_modules.
   */
  adapter?: string;
  /**
   * The Node that runs `adapter`: this process's by default. In Electron, Electron's executable, run as Node
   * (ELECTRON_RUN_AS_NODE is set for it).
   */
  node?: string;
  /** The user's own `claude` or `codex`, if not found by `findProgram`. */
  program?: string;
  /**
   * local: a model server of the app's own (OpenAI's API, "http://127.0.0.1:8080" or ".../v1"), listed before
   * the ones found on this computer.
   */
  url?: string;
  /** local: `url`'s key (else llamatop's, when its settings have none). */
  key?: string;
  /** local: false to use `url` only, without looking for the servers running here. */
  discover?: boolean;
  /**
   * local: also llamatop on the user's other computers, over Tailscale (src/local-models.ts). Off by default:
   * an app that says nothing leaves the computer must change its words first.
   */
  devices?: boolean;
  /** local, with `devices`: a file to remember the computers that ran llamatop, to say "pc is off". */
  seen?: string;
};

/** Where to get each agent's program. */
export const INSTALL = {
  claude: "https://github.com/anthropics/claude-code",
  codex: "https://github.com/openai/codex",
  opencode: "https://opencode.ai",
  local: "https://github.com/ggml-org/llama.cpp",
};

/** The local agent's script: the TypeScript source here, or beside the built package (dist/, vp pack). */
const LOCAL_AGENT = fileURLToPath(
  ["./local-agent.ts", "./local-agent.mjs"]
    .map((name) => new URL(name, import.meta.url))
    .find((url) => existsSync(url)) ?? new URL("./local-agent.ts", import.meta.url),
);

/**
 * How to run the adapter over the user's own `program` (named to the adapter by `variable`), never over the
 * copy the adapter's npm package brings: that copy may be another version than the one the user updates and
 * signs in to, and apps leave it out (pnpm-workspace.yaml's ignoredOptionalDependencies). With `adapter`
 * (a bundled script), on `node`; without, the adapter's own command (`findBin`) with the program's path.
 * Without the program, the bare name: offered as not installed, with where to get it.
 */
function overProgram(
  options: AgentOptions,
  name: string,
  variable: string,
): { command?: string; args?: string[]; env?: Record<string, string> } {
  const program = options.program ?? findProgram(name);
  if (!program) return { command: name };
  if (!options.adapter) return { env: { [variable]: program } };
  const node = options.node ?? process.execPath;
  return {
    command: node,
    args: [options.adapter],
    env: {
      [variable]: program,
      // Electron's executable is Node only when told so
      ...(process.versions.electron && node === process.execPath ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    },
  };
}

/** `spec` started as `run` says, with its environment added to what the setup gives. */
function runAs(
  spec: AgentSpec,
  run: { command?: string; args?: string[]; env?: Record<string, string> },
): AgentSpec {
  const { env } = run;
  return {
    ...spec,
    ...(run.command ? { command: run.command } : {}),
    ...(run.args ? { args: run.args } : {}),
    prepare: (setup) => {
      const prepared = spec.prepare(setup);
      return env ? { ...prepared, env: { ...prepared.env, ...env } } : prepared;
    },
  };
}

/** Claude Code through its ACP adapter. */
export function claude(options: AgentOptions = {}): AgentSpec {
  return runAs(claudeSpec(options), overProgram(options, "claude", "CLAUDE_CODE_EXECUTABLE"));
}

function claudeSpec(options: AgentOptions): AgentSpec {
  return {
    id: "claude",
    label: "Claude",
    install: INSTALL.claude,
    command: options.command ?? findBin("claude-agent-acp", options.root),
    // Its "auto" mode runs tools without asking; "default" asks, so the app's policy sees every call.
    sessionOptions: { mode: "default" },
    prepare: (setup: Setup) => ({
      sessionMeta: {
        claudeCode: {
          options: {
            tools: setup.web ? ["WebSearch", "WebFetch"] : [],
            strictMcpConfig: true,
            settingSources: [],
            systemPrompt: setup.instructions,
            ...(options.model ? { model: options.model } : {}),
          },
        },
      },
      instructionsInPrompt: false,
    }),
  };
}

/**
 * The MCP servers the user gave Codex (`[mcp_servers.<name>]` in $CODEX_HOME/config.toml, ~/.codex by
 * default), which it would start in every session beside the app's (the ChatGPT desktop app adds `node_repl`,
 * which runs code). Each is turned off by name, as `enabled = false`: the session's config is merged over the
 * file, so leaving them out isn't enough.
 */
export function codexOwnServers(home = process.env.CODEX_HOME || join(homedir(), ".codex")): string[] {
  let text: string;
  try {
    text = readFileSync(join(home, "config.toml"), "utf8");
  } catch {
    return [];
  }
  const names = new Set<string>();
  // [mcp_servers.name], [mcp_servers."a name"], and their sub-tables ([mcp_servers.name.env])
  for (const m of text.matchAll(
    /^\s*\[\s*mcp_servers\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))/gm,
  )) {
    names.add(m[1] !== undefined ? JSON.parse(`"${m[1]}"`) : (m[2] ?? m[3]));
  }
  // mcp_servers.name.command = … as dotted keys at the top level
  for (const m of text.matchAll(/^\s*mcp_servers\s*\.\s*([A-Za-z0-9_-]+)\s*\./gm)) names.add(m[1]);
  return [...names];
}

/**
 * What a model's catalog entry gives it besides the app's tools: since Codex 0.17x the GPT-6 models run every
 * tool through a JavaScript `exec` runner (`tool_mode: "code_mode_only"`), and bring subagents
 * (`collaboration.spawn_agent`… from `multi_agent_version`), messages to the user while they work
 * (`experimental_supported_tools`) and `apply_patch`. No feature flag reaches these; the catalog does.
 */
const CODEX_MODEL_OFF = {
  tool_mode: null,
  multi_agent_version: null,
  experimental_supported_tools: [],
  apply_patch_tool_type: null,
  node_repl_disabled: true,
};

/**
 * A model catalog for Codex (its `model_catalog_json`) made from the one it fetched last
 * ($CODEX_HOME/models_cache.json), each model with CODEX_MODEL_OFF, written beside the system's temporary
 * files. None when Codex hasn't fetched one yet (its first run): it then uses its own, tools and all.
 */
export function codexCatalog(
  home = process.env.CODEX_HOME || join(homedir(), ".codex"),
  folder = join(tmpdir(), "acp-chat"),
): string | undefined {
  let catalog: { models?: unknown };
  try {
    catalog = JSON.parse(readFileSync(join(home, "models_cache.json"), "utf8"));
  } catch {
    return undefined;
  }
  if (!Array.isArray(catalog.models) || catalog.models.length === 0) return undefined;
  const models = catalog.models.map((model) =>
    model && typeof model === "object" ? { ...model, ...CODEX_MODEL_OFF } : model,
  );
  const file = join(folder, "codex-models.json");
  try {
    mkdirSync(folder, { recursive: true });
    // another app's Codex may be reading it: write beside it, then swap
    const next = `${file}.${process.pid}`;
    writeFileSync(next, JSON.stringify({ models }));
    renameSync(next, file);
  } catch {
    return undefined;
  }
  return file;
}

/**
 * What else Codex puts in a chat's prompt, turned off (seen with `codex debug prompt-input`, Codex 0.177.4,
 * 2026-12-15; tools/probe.ts checks it): the list of the user's skills (~13k characters) and the deferred
 * `message_user` tools (request_user_input). The user's own ~/.codex/AGENTS.md has no switch: it stays.
 */
export const CODEX_PROMPT = {
  skills: { include_instructions: false },
};
const CODEX_PROMPT_FEATURES = ["deferred_tool_world_state"];

/** Codex through its ACP adapter. */
export function codex(options: AgentOptions = {}): AgentSpec {
  return runAs(codexSpec(options), overProgram(options, "codex", "CODEX_PATH"));
}

function codexSpec(options: AgentOptions): AgentSpec {
  return {
    id: "codex",
    label: "Codex",
    install: INSTALL.codex,
    command: options.command ?? findBin("codex-acp", options.root),
    // Its sessions open in "agent" mode, which may write in the working folder, whatever the config says.
    sessionOptions: { mode: "read-only" },
    prepare: (setup: Setup) => {
      const catalog = codexCatalog();
      return {
        env: {
          CODEX_CONFIG: JSON.stringify({
            features: Object.fromEntries(
              [...CODEX_OFF, ...CODEX_PROMPT_FEATURES].map((feature) => [feature, false]),
            ),
            mcp_servers: Object.fromEntries(codexOwnServers().map((name) => [name, { enabled: false }])),
            ...(catalog ? { model_catalog_json: catalog } : {}),
            sandbox_mode: "read-only",
            web_search: setup.web ? "live" : "disabled",
            include_apply_patch_tool: false,
            ...CODEX_PROMPT,
            // the app's instructions in place of Codex's own prompt (a coding agent's, ~28k characters);
            // developer instructions empty, else the adapter would take the user's own from config.toml
            instructions: setup.instructions,
            developer_instructions: "",
            ...(options.model ? { model: options.model } : {}),
          }),
        },
        instructionsInPrompt: false,
      };
    },
    // a session's own instructions: ACP's systemPrompt, which the adapter adds as developer instructions
    sessionInstructions: (text) => ({ systemPrompt: { mode: "append", content: [{ type: "text", text }] } }),
  };
}

/** opencode, which speaks ACP itself. */
export function opencode(options: AgentOptions = {}): AgentSpec {
  const command = options.command ?? findBin("opencode", options.root);
  return {
    id: "opencode",
    label: "opencode",
    install: INSTALL.opencode,
    command,
    args: ["acp"],
    models: () => opencodeModels(command),
    prepare: (setup: Setup) => {
      // opencode 2's permission rules, in order: everything denied, then the app's tools (opencode names
      // MCP tools `<server>_<tool>`) allowed.
      //
      // Its free models (opencode/*-free, Big Pickle) refuse a request that doesn't offer opencode's own
      // read and shell tools: "Free usage limit reached", though nothing was used (medstation found this,
      // src/ai/opencode.ts). A tool denied on resource "*" isn't offered at all; denied on "**" it is
      // offered and every call is refused. So read and shell are offered that way: the model sees them,
      // can't use them, and the free models answer. (1 December 2026, opencode 2.4.1.)
      const permissions = [
        { action: "*", resource: "*", effect: "deny" },
        { action: "read", resource: "**", effect: "deny" },
        { action: "shell", resource: "**", effect: "deny" },
        ...(setup.web
          ? [
              { action: "websearch", resource: "*", effect: "allow" },
              { action: "webfetch", resource: "*", effect: "allow" },
            ]
          : []),
        ...setup.toolServers.flatMap((server) =>
          server.tools.map((tool) => ({ action: `${server.name}_${tool}`, resource: "*", effect: "allow" })),
        ),
      ];
      return {
        env: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            permissions,
            // the one search provider that works without a key of its own (medstation found it)
            ...(setup.web ? { websearch: { provider: "tinyfish" } } : {}),
            ...(options.model ? { model: options.model } : {}),
          }),
          OPENCODE_DISABLE_PROJECT_CONFIG: "1",
          OPENCODE_DISABLE_CLAUDE_CODE: "1",
          OPENCODE_DISABLE_AUTOUPDATE: "1",
        },
        instructionsInPrompt: true,
      };
    },
  };
}

/**
 * opencode's catalogue, from its server (`opencode api GET /api/model`, as medstation reads it): a model is
 * free when its usual price is nothing, in and out; it reads images when its inputs include them.
 */
function opencodeModels(command: string): Promise<Record<string, ModelFacts>> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      ["api", "GET", "/api/model"],
      { cwd: homedir(), timeout: 15_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error) return reject(error);
        try {
          const models = (JSON.parse(stdout) as { data?: OpencodeModel[] }).data ?? [];
          const facts: Record<string, ModelFacts> = {};
          for (const model of models) {
            const cost = model.cost?.[0];
            if (!model.providerID || !model.id) continue;
            const input = model.capabilities?.input;
            facts[`${model.providerID}/${model.id}`] = {
              ...(cost ? { free: !cost.input && !cost.output } : {}),
              ...(Array.isArray(input) ? { images: input.includes("image") } : {}),
            };
          }
          resolve(facts);
        } catch (failure) {
          reject(failure as Error);
        }
      },
    );
  });
}

type OpencodeModel = {
  id?: string;
  providerID?: string;
  cost?: { input?: number; output?: number }[];
  capabilities?: { input?: string[] };
};

/**
 * acp-chat's own agent, for the models running on this computer: llamatop's gateway, llama-server, Ollama, LM
 * Studio, and the app's own `url`; with `devices`, llamatop on the user's other computers too. It runs on `node` (in Electron, its own executable as Node) with the script
 * inside this package, or `adapter`, a copy of dist/local-agent.mjs that an app bundling acp-chat ships. Nothing
 * to install: it's offered when a server is running. `model`: a model's id, or "<server>/<id>".
 */
export function local(options: AgentOptions = {}): AgentSpec {
  const node = options.node ?? process.execPath;
  const found = {
    url: options.url,
    key: options.key,
    discover: options.discover,
    devices: options.devices,
    seen: options.seen,
  };
  return {
    id: "local",
    label: "Local",
    install: INSTALL.local,
    command: options.command ?? node,
    args: [options.adapter ?? LOCAL_AGENT],
    ready: async () => (await findModels(found)).length > 0,
    models: async () =>
      Object.fromEntries(
        (await findModels(found)).map((model) => [
          model.value,
          model.images === undefined ? {} : { images: model.images },
        ]),
      ),
    prepare: (setup: Setup) => ({
      env: {
        ...(options.url ? { ACP_CHAT_LOCAL_URL: options.url } : {}),
        ...(options.key ? { ACP_CHAT_LOCAL_KEY: options.key } : {}),
        ...(options.model ? { ACP_CHAT_LOCAL_MODEL: options.model } : {}),
        ...(options.discover === false ? { ACP_CHAT_LOCAL_DISCOVER: "0" } : {}),
        ...(options.devices ? { ACP_CHAT_LOCAL_DEVICES: "1" } : {}),
        ...(options.devices && options.seen ? { ACP_CHAT_LOCAL_SEEN: options.seen } : {}),
        // Electron's executable is Node only when told so
        ...(process.versions.electron && node === process.execPath ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
      },
      // its system prompt: the app's instructions, nothing else
      sessionMeta: { acpChat: { systemPrompt: setup.instructions } },
      instructionsInPrompt: false,
    }),
  };
}

/** The agents this library knows, by id. */
export const AGENTS: Record<string, (options?: AgentOptions) => AgentSpec> = {
  claude,
  codex,
  opencode,
  local,
};

/** Where a program is looked for. Defaults: this process's PATH, home folder and system. */
export type Where = { path?: string; home?: string; platform?: NodeJS.Platform; appData?: string };

/**
 * The folders programs are looked in, in order: PATH, then where installers and package managers put them.
 * An app started from the desktop's menu gets the session's PATH, which often lacks these.
 */
export function programFolders({
  path = process.env.PATH ?? "",
  home = homedir(),
  platform = process.platform,
  appData = process.env.APPDATA ?? "",
}: Where = {}): string[] {
  const at = (...parts: string[]) => join(home, ...parts);
  const nvm = (() => {
    try {
      // the newest Node nvm installed: where `npm install -g` put them
      const versions = readdirSync(at(".nvm", "versions", "node")).sort((a, b) =>
        b.localeCompare(a, "en", { numeric: true }),
      );
      return versions.length ? [at(".nvm", "versions", "node", versions[0], "bin")] : [];
    } catch {
      return [];
    }
  })();
  const usual =
    platform === "win32"
      ? [at(".local", "bin"), ...(appData ? [join(appData, "npm")] : []), at(".opencode", "bin")]
      : [
          at(".local", "bin"), // Claude Code's and Codex's installers
          at(".claude", "local"), // Claude Code's older local install
          at(".opencode", "bin"), // opencode's installer
          at(".npm-global", "bin"),
          at(".bun", "bin"),
          at(".volta", "bin"),
          ...nvm,
          "/usr/local/bin",
          "/opt/homebrew/bin",
          "/usr/bin",
        ];
  return [...new Set([...path.split(platform === "win32" ? ";" : delimiter).filter(Boolean), ...usual])];
}

/**
 * A program's full path, from `programFolders`, or null when it isn't installed. On Windows only an .exe:
 * programs are started without a shell, which can't run npm's .cmd wrappers.
 */
export function findProgram(name: string, where: Where = {}): string | null {
  const file = (where.platform ?? process.platform) === "win32" ? `${name}.exe` : name;
  for (const folder of programFolders(where)) {
    const candidate = join(folder, file);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

/**
 * `<root>/node_modules/.bin/<name>`, else the program wherever it's installed (`findProgram`), else the bare
 * name (spawn reports it; the chat offers the agent as not installed).
 */
export function findBin(name: string, root?: string): string {
  if (root) {
    const candidate = join(root, "node_modules", ".bin", name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not a dependency of the app
    }
  }
  return findProgram(name) ?? name;
}
