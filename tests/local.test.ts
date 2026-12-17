// The local agent (src/local-agent.ts, run as its own process like the others) against a fake model server
// (_fake-openai.ts) and fake tool servers (_fake-tools.ts over stdio, one over HTTP here): streaming, the tool
// loop, broken calls, the policy, cancel, the context kept in bounds, images; and finding the servers
// (src/local-models.ts).

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vite-plus/test";
import { Agent, type ChatEvent, type Setup, type StartOptions } from "../src/agent.ts";
import { local, type AgentOptions } from "../src/agents.ts";
import { findLocal, findModels, servers, thinking, type LocalServer } from "../src/local-models.ts";
import { chatServer } from "../src/server.ts";
import { fakeOpenAI, type FakeServer, type Reply } from "./_fake-openai.ts";

const cwd = new URL(".", import.meta.url).pathname;
const kit = new URL("./_fake-tools.ts", import.meta.url).pathname;
const setup: Setup = {
  instructions: "Answer briefly.",
  toolServers: [{ name: "kit", command: process.execPath, args: [kit], tools: ["echo", "fail"] }],
};
const home = mkdtempSync(join(tmpdir(), "acp-chat-local-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

/** /v1/models with one model, its context given when `ctx` is. */
const oneModel = (ctx?: number) => ({
  "GET /v1/models": () => ({ data: [{ id: "fake", ...(ctx ? { meta: { n_ctx: ctx, ready: true } } : {}) }] }),
});

async function server(
  reply: (body: Record<string, unknown>, n: number) => Reply,
  routes: Record<string, (body: unknown) => unknown> = oneModel(),
): Promise<FakeServer> {
  return fakeOpenAI({ reply, routes });
}

function start(fake: FakeServer, more: Partial<StartOptions> = {}, options: AgentOptions = {}) {
  return Agent.start(local({ url: fake.url, discover: false, ...options }), { cwd, setup, ...more });
}

async function collect(events: AsyncIterable<ChatEvent>): Promise<ChatEvent[]> {
  const all: ChatEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
}

type Sent = { role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string };
const messages = (body: Record<string, unknown>) => body.messages as Sent[];

test("local: an answer streams, thinking first; the prompt is the app's instructions and its tools, nothing more", async () => {
  const fake = await server(() => ({
    deltas: [
      { reasoning_content: "Let me" },
      { reasoning_content: " think." },
      { content: "Hel" },
      { content: "lo" },
    ],
  }));
  const agent = await start(fake);
  try {
    expect(agent.name).toBe("acp-chat local 1");
    const session = await agent.newSession();
    expect(session.options).toMatchObject([
      {
        id: "model",
        category: "model",
        current: "server/fake",
        values: [{ value: "server/fake", name: "fake" }],
      },
    ]);
    const events = await collect(session.prompt("hi"));
    expect(events.map((event) => ("text" in event ? [event.type, event.text] : [event.type]))).toEqual([
      ["thought", "Let me"],
      ["thought", " think."],
      ["text", "Hel"],
      ["text", "lo"],
      ["end"],
    ]);
    expect(events.at(-1)).toEqual({ type: "end", stopReason: "end_turn" });
    const [body] = fake.requests;
    // no sampling settings: the server's own apply
    expect(Object.keys(body!).sort()).toEqual(["messages", "model", "stream", "stream_options", "tools"]);
    expect(body!.model).toBe("fake");
    expect(messages(body!)).toEqual([
      { role: "system", content: "Answer briefly." },
      { role: "user", content: "hi" },
    ]);
    expect((body!.tools as { function: { name: string } }[]).map((tool) => tool.function.name)).toEqual([
      "kit_echo",
      "kit_fail",
    ]);
    // one request for one answer: nothing asked to name the chat
    expect(fake.requests).toHaveLength(1);
    // another chat starts with the same tokens: the server reuses what it read
    await collect((await agent.newSession()).prompt("again"));
    expect(messages(fake.requests[1]!)[0]).toEqual(messages(body!)[0]);
    expect(fake.requests[1]!.tools).toEqual(body!.tools);
  } finally {
    await agent.close();
    await fake.close();
  }
});

/** A tool server over MCP's streamable HTTP: `whoami` answers with the chat's header, as an event stream. */
async function httpTools(): Promise<{ url: string; sessions: string[]; close: () => void }> {
  const sessions: string[] = [];
  const http = createServer((request, response) => {
    void (async () => {
      let text = "";
      for await (const chunk of request) text += String(chunk);
      const message = JSON.parse(text) as { id?: number; method: string };
      sessions.push(String(request.headers["mcp-session-id"] ?? ""));
      if (message.id === undefined) return response.writeHead(202).end();
      const answer = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") {
        response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s-1" });
        return response.end(JSON.stringify(answer({ protocolVersion: "2025-06-18", capabilities: {} })));
      }
      if (message.method === "tools/list") {
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(
          JSON.stringify(answer({ tools: [{ name: "whoami", inputSchema: { type: "object" } }] })),
        );
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n`);
      const chat = String(request.headers["x-acp-chat"]);
      response.end(
        `event: message\ndata: ${JSON.stringify(answer({ content: [{ type: "text", text: chat }] }))}\n\n`,
      );
    })();
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    sessions,
    close: () => {
      http.closeAllConnections();
      http.close();
    },
  };
}

test("local: tools: calls run (stdio and HTTP, the chat's header passed on) and their answers go back", async () => {
  const fake = await server((_, n) =>
    n === 1
      ? {
          deltas: [
            { tool_calls: [{ index: 0, id: "c1", function: { name: "kit_echo", arguments: '{"te' } }] },
            { tool_calls: [{ index: 0, function: { arguments: 'xt":"hi"}' } }] },
            { tool_calls: [{ index: 1, id: "c2", function: { name: "web_whoami", arguments: "{}" } }] },
          ],
          finish: "tool_calls",
        }
      : { deltas: [{ content: "done" }] },
  );
  const tools = await httpTools();
  const agent = await start(fake, {
    setup: {
      ...setup,
      toolServers: [...setup.toolServers, { name: "web", url: tools.url, tools: ["whoami"] }],
    },
  });
  try {
    const session = await agent.newSession({ headers: { "x-acp-chat": "chat-7" } });
    const events = await collect(session.prompt("go"));
    const calls = events.filter((event) => event.type === "tool");
    expect(calls[0]).toEqual({
      type: "tool",
      id: "c1",
      title: "kit_echo",
      status: "pending",
      input: { text: "hi" },
    });
    expect(calls).toContainEqual({ type: "tool", id: "c1", title: "", status: "completed", output: "hi" });
    expect(calls).toContainEqual({
      type: "tool",
      id: "c2",
      title: "",
      status: "completed",
      output: "chat-7",
    });
    expect(events.at(-2)).toMatchObject({ type: "text", text: "done" });
    expect(events.at(-1)).toEqual({ type: "end", stopReason: "end_turn" });
    const sent = messages(fake.requests[1]!);
    expect(sent[2]).toMatchObject({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1" }, { id: "c2" }],
    });
    expect(sent.slice(3)).toEqual([
      { role: "tool", tool_call_id: "c1", content: "hi" },
      { role: "tool", tool_call_id: "c2", content: "chat-7" },
    ]);
    // the HTTP server's session id, kept after initialize
    expect(tools.sessions.slice(1).every((id) => id === "s-1")).toBe(true);
  } finally {
    await agent.close();
    tools.close();
    await fake.close();
  }
});

test("local: a broken call (not JSON, no such tool, a tool that fails) gets its error back, and the answer goes on", async () => {
  const fake = await server((_, n) =>
    n === 1
      ? {
          deltas: [
            {
              tool_calls: [
                { index: 0, id: "b1", function: { name: "kit_echo", arguments: "{not json" } },
                { index: 1, id: "b2", function: { name: "kit_nope", arguments: "{}" } },
                { index: 2, id: "b3", function: { name: "kit_fail", arguments: "{}" } },
              ],
            },
          ],
          finish: "tool_calls",
        }
      : { deltas: [{ content: "sorry" }] },
  );
  const agent = await start(fake);
  try {
    const events = await collect((await agent.newSession()).prompt("go"));
    expect(events.filter((event) => event.type === "tool" && event.status === "failed")).toHaveLength(3);
    expect(events.at(-1)).toEqual({ type: "end", stopReason: "end_turn" });
    const results = messages(fake.requests[1]!).filter((message) => message.role === "tool");
    expect(results.map((result) => result.tool_call_id)).toEqual(["b1", "b2", "b3"]);
    expect(results[0]!.content).toMatch(/arguments aren't valid JSON/);
    expect(results[1]!.content).toMatch(/no tool named "kit_nope"; the tools are: kit_echo, kit_fail/);
    expect(results[2]!.content).toMatch(/it broke/);
  } finally {
    await agent.close();
    await fake.close();
  }
});

test("local: a call the app's policy refuses isn't run, and the model is told", async () => {
  const fake = await server((_, n) =>
    n === 1
      ? {
          deltas: [
            {
              tool_calls: [{ index: 0, id: "p1", function: { name: "kit_echo", arguments: '{"text":"x"}' } }],
            },
          ],
          finish: "tool_calls",
        }
      : { deltas: [{ content: "ok" }] },
  );
  const agent = await start(fake, { policy: () => false });
  try {
    const events = await collect((await agent.newSession()).prompt("go"));
    expect(events).toContainEqual({ type: "refused", title: "kit_echo" });
    expect(messages(fake.requests[1]!).at(-1)).toEqual({
      role: "tool",
      tool_call_id: "p1",
      content: "Error: the app didn't allow this call.",
    });
  } finally {
    await agent.close();
    await fake.close();
  }
});

test("local: Stop ends the answer as cancelled; what was said stays in the chat", async () => {
  const fake = await server((_, n) =>
    n === 1 ? { deltas: [{ content: "Part" }], hold: true } : { deltas: [{ content: "more" }] },
  );
  const agent = await start(fake);
  try {
    const session = await agent.newSession();
    const events: ChatEvent[] = [];
    for await (const event of session.prompt("wait")) {
      events.push(event);
      if (event.type === "text") session.cancel();
    }
    expect(events.at(-1)).toEqual({ type: "end", stopReason: "cancelled" });
    await collect(session.prompt("again"));
    expect(messages(fake.requests[1]!).slice(1)).toEqual([
      { role: "user", content: "wait" },
      { role: "assistant", content: "Part" },
      { role: "user", content: "again" },
    ]);
  } finally {
    await agent.close();
    await fake.close();
  }
});

test('local: an answer cut off midway says so, and keeps what was said: "Continue" goes on from it', async () => {
  const fake = await server((_, n) =>
    n === 1 ? { deltas: [{ content: "Part" }], drop: true } : { deltas: [{ content: "more" }] },
  );
  const agent = await start(fake);
  try {
    const session = await agent.newSession();
    await expect(collect(session.prompt("tell me"))).rejects.toThrow(/stopped answering midway.*Continue/);
    await collect(session.prompt("Continue"));
    expect(messages(fake.requests[1]!).slice(1)).toEqual([
      { role: "user", content: "tell me" },
      { role: "assistant", content: "Part" },
      { role: "user", content: "Continue" },
    ]);
  } finally {
    await agent.close();
    await fake.close();
  }
});

test("local: the oldest turns are left out before the context is full, the instructions never", async () => {
  // a 4000-token run; the fake counts a token for each 4 characters it's sent
  const fake = await server(() => ({ deltas: [{ content: "ok" }] }), oneModel(4000));
  const agent = await start(fake);
  try {
    const session = await agent.newSession();
    for (let n = 1; n <= 10; n++) await collect(session.prompt(`q${n} ${"x".repeat(2000)}`));
    const firsts = fake.requests.map((body) => String(messages(body)[1]!.content).split(" ")[0]);
    for (const body of fake.requests) {
      expect(messages(body)[0]).toEqual({ role: "system", content: "Answer briefly." });
      expect(JSON.stringify(body).length / 4).toBeLessThan(4000);
    }
    expect(firsts[0]).toBe("q1");
    expect(firsts.at(-1)).not.toBe("q1");
    // trimmed well below the limit: the next question keeps the same start
    const trimmed = firsts.findIndex((first) => first !== "q1");
    expect(firsts[trimmed + 1]).toBe(firsts[trimmed]);
  } finally {
    await agent.close();
    await fake.close();
  }
});

test("local: a server that says the prompt is too big names its context; trimmed for it and asked again", async () => {
  const fake = await server((_, n) =>
    n === 3
      ? {
          status: 400,
          error: {
            type: "exceed_context_size_error",
            message: "too big",
            n_ctx: 1200,
            n_prompt_tokens: 1500,
          },
        }
      : { deltas: [{ content: "ok" }] },
  );
  const agent = await start(fake);
  try {
    const session = await agent.newSession();
    await collect(session.prompt(`q1 ${"x".repeat(1500)}`));
    await collect(session.prompt(`q2 ${"x".repeat(1500)}`));
    const events = await collect(session.prompt(`q3 ${"x".repeat(1500)}`));
    expect(events.at(-1)).toEqual({ type: "end", stopReason: "end_turn" });
    expect(fake.requests).toHaveLength(4);
    expect(String(messages(fake.requests[3]!)[1]!.content)).not.toMatch(/^q1/);
  } finally {
    await agent.close();
    await fake.close();
  }
});

test("local: images go to a model that reads them; another is told there was one", async () => {
  const png = { mimeType: "image/png", data: "iVBORw0KGgo=" };
  for (const vision of [true, false]) {
    const fake = await server(() => ({ deltas: [{ content: "ok" }] }), {
      ...oneModel(),
      "GET /props": () => ({ default_generation_settings: { n_ctx: 8192 }, modalities: { vision } }),
    });
    const agent = await start(fake);
    try {
      expect(agent.readsImages).toBe(true);
      await collect((await agent.newSession()).prompt("what's this?", [png]));
      const question = messages(fake.requests[0]!)[1]!;
      expect(question.content).toEqual(
        vision
          ? [
              { type: "text", text: "what's this?" },
              { type: "image_url", image_url: { url: `data:image/png;base64,${png.data}` } },
            ]
          : "what's this?\n\n[1 image attached, which this model can't see]",
      );
    } finally {
      await agent.close();
      await fake.close();
    }
  }
});

/** The lines of Qwen4's chat template that say how its thinking is set. */
const QWEN4_TEMPLATE = `{%- set enable_thinking = enable_thinking | default(none) -%}
{%- if reasoning_effort is not none and reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}`;

test("local: thinking: an effort setting where the template has one, sent as the template reads it", async () => {
  const fake = await server(() => ({ deltas: [{ content: "ok" }] }), {
    ...oneModel(),
    "GET /props": () => ({
      chat_template: QWEN4_TEMPLATE,
      chat_template_caps: { reasoning_effort_levels: ["low", "high", "xhigh"] },
    }),
  });
  const agent = await start(fake);
  try {
    const session = await agent.newSession();
    const effort = session.options.find((option) => option.category === "thought_level");
    expect(effort).toMatchObject({ id: "effort", current: "default" });
    expect(effort!.values.map((value) => [value.value, value.name])).toEqual([
      ["default", "Default"],
      ["off", "Off"],
      ["low", "Low"],
      ["high", "High"],
      ["xhigh", "Extra high"],
    ]);
    const sent = async (value: string) => {
      await session.setOption("effort", value);
      await collect(session.prompt("hi"));
      return fake.requests.at(-1)!.chat_template_kwargs;
    };
    // the model's own: nothing sent
    expect(await sent("default")).toBeUndefined();
    expect(await sent("off")).toEqual({ enable_thinking: false, reasoning_effort: "off" });
    expect(await sent("xhigh")).toEqual({ reasoning_effort: "xhigh" });
    await expect(session.setOption("effort", "max")).rejects.toThrow();
  } finally {
    await agent.close();
    await fake.close();
  }
});

test("local: thinking: acp-gateway's efforts offered as it lists them, sent as the request's reasoning_effort", async () => {
  const fake = await server(() => ({ deltas: [{ content: "ok" }] }), {
    "GET /v1/models": () => ({
      data: [
        {
          id: "claude/opus",
          owned_by: "acp-gateway",
          meta: { kind: "chat", ready: true, agent: "claude", efforts: ["low", "high", "max"] },
        },
      ],
    }),
  });
  const agent = await start(fake);
  try {
    const session = await agent.newSession();
    const effort = session.options.find((option) => option.category === "thought_level");
    expect(effort).toMatchObject({ id: "effort", current: "default" });
    // no Off: the gateway refuses a level it doesn't list
    expect(effort!.values.map((value) => [value.value, value.name])).toEqual([
      ["default", "Default"],
      ["low", "Low"],
      ["high", "High"],
      ["max", "Max"],
    ]);
    await expect(session.setOption("effort", "off")).rejects.toThrow();
    const sent = async (value: string) => {
      await session.setOption("effort", value);
      await collect(session.prompt("hi"));
      const body = fake.requests.at(-1)!;
      return [body.reasoning_effort, body.chat_template_kwargs];
    };
    // the agent's own: nothing sent
    expect(await sent("default")).toEqual([undefined, undefined]);
    expect(await sent("max")).toEqual(["max", undefined]);
  } finally {
    await agent.close();
    await fake.close();
  }
});

test("thinking: read from the chat template, as each family spells it", () => {
  // from the least to the most, whichever way the template lists them
  expect(thinking({ chat_template: QWEN4_TEMPLATE })).toEqual({
    levels: ["low", "high", "xhigh"],
    off: "off",
  });
  // Qwen3: on or off only
  expect(
    thinking({ chat_template: "{%- if enable_thinking is defined and enable_thinking is false %}" }),
  ).toEqual({ levels: [], off: "off" });
  // Inkling 2: thinks unless told "none"
  expect(thinking({ chat_template: "{%- if reasoning_effort == 'none' %}" })).toEqual({
    levels: [],
    off: "none",
  });
  expect(thinking({ chat_template: "{{ messages }}" })).toBeNull();
});

test("local: no server running: no model offered, and asking says so", async () => {
  const fake = await server(() => ({}), {});
  const agent = await start(fake);
  try {
    const session = await agent.newSession();
    expect(session.options).toEqual([]);
    await expect(collect(session.prompt("hi"))).rejects.toThrow(/No model server is running/);
  } finally {
    await agent.close();
    await fake.close();
  }
});

test("discovery: llamatop's runs, Ollama's and LM Studio's models, with their context and whether they read images", async () => {
  const llamatop = await fakeOpenAI({
    routes: {
      "GET /v1/models": () => ({
        data: [
          { id: "A", meta: { n_ctx: 32768, ready: true } },
          { id: "B", meta: { n_ctx: 8000, ready: false } },
        ],
      }),
      "GET /props": () => ({ default_generation_settings: { n_ctx: 32768 }, modalities: { vision: true } }),
    },
  });
  const ollama = await fakeOpenAI({
    routes: {
      "GET /v1/models": () => ({ data: [{ id: "llava:7b" }, { id: "nomic-embed" }] }),
      "POST /api/show": (body) => ({
        capabilities:
          (body as { model: string }).model === "llava:7b" ? ["completion", "vision"] : ["embedding"],
      }),
      "GET /api/ps": () => ({ models: [{ name: "llava:7b", context_length: 4096 }] }),
    },
  });
  const lmstudio = await fakeOpenAI({
    routes: {
      "GET /v1/models": () => ({ data: [{ id: "qwen-vl" }, { id: "emb" }] }),
      "GET /api/v0/models": () => ({
        data: [
          { id: "qwen-vl", type: "vlm", state: "loaded", loaded_context_length: 16000 },
          { id: "emb", type: "embeddings" },
        ],
      }),
    },
  });
  const at = (fake: FakeServer, name: string, kind: LocalServer["kind"]): LocalServer => ({
    name,
    label: name,
    url: `${fake.url}/v1`,
    kind,
  });
  try {
    const found = await findModels({}, [
      at(llamatop, "llamatop", "openai"),
      at(ollama, "ollama", "ollama"),
      at(lmstudio, "lmstudio", "lmstudio"),
      { name: "gone", label: "gone", url: "http://127.0.0.1:1/v1", kind: "openai" },
    ]);
    expect(found.map(({ value, ctx, images, ready }) => ({ value, ctx, images, ready }))).toEqual([
      { value: "llamatop/A", ctx: 32768, images: true, ready: true },
      { value: "llamatop/B", ctx: 8000, images: undefined, ready: false },
      { value: "ollama/llava:7b", ctx: 4096, images: true, ready: true },
      { value: "lmstudio/qwen-vl", ctx: 16000, images: true, ready: true },
    ]);
    // a run that isn't loaded isn't asked about: that would start it
    expect(llamatop.paths).toContain("GET /props?model=A");
    expect(llamatop.paths).not.toContain("GET /props?model=B");
  } finally {
    await Promise.all([llamatop.close(), ollama.close(), lmstudio.close()]);
  }
});

test("discovery: llamatop's port and key from its settings; the app's own server first; that one only when asked", async () => {
  const saved = process.env.LLAMATOP_USERDATA;
  process.env.LLAMATOP_USERDATA = join(home, "llamatop");
  mkdirSync(join(home, "llamatop", "state"), { recursive: true });
  writeFileSync(
    join(home, "llamatop", "state", "settings.json"),
    JSON.stringify({ gatewayPort: 4321, gatewayKey: "secret" }),
  );
  try {
    const list = await servers({ url: "http://127.0.0.1:8081/v1/" });
    expect(list.map((server) => [server.name, server.url, server.key])).toEqual([
      ["server", "http://127.0.0.1:8081/v1", undefined],
      ["llamatop", "http://127.0.0.1:4321/v1", "secret"],
      ["ollama", "http://127.0.0.1:11434/v1", undefined],
      ["lmstudio", "http://127.0.0.1:1234/v1", undefined],
      ["llama-server", "http://127.0.0.1:8080/v1", undefined],
    ]);
    expect(await servers({ url: "http://127.0.0.1:8081", discover: false })).toHaveLength(1);
  } finally {
    if (saved === undefined) delete process.env.LLAMATOP_USERDATA;
    else process.env.LLAMATOP_USERDATA = saved;
  }
});

test("the spec: run on Node, nothing to install; offered while a server runs, its models' facts for the panel", async () => {
  const fake = await server(() => ({}), {
    ...oneModel(),
    "GET /props": () => ({ modalities: { vision: false } }),
  });
  try {
    const spec = local({ url: fake.url, discover: false, model: "fake" });
    expect(spec.command).toBe(process.execPath);
    expect(spec.args![0]).toMatch(/local-agent\.(ts|mjs)$/);
    expect(spec.prepare(setup)).toMatchObject({
      env: { ACP_CHAT_LOCAL_URL: fake.url, ACP_CHAT_LOCAL_MODEL: "fake", ACP_CHAT_LOCAL_DISCOVER: "0" },
      sessionMeta: { acpChat: { systemPrompt: "Answer briefly." } },
      instructionsInPrompt: false,
    });
    expect(await spec.ready!()).toBe(true);
    expect(await spec.models!()).toEqual({ "server/fake": { images: false } });

    const chat = chatServer({
      agents: [
        local({ url: fake.url, discover: false }),
        local({ url: "http://127.0.0.1:1", discover: false }),
      ],
      cwd,
      setup,
    });
    const response = await chat.handle(new Request("http://127.0.0.1/chat/agents"));
    const { agents } = (await response!.json()) as { agents: unknown[] };
    expect(agents).toMatchObject([
      { id: "local", available: true },
      { id: "local", available: false, notRunning: true },
    ]);
    chat.close();
  } finally {
    await fake.close();
  }
});

// ---- the user's other computers, over Tailscale: a fake `tailscale` and fake gateways on 127.0.0.1 ----

const ME = 7953;
/** `tailscale status --json` with these peers (name → online, user, OS), all at 127.0.0.1. */
function tailnetStatus(peers: Record<string, { online: boolean; user?: number; os?: string }>): string {
  return JSON.stringify({
    BackendState: "Running",
    Self: { DNSName: "laptop.tail1.ts.net.", TailscaleIPs: ["100.64.0.1"], UserID: ME },
    Peer: Object.fromEntries(
      Object.entries(peers).map(([name, peer]) => [
        name,
        {
          DNSName: `${name}.tail1.ts.net.`,
          TailscaleIPs: ["127.0.0.1"],
          UserID: peer.user ?? ME,
          OS: peer.os ?? "linux",
          Online: peer.online,
        },
      ]),
    ),
  });
}

/** A llamatop gateway on another computer: its runs and speech model, or 401 when it wants the key. */
async function gatewayOn(answer: 200 | 401 = 200) {
  const keys: (string | undefined)[] = [];
  const srv = createServer((req, res) => {
    keys.push(req.headers.authorization);
    if (answer === 401) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end('{"error":{"message":"wrong or missing API key"}}');
    }
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          data: [
            { id: "Qwen4-35B-A3B", meta: { kind: "chat", ready: false, n_ctx: 32768 } },
            { id: "cohere-transcribe", meta: { kind: "transcribe", ready: true } },
          ],
        }),
      );
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((done) => srv.listen(0, "127.0.0.1", () => done()));
  return {
    port: (srv.address() as AddressInfo).port,
    keys,
    close: () => new Promise<void>((done) => srv.close(() => done())),
  };
}

test("devices: llamatop on your other computers, no key sent, its speech model left out; off ones said when seen before", async () => {
  const pc = await gatewayOn();
  const office = await gatewayOn(401);
  const seen = join(home, "devices-1", "seen.json");
  mkdirSync(join(home, "devices-1"));
  writeFileSync(seen, JSON.stringify(["old-pc"]));
  // every peer at 127.0.0.1: the port tells pc's gateway from the office's
  let port = pc.port;
  const asked: string[][] = [];
  const tailscale = (args: string[]) => {
    asked.push(args);
    return Promise.resolve(
      tailnetStatus({
        pc: { online: true },
        "old-pc": { online: false },
        "never-ran-it": { online: false },
        "redmi-14c": { online: true, os: "android" },
        "friends-pc": { online: true, user: 42 },
      }),
    );
  };
  try {
    const found = await findLocal({ discover: false, devices: true, seen, devicePort: port, tailscale });
    expect(
      found.models.map((model) => [model.value, model.server.device, model.ctx, model.server.key]),
    ).toEqual([["pc/Qwen4-35B-A3B", "pc", 32768, undefined]]);
    expect(found.notes).toEqual(["old-pc is off"]);
    expect(pc.keys).toEqual([undefined]); // asked once (/v1/models; the run isn't loaded: no /props), no key
    expect(JSON.parse(readFileSync(seen, "utf8"))).toEqual(["old-pc", "pc"]);

    // a gateway that wants the key says which setting to turn on
    port = office.port;
    const keyed = await findLocal({ discover: false, devices: true, seen, devicePort: port, tailscale });
    expect(keyed.notes).toEqual([
      "old-pc is off",
      "Turn on \"Your own devices don't need the key\" in pc's llamatop",
    ]);

    // off by default: Tailscale isn't even asked
    asked.length = 0;
    expect(await findLocal({ discover: false, devicePort: port, tailscale })).toEqual({
      models: [],
      notes: [],
    });
    expect(asked).toEqual([]);
    // no Tailscale: as before
    const none = await findLocal({
      discover: false,
      devices: true,
      seen,
      tailscale: () => Promise.reject(new Error("tailscale: not found")),
    });
    expect(none).toEqual({ models: [], notes: [] });
  } finally {
    await Promise.all([pc.close(), office.close()]);
  }
});

test("discovery: a server's speech model isn't offered as a chat model", async () => {
  const fake = await fakeOpenAI({
    routes: {
      "GET /v1/models": () => ({
        data: [
          { id: "A", meta: { ready: false } },
          { id: "whisper", meta: { kind: "transcribe", ready: true } },
        ],
      }),
    },
  });
  try {
    const found = await findModels({}, [
      { name: "llamatop", label: "llamatop", url: `${fake.url}/v1`, kind: "openai" },
    ]);
    expect(found.map((model) => model.value)).toEqual(["llamatop/A"]);
  } finally {
    await fake.close();
  }
});

test.skipIf(process.platform === "win32")(
  "local: with devices, a new chat starts on this computer's model; the PC's is named with where it runs, and its going away is said",
  async () => {
    const here = await server(() => ({ deltas: [{ content: "here" }] }));
    const pc = await fakeOpenAI({
      reply: () => ({ deltas: [{ content: "from the pc" }] }),
      routes: { "GET /v1/models": () => ({ data: [{ id: "Big", meta: { ready: true, n_ctx: 32768 } }] }) },
    });
    // a fake `tailscale` command on the PATH, as the agent's own process finds it
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    const status = join(home, "status.json");
    writeFileSync(status, tailnetStatus({ pc: { online: true }, laptop2: { online: false } }));
    writeFileSync(join(bin, "tailscale"), `#!/bin/sh\ncat "${status}"\n`, { mode: 0o755 });
    const saved = { path: process.env.PATH, port: process.env.ACP_CHAT_LOCAL_DEVICE_PORT };
    process.env.PATH = `${bin}:${process.env.PATH}`;
    process.env.ACP_CHAT_LOCAL_DEVICE_PORT = new URL(pc.url).port;
    const seen = join(home, "devices-2.json");
    writeFileSync(seen, JSON.stringify(["laptop2"]));
    const agent = await start(here, {}, { devices: true, seen });
    try {
      const session = await agent.newSession();
      expect(session.options[0]).toMatchObject({
        current: "server/fake",
        values: [
          { value: "server/fake", name: "fake" },
          { value: "pc/Big", name: "Big", group: "pc", label: "Big · pc" },
        ],
        note: "laptop2 is off",
      });
      await session.setOption("model", "pc/Big");
      const events = await collect(session.prompt("hi"));
      expect(events.filter((event) => event.type === "text").map((event) => event.text)).toEqual([
        "from the pc",
      ]);
      expect(pc.requests).toHaveLength(1);

      // the PC goes away mid-chat: said, and the chat goes on with this computer's model
      await pc.close();
      await expect(collect(session.prompt("again"))).rejects.toThrow(/pc isn't answering \(is it off\?\)/);
      expect(session.options[0]).toMatchObject({ current: "server/fake" });
      expect(session.options[0]!.values.map((value) => value.value)).toEqual(["server/fake"]);
    } finally {
      process.env.PATH = saved.path;
      if (saved.port === undefined) delete process.env.ACP_CHAT_LOCAL_DEVICE_PORT;
      else process.env.ACP_CHAT_LOCAL_DEVICE_PORT = saved.port;
      await agent.close();
      await here.close();
    }
  },
);
