// Finding the agents' programs where users install them, and an app's bundled adapters run over the user's
// own claude or codex.

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vite-plus/test";
import {
  claude,
  codex,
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
  "bundled adapters: without the user's program, not installed",
  () => {
    const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
    process.env.PATH = join(home, "empty");
    try {
      const spec = claude({ adapter: "/app/claude-agent-acp.mjs", program: undefined });
      // found nowhere in this test's PATH (the real home's folders may have it: then it's a full path)
      if (!findProgram("claude")) expect(spec.command).toBe("claude");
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
