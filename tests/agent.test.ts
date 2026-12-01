// The client against a fake agent process: streamed answers, the permission policy, cancel, an agent dying
// mid-answer, and what reaches the agent (tool servers, session options, instructions).

import { PassThrough } from "node:stream";
import { expect, test } from "vite-plus/test";
import { Agent, toolsOnly, type AgentSpec, type ChatEvent, type Setup } from "../src/index.ts";
import { codex, opencode } from "../src/agents.ts";
import { RpcPeer } from "../src/rpc.ts";
import { serveTools } from "../src/tools.ts";

const fakeAgent = new URL("./_fake-agent.ts", import.meta.url).pathname;
const cwd = new URL(".", import.meta.url).pathname;

const setup: Setup = {
  instructions: "Answer about the digest.",
  toolServers: [
    { name: "digest", command: "node", args: ["tools.ts"], env: { DB: "x.db" }, tools: ["thread"] },
  ],
};

function fake(prepare: AgentSpec["prepare"] = () => ({ instructionsInPrompt: false })): AgentSpec {
  return { id: "fake", label: "Fake", command: process.execPath, args: [fakeAgent], prepare };
}

async function collect(events: AsyncIterable<ChatEvent>): Promise<ChatEvent[]> {
  const all: ChatEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
}

test("chat: an answer streams as text chunks and ends with the stop reason", async () => {
  const agent = await Agent.start(fake(), { cwd, setup });
  try {
    expect(agent.name).toBe("fake 1.0");
    const session = await agent.newSession();
    expect(await collect(session.prompt("hello"))).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "end", stopReason: "end_turn" },
    ]);
    // the session goes on
    const again = await collect(session.prompt("second"));
    expect(again[0]).toEqual({ type: "text", text: "second" });
  } finally {
    agent.close();
  }
});

test("policy: the app's tool is allowed, anything else is refused and reported", async () => {
  const agent = await Agent.start(fake(), { cwd, setup });
  try {
    const events = await collect((await agent.newSession()).prompt("tools"));
    expect(events).toContainEqual({ type: "refused", title: "Bash" });
    expect(events).toContainEqual({ type: "text", text: "mcp__digest__thread=yes Bash=no" });
    expect(events.filter((event) => event.type === "tool").map((event) => event.title)).toEqual([
      "mcp__digest__thread",
      "Bash",
    ]);
  } finally {
    agent.close();
  }
});

test("policy: tool names match however each agent writes them, and nothing near them", () => {
  const allow = toolsOnly(setup);
  for (const title of ["mcp__digest__thread", "digest: thread", "mcp.digest.thread", "digest_thread"]) {
    expect(allow({ title })).toBe(true);
  }
  for (const title of ["Bash", "Read /etc/hostname", "digest_threads", "evil_digest_thread", "thread", ""]) {
    expect(allow({ title })).toBe(false);
  }
});

test("cancel: a running answer stops with stopReason cancelled", async () => {
  const agent = await Agent.start(fake(), { cwd, setup });
  try {
    const session = await agent.newSession();
    const events = collect(session.prompt("wait"));
    setTimeout(() => session.cancel(), 50);
    expect(await events).toEqual([{ type: "end", stopReason: "cancelled" }]);
  } finally {
    agent.close();
  }
});

test("failure: an agent that dies mid-answer ends the stream with an error, not a hang", async () => {
  const agent = await Agent.start(fake(), { cwd, setup });
  const session = await agent.newSession();
  const seen: ChatEvent[] = [];
  await expect(
    (async () => {
      for await (const event of session.prompt("die")) seen.push(event);
    })(),
  ).rejects.toThrow(/^Fake: .*(closed|stopped)/);
  expect(seen).toEqual([{ type: "text", text: "partial" }]);
});

test("failure: a command that doesn't exist is a clear error", async () => {
  const spec = { ...fake(), command: "/nonexistent/agent" };
  await expect(Agent.start(spec, { cwd, setup })).rejects.toThrow(/can't start/);
});

test("setup: tool servers, session options, environment and prompt instructions reach the agent", async () => {
  const agent = await Agent.start(
    fake(() => ({
      env: { FAKE_ENV: "on" },
      sessionMeta: { claudeCode: { options: { tools: [] } } },
      instructionsInPrompt: true,
    })),
    { cwd, setup },
  );
  try {
    const session = await agent.newSession();
    const first = await collect(session.prompt("show"));
    const shown = JSON.parse((first[0] as { text: string }).text);
    expect(shown.session.mcpServers).toEqual([
      { name: "digest", command: "node", args: ["tools.ts"], env: [{ name: "DB", value: "x.db" }] },
    ]);
    expect(shown.session._meta).toEqual({ claudeCode: { options: { tools: [] } } });
    expect(shown.env).toBe("on");
    expect(shown.prompt).toBe("Answer about the digest.\n\nshow");
    // instructions only once
    const second = JSON.parse(((await collect(session.prompt("show")))[0] as { text: string }).text);
    expect(second.prompt).toBe("show");
  } finally {
    agent.close();
  }
});

test("agents: Codex and opencode are configured to deny everything but the app's tools", () => {
  const codexEnv = JSON.parse(codex({ command: "x" }).prepare(setup).env!.CODEX_CONFIG!);
  expect(codexEnv.features.shell_tool).toBe(false);
  expect(codexEnv.features.apps).toBe(false);
  expect(codexEnv.sandbox_mode).toBe("read-only");
  expect(codexEnv.developer_instructions).toBe("Answer about the digest.");

  const open = opencode({ command: "x" }).prepare(setup);
  expect(JSON.parse(open.env!.OPENCODE_CONFIG_CONTENT!).permission).toEqual({
    "*": "deny",
    digest_thread: "allow",
  });
  expect(open.instructionsInPrompt).toBe(true);
});

test("tools: list, call, a failing tool and an unknown one", async () => {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  serveTools(
    { name: "digest" },
    [
      {
        name: "thread",
        description: "Read a thread",
        input: { ref: { type: "string" } },
        run: ({ ref }) => {
          if (ref === "bad") throw new Error("no such thread");
          return `thread ${String(ref)}`;
        },
      },
    ],
    { input: toServer, output: fromServer },
  );
  const client = new RpcPeer(fromServer, toServer);

  const init = await client.request<{ serverInfo: { name: string } }>("initialize", {
    protocolVersion: "2025-06-18",
  });
  expect(init.serverInfo.name).toBe("digest");
  const list = await client.request<{ tools: { name: string; inputSchema: { required: string[] } }[] }>(
    "tools/list",
  );
  expect(list.tools.map((tool) => [tool.name, tool.inputSchema.required])).toEqual([["thread", ["ref"]]]);
  expect(await client.request("tools/call", { name: "thread", arguments: { ref: "hn/1" } })).toEqual({
    content: [{ type: "text", text: "thread hn/1" }],
  });
  expect(await client.request("tools/call", { name: "thread", arguments: { ref: "bad" } })).toEqual({
    content: [{ type: "text", text: "Error: no such thread" }],
    isError: true,
  });
  await expect(client.request("tools/call", { name: "nope" })).rejects.toThrow(/no tool named nope/);
});
