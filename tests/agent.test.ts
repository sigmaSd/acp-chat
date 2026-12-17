// The client against a fake agent process: streamed answers, the permission policy, cancel, an agent dying
// mid-answer, and what reaches the agent (tool servers, session options, instructions).

import { PassThrough } from "node:stream";
import { expect, test } from "vite-plus/test";
import { Agent, toolsOnly, type AgentSpec, type ChatEvent, type Setup } from "../src/index.ts";
import { claude, codex, opencode } from "../src/agents.ts";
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
    await agent.close();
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
    await agent.close();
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
    await agent.close();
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
  await expect(Agent.start(spec, { cwd, setup })).rejects.toThrow(
    `Fake isn't installed ("/nonexistent/agent" not found)`,
  );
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
    await agent.close();
  }
});

test("agents: Codex and opencode are configured to deny everything but the app's tools", () => {
  const codexEnv = JSON.parse(codex({ command: "x" }).prepare(setup).env!.CODEX_CONFIG!);
  expect(codexEnv.features.shell_tool).toBe(false);
  expect(codexEnv.features.apps).toBe(false);
  expect(codexEnv.sandbox_mode).toBe("read-only");
  // the app's instructions instead of Codex's own prompt; no skills list, no message_user tools
  expect(codexEnv.instructions).toBe("Answer about the digest.");
  expect(codexEnv.developer_instructions).toBe("");
  expect(codexEnv.skills).toEqual({ include_instructions: false });
  expect(codexEnv.features.deferred_tool_world_state).toBe(false);

  const open = opencode({ command: "x" }).prepare(setup);
  expect(JSON.parse(open.env!.OPENCODE_CONFIG_CONTENT!).permissions).toEqual([
    { action: "*", resource: "*", effect: "deny" },
    // offered (the free models need them) but every call refused
    { action: "read", resource: "**", effect: "deny" },
    { action: "shell", resource: "**", effect: "deny" },
    { action: "digest_thread", resource: "*", effect: "allow" },
  ]);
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

test("settings: a session lists the agent's settings, applies the spec's own, and changes one", async () => {
  const spec = { ...fake(), sessionOptions: { mode: "read-only", absent: "x" } };
  const agent = await Agent.start(spec, { cwd, setup });
  try {
    const session = await agent.newSession();
    // groups flattened; booleans (fast) left out; the spec's mode applied; an option it lacks skipped
    expect(session.options.map((option) => [option.id, option.category, option.current])).toEqual([
      ["model", "model", "mini"],
      ["effort", "thought_level", "low"],
      ["mode", "mode", "read-only"],
    ]);
    expect(session.options[0]!.values).toEqual([
      { value: "mini", name: "Mini", description: undefined, group: "Small" },
      { value: "large", name: "Large", description: "slow", group: "Big" },
    ]);
    await session.setOption("model", "large");
    expect(session.options[0]!.current).toBe("large");
    await expect(session.setOption("model", "huge")).rejects.toThrow(/isn't one of Model's values/);
    await expect(session.setOption("nope", "x")).rejects.toThrow(/no setting "nope"/);
    expect((await collect(session.prompt("settings")))[0]).toEqual({
      type: "text",
      text: "model=large effort=low mode=read-only",
    });
  } finally {
    await agent.close();
  }
});

test("agents: Claude asks before every tool call and Codex is read-only, set per session", () => {
  expect(claude({ command: "x" }).sessionOptions).toEqual({ mode: "default" });
  expect(codex({ command: "x" }).sessionOptions).toEqual({ mode: "read-only" });
});

test("models: the agent's catalogue marks which models are free; a failing one only means fewer facts", async () => {
  const told = await Agent.start(
    { ...fake(), models: async () => ({ large: { free: true }, mini: { free: false } }) },
    {
      cwd,
      setup,
    },
  );
  const failing = await Agent.start(
    {
      ...fake(),
      models: async () => {
        throw new Error("no catalogue");
      },
    },
    { cwd, setup },
  );
  try {
    const session = await told.newSession();
    expect(session.options[0]!.values.map((value) => [value.value, value.free])).toEqual([
      ["mini", false],
      ["large", true],
    ]);
    // still marked after a change sends the options again
    await session.setOption("model", "large");
    expect(session.options[0]!.values[1]!.free).toBe(true);
    const plain = await failing.newSession();
    expect(plain.options[0]!.values.map((value) => value.free)).toEqual([undefined, undefined]);
    // read again with the next session (here it fails again: still no facts, no error)
    expect((await failing.newSession()).options[0]!.values[1]!.free).toBeUndefined();
  } finally {
    await told.close();
    await failing.close();
  }
});

test("models: a catalogue that failed once is read again with the next session", async () => {
  let calls = 0;
  const agent = await Agent.start(
    {
      ...fake(),
      models: async () => {
        calls++;
        if (calls === 1) throw new Error("service starting");
        return { large: { free: true } };
      },
    },
    { cwd, setup },
  );
  try {
    expect((await agent.newSession()).options[0]!.values[1]!.free).toBeUndefined();
    expect((await agent.newSession()).options[0]!.values[1]!.free).toBe(true);
    await agent.newSession();
    expect(calls).toBe(2); // kept once read
  } finally {
    await agent.close();
  }
});

test("tools: a call's arguments and answer come through, however the agent sends them", async () => {
  const agent = await Agent.start(fake(), { cwd, setup });
  try {
    const events = (await collect((await agent.newSession()).prompt("calls"))).filter(
      (event) => event.type === "tool",
    );
    expect(events).toEqual([
      { type: "tool", id: "c1", title: "digest: thread", status: "pending" },
      { type: "tool", id: "c1", title: "", status: "", input: { ref: "hn/1" } },
      { type: "tool", id: "c1", title: "", status: "completed", output: "the thread" },
      {
        type: "tool",
        id: "x1",
        title: "mcp.digest.sql",
        status: "in_progress",
        input: { query: "SELECT 1" },
      },
      { type: "tool", id: "x1", title: "", status: "completed", output: "1" },
    ]);
  } finally {
    await agent.close();
  }
});

test("web: off unless the setup allows it; then each agent gets its own web tools, and the policy lets them", () => {
  const web: Setup = { ...setup, web: true };
  const claudeOptions = (s: Setup) =>
    (claude({ command: "x" }).prepare(s).sessionMeta as { claudeCode: { options: { tools: string[] } } })
      .claudeCode.options.tools;
  expect(claudeOptions(setup)).toEqual([]);
  expect(claudeOptions(web)).toEqual(["WebSearch", "WebFetch"]);
  const codexSearch = (s: Setup) =>
    JSON.parse(codex({ command: "x" }).prepare(s).env!.CODEX_CONFIG!).web_search;
  expect(codexSearch(setup)).toBe("disabled");
  expect(codexSearch(web)).toBe("live");
  const opencodeConfig = (s: Setup) =>
    JSON.parse(opencode({ command: "x" }).prepare(s).env!.OPENCODE_CONFIG_CONTENT!) as {
      permissions: { action: string; effect: string }[];
      websearch?: unknown;
    };
  expect(opencodeConfig(setup).permissions.some((rule) => rule.action === "websearch")).toBe(false);
  expect(opencodeConfig(web).permissions).toContainEqual({
    action: "webfetch",
    resource: "*",
    effect: "allow",
  });
  expect(opencodeConfig(web).websearch).toEqual({ provider: "tinyfish" });

  expect(toolsOnly(setup)({ title: "WebFetch", kind: "fetch" })).toBe(false);
  expect(toolsOnly(web)({ title: "Fetch https://example.com", kind: "fetch" })).toBe(true);
  expect(toolsOnly(web)({ title: "WebSearch" })).toBe(true);
  expect(toolsOnly(web)({ title: "Bash", kind: "execute" })).toBe(false);
});

test("policy: a permission asked without a name goes by the name its call was announced with", async () => {
  const agent = await Agent.start(fake(), { cwd, setup });
  try {
    const events = await collect((await agent.newSession()).prompt("untitled"));
    expect(events).toContainEqual({ type: "text", text: "untitled=yes" });
  } finally {
    await agent.close();
  }
});
