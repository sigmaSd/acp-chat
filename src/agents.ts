// How to run each agent over ACP, locked down to the app's tools. Every agent here is a coding agent with its
// own tools (shell, files, web, browser) and the user's own connectors (Google Drive, mail…); a chat in an
// app gets none of them, only the app's tool servers. Each agent turns things off differently, and new
// versions add new tools, so this is checked by `node tools/probe.ts`, which asks each agent what it can call.
//
//   Claude    @agentclientprotocol/claude-agent-acp (it bundles its own Claude Code): no built-in tools,
//             only the MCP servers given (not the account's connectors), no settings files, our system prompt.
//   Codex     @agentclientprotocol/codex-acp (it bundles its own Codex): CODEX_CONFIG turns off every tool
//             feature on by default, read-only sandbox, no web search; our instructions as developer ones.
//   opencode  `opencode acp` (built in): every permission denied but the app's tools, no project config and
//             none of the user's Claude Code files; instructions go before the first message.
//
// The adapters are the app's dependencies (or on PATH); `findBin` looks in the app's node_modules/.bin first.

import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { AgentSpec, Setup } from "./agent.ts";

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
    prepare: (setup: Setup) => ({
      sessionMeta: {
        claudeCode: {
          options: {
            tools: [],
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
    prepare: (setup: Setup) => ({
      env: {
        CODEX_CONFIG: JSON.stringify({
          features: Object.fromEntries(CODEX_OFF.map((feature) => [feature, false])),
          sandbox_mode: "read-only",
          web_search: "disabled",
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
  return {
    id: "opencode",
    label: "opencode",
    command: options.command ?? findBin("opencode", options.root),
    args: ["acp"],
    prepare: (setup: Setup) => {
      // opencode names MCP tools `<server>_<tool>`.
      const allowed = Object.fromEntries(
        setup.toolServers.flatMap((server) =>
          server.tools.map((tool) => [`${server.name}_${tool}`, "allow"]),
        ),
      );
      return {
        env: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            permission: { "*": "deny", ...allowed },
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
