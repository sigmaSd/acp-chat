// How to run each agent over ACP, locked down to the app's tools. Every agent here is a coding agent with its
// own tools (shell, files, web, browser) and the user's own connectors (Google Drive, mail…); a chat in an
// app gets none of them, only the app's tool servers. Each agent turns things off differently, and new
// versions add new tools, so this is checked by `node tools/probe.ts`, which asks each agent what it can call.
//
//   Claude    @agentclientprotocol/claude-agent-acp (it bundles its own Claude Code): no built-in tools,
//             only the MCP servers given (not the account's connectors), no settings files, our system prompt.
//   Codex     @agentclientprotocol/codex-acp (it bundles its own Codex): CODEX_CONFIG turns off every tool
//             feature on by default, read-only sandbox, no web search; our instructions as developer ones.
//   opencode  `opencode acp` (built in): every permission denied but the app's tools (read and shell offered
//             but refused, which its free models need), no project config and none of the user's Claude Code
//             files; instructions go before the first message.
//
// An app whose setup allows the web (`web: true`) gets each agent's own web tools back: Claude's WebSearch
// and WebFetch, Codex's live search, opencode's websearch and webfetch.
//
// The adapters are the app's dependencies (or on PATH); `findBin` looks in the app's node_modules/.bin first.

import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { AgentSpec, ModelFacts, Setup } from "./agent.ts";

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
};

/** Claude Code through its ACP adapter. */
export function claude(options: AgentOptions = {}): AgentSpec {
  return {
    id: "claude",
    label: "Claude",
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

/** Codex through its ACP adapter. */
export function codex(options: AgentOptions = {}): AgentSpec {
  return {
    id: "codex",
    label: "Codex",
    command: options.command ?? findBin("codex-acp", options.root),
    // Its sessions open in "agent" mode, which may write in the working folder, whatever the config says.
    sessionOptions: { mode: "read-only" },
    prepare: (setup: Setup) => ({
      env: {
        CODEX_CONFIG: JSON.stringify({
          features: Object.fromEntries(CODEX_OFF.map((feature) => [feature, false])),
          sandbox_mode: "read-only",
          web_search: setup.web ? "live" : "disabled",
          include_apply_patch_tool: false,
          developer_instructions: setup.instructions,
          ...(options.model ? { model: options.model } : {}),
        }),
      },
      instructionsInPrompt: false,
    }),
  };
}

/** opencode, which speaks ACP itself. */
export function opencode(options: AgentOptions = {}): AgentSpec {
  const command = options.command ?? findBin("opencode", options.root);
  return {
    id: "opencode",
    label: "opencode",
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

/** The agents this library knows, by id. */
export const AGENTS: Record<string, (options?: AgentOptions) => AgentSpec> = { claude, codex, opencode };

/** `<root>/node_modules/.bin/<name>`, else the first `<name>` on PATH, else the bare name (spawn reports it). */
export function findBin(name: string, root?: string): string {
  const folders = [
    ...(root ? [join(root, "node_modules", ".bin")] : []),
    ...(process.env.PATH ?? "").split(delimiter),
  ];
  for (const folder of folders) {
    const candidate = join(folder, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return name;
}
