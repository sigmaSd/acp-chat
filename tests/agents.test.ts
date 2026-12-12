// Finding the agents' programs where users install them, and an app's bundled adapters run over the user's
// own claude or codex.

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vite-plus/test";
import {
  claude,
  codex,
  codexCatalog,
  codexOwnServers,
  findProgram,
  INSTALL,
  opencode,
  programFolders,
} from "../src/agents.ts";
import { Agent } from "../src/agent.ts";

const home = mkdtempSync(join(tmpdir(), "acp-chat-agents-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

function install(folder: string, name: string) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), "#!/bin/sh\n");
  chmodSync(join(folder, name), 0o755);
}

test.skipIf(process.platform === "win32")("programs: PATH first, then where installers put them", () => {
  const onPath = join(home, "path-bin");
  install(join(home, ".local", "bin"), "claude");
  install(onPath, "claude");
  install(join(home, ".opencode", "bin"), "opencode");
  expect(findProgram("claude", { home, path: onPath, platform: "linux" })).toBe(join(onPath, "claude"));
  expect(findProgram("claude", { home, path: "", platform: "linux" })).toBe(
    join(home, ".local", "bin", "claude"),
  );
  expect(findProgram("opencode", { home, path: "", platform: "linux" })).toBe(
    join(home, ".opencode", "bin", "opencode"),
  );
  expect(findProgram("nothing-here", { home, path: "", platform: "linux" })).toBeNull();
});

test.skipIf(process.platform === "win32")("programs: nvm's newest Node's global ones", () => {
  install(join(home, ".nvm", "versions", "node", "v9.11.2", "bin"), "codex");
  install(join(home, ".nvm", "versions", "node", "v24.11.0", "bin"), "codex");
  expect(findProgram("codex", { home, path: "", platform: "linux" })).toBe(
    join(home, ".nvm", "versions", "node", "v24.11.0", "bin", "codex"),
  );
});

test("programs: on Windows, npm's folder and the installers'", () => {
  const folders = programFolders({
    home: "C:\\Users\\a",
    path: "",
    platform: "win32",
    appData: "C:\\Users\\a\\AppData\\Roaming",
  });
  expect(folders).toContain(join("C:\\Users\\a", ".local", "bin"));
  expect(folders).toContain(join("C:\\Users\\a\\AppData\\Roaming", "npm"));
});

test("bundled adapters: run on the given Node over the user's program, named to the adapter", () => {
  const setup = { instructions: "Be brief.", toolServers: [] };
  const spec = claude({
    adapter: "/app/claude-agent-acp.mjs",
    node: "/opt/node",
    program: "/home/a/.local/bin/claude",
  });
  expect(spec).toMatchObject({
    command: "/opt/node",
    args: ["/app/claude-agent-acp.mjs"],
    install: INSTALL.claude,
  });
  const prepared = spec.prepare(setup);
  expect(prepared.env).toEqual({ CLAUDE_CODE_EXECUTABLE: "/home/a/.local/bin/claude" });
  // the agent's own setup kept
  expect(prepared.sessionMeta).toMatchObject({ claudeCode: { options: { systemPrompt: "Be brief." } } });
  const cx = codex({ adapter: "/app/codex-acp.mjs", node: "/opt/node", program: "/usr/bin/codex" });
  expect(cx.prepare(setup).env).toMatchObject({
    CODEX_PATH: "/usr/bin/codex",
    CODEX_CONFIG: expect.any(String),
  });
  expect(opencode().install).toBe(INSTALL.opencode);
});

test.skipIf(process.platform === "win32")(
  "without the user's program, not installed (bundled adapter or not)",
  () => {
    const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
    process.env.PATH = join(home, "empty");
    try {
      const spec = claude({ adapter: "/app/claude-agent-acp.mjs", program: undefined });
      // found nowhere in this test's PATH (the real home's folders may have it: then it's a full path)
      if (!findProgram("claude")) expect(spec.command).toBe("claude");
      // without an adapter too: the adapter's own copy is never used
      if (!findProgram("codex")) expect(codex({ root: "/app" }).command).toBe("codex");
    } finally {
      process.env.PATH = saved.PATH;
    }
  },
);

test("not installed: starting it says so, and where to get it", async () => {
  const spec = { ...opencode({ command: "acp-chat-no-such-program" }) };
  await expect(
    Agent.start(spec, { cwd: home, setup: { instructions: "", toolServers: [] } }),
  ).rejects.toThrow(`opencode isn't installed: get it at ${INSTALL.opencode}`);
});

test("Codex: the user's own MCP servers are turned off, only the app's are left", () => {
  const codexHome = join(home, "codex-home");
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(
    join(codexHome, "config.toml"),
    [
      'model = "gpt-5.6"',
      "[mcp_servers.node_repl]",
      'command = "/usr/lib/chatgpt/resources/cua_node/bin/node_repl"',
      "[mcp_servers.node_repl.env]",
      'A = "1"',
      '[mcp_servers."my drive"]',
      'url = "https://example.com/mcp"',
      "  [ mcp_servers . docs ]",
      'command = "docs"',
      "[profiles.fast]",
      'model = "x"',
    ].join("\n"),
  );
  expect(codexOwnServers(codexHome).sort()).toEqual(["docs", "my drive", "node_repl"]);
  expect(codexOwnServers(join(home, "no-codex"))).toEqual([]);

  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  try {
    const config = JSON.parse(
      codex({ command: "x" }).prepare({ instructions: "", toolServers: [] }).env!.CODEX_CONFIG!,
    );
    expect(config.mcp_servers).toEqual({
      node_repl: { enabled: false },
      "my drive": { enabled: false },
      docs: { enabled: false },
    });
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("Codex: a model catalog without the tools a model brings itself", () => {
  const codexHome = join(home, "codex-catalog");
  mkdirSync(codexHome, { recursive: true });
  expect(codexCatalog(codexHome, join(home, "catalogs"))).toBeUndefined(); // Codex never ran
  writeFileSync(
    join(codexHome, "models_cache.json"),
    JSON.stringify({
      fetched_at: "2026-12-12T00:00:00Z",
      models: [
        {
          slug: "gpt-6.2-sol",
          context_window: 500000,
          tool_mode: "code_mode_only",
          multi_agent_version: "v2",
          experimental_supported_tools: ["send_message_to_user_async"],
          apply_patch_tool_type: "freeform",
          node_repl_disabled: false,
        },
      ],
    }),
  );
  const file = codexCatalog(codexHome, join(home, "catalogs"))!;
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    models: [
      {
        slug: "gpt-6.2-sol",
        context_window: 500000,
        tool_mode: null,
        multi_agent_version: null,
        experimental_supported_tools: [],
        apply_patch_tool_type: null,
        node_repl_disabled: true,
      },
    ],
  });

  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  try {
    const config = JSON.parse(
      codex({ command: "x" }).prepare({ instructions: "", toolServers: [] }).env!.CODEX_CONFIG!,
    );
    expect(config.model_catalog_json).toMatch(/codex-models\.json$/);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("Claude and Codex run over the user's own program, never the adapter's copy", () => {
  // found: the adapter from node_modules, told where the program is
  const spec = claude({
    command: "/app/node_modules/.bin/claude-agent-acp",
    program: "/home/a/.local/bin/claude",
  });
  expect(spec.command).toBe("/app/node_modules/.bin/claude-agent-acp");
  expect(spec.prepare({ instructions: "", toolServers: [] }).env).toMatchObject({
    CLAUDE_CODE_EXECUTABLE: "/home/a/.local/bin/claude",
  });
  const cx = codex({ command: "/app/node_modules/.bin/codex-acp", program: "/usr/bin/codex" });
  expect(cx.command).toBe("/app/node_modules/.bin/codex-acp");
  expect(cx.prepare({ instructions: "", toolServers: [] }).env).toMatchObject({
    CODEX_PATH: "/usr/bin/codex",
  });
});
