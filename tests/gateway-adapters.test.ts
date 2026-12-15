import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { ADAPTERS, adapters, adaptersFolder, agentStatus, gatewayAgents } from "../src/gateway-adapters.ts";

test("gateway adapters: they go in the gateway's own data folder", () => {
  expect(adaptersFolder({ XDG_DATA_HOME: "/data" }, "linux")).toBe("/data/acp-gateway/adapters");
  expect(adaptersFolder({ LOCALAPPDATA: "C:\\Local" }, "win32")).toMatch(/acp-gateway[\\/]adapters$/);
});

test("gateway adapters: exact versions, never a range", () => {
  for (const adapter of Object.values(ADAPTERS)) expect(adapter.version).toMatch(/^\d+\.\d+\.\d+$/);
});

test("gateway adapters: what's installed, and the agents run on the Node given, over the user's programs", () => {
  const folder = mkdtempSync(join(tmpdir(), "acp-gateway-adapters-"));
  try {
    expect(adapters(folder).map((adapter) => adapter.installed)).toEqual([null, null]);
    const home = join(folder, "node_modules", "@agentclientprotocol", "claude-agent-acp");
    mkdirSync(join(home, "dist"), { recursive: true });
    writeFileSync(
      join(home, "package.json"),
      JSON.stringify({ version: "0.113.0", bin: { "claude-agent-acp": "dist/index.js" } }),
    );
    writeFileSync(join(home, "dist", "index.js"), "");
    const [claude, codex] = adapters(folder);
    expect(claude).toMatchObject({ agent: "claude", installed: "0.113.0", wanted: "0.113.0" });
    expect(claude.script).toBe(join(home, "dist", "index.js"));
    expect(codex.installed).toBeNull();

    const options = { folder, node: "/opt/node/bin/node", programs: { claude: "/opt/claude" } };
    const spec = gatewayAgents(options).find((candidate) => candidate.id === "claude")!;
    expect([spec.command, spec.args]).toEqual(["/opt/node/bin/node", [claude.script]]);
    expect(spec.prepare({ instructions: "", toolServers: [] }).env).toMatchObject({
      CLAUDE_CODE_EXECUTABLE: "/opt/claude",
    });
    const status = agentStatus(options).find((candidate) => candidate.id === "claude")!;
    expect(status).toMatchObject({
      program: "/opt/claude",
      adapter: { path: claude.script, version: "0.113.0" },
      available: true,
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
