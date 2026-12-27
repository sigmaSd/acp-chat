// The gateway against the fake agent, over real HTTP on 127.0.0.1: the OpenAI-style answers (streamed and
// not), sessions matched by conversation id or by the messages, replays, instructions and models per session,
// one turn at a time per agent, Stop, keep-alives, the turn limit, idle sessions resumed from the state file,
// and what it refuses.

import { spawnSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import type { AgentSpec, Setup } from "../src/agent.ts";
import { activity, gateway, type Gateway, type GatewayOptions } from "../src/gateway.ts";
import type { TailscaleRunner } from "@sigmasd/tailnet";

const fakeAgent = new URL("./_fake-agent.ts", import.meta.url).pathname;
const cwd = new URL(".", import.meta.url).pathname;
const fake: AgentSpec = {
  id: "fake",
  label: "Fake",
  command: process.execPath,
  args: [fakeAgent],
  prepare: (setup) => ({ sessionMeta: { systemPrompt: setup.instructions }, instructionsInPrompt: false }),
};
const missing: AgentSpec = { ...fake, id: "missing", label: "Missing", command: "not-installed" };

type Message = { role: string; content: unknown; tool_call_id?: string; tool_calls?: unknown[] };

function start(options: Partial<GatewayOptions> = {}): Promise<Gateway> {
  // the agents asked for their models only in the tests about that
  return gateway({ agents: [fake, missing], cwd, port: 0, listModels: false, ...options });
}

function post(
  served: Gateway,
  body: unknown,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(`http://127.0.0.1:${served.port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
  });
}

/** A streamed answer, read: its text, thinking, finish reason, error, and the raw stream. */
async function read(response: Response) {
  const raw = await response.text();
  let content = "";
  let reasoning = "";
  let finish: string | null = null;
  let error: string | null = null;
  let role: string | null = null;
  const calls: { id: string; name: string; arguments: string }[] = [];
  const statuses: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    const data = JSON.parse(line.slice(6));
    if (data.error) error = data.error.message;
    const choice = data.choices?.[0];
    if (!choice) continue;
    role ??= choice.delta.role ?? null;
    content += choice.delta.content ?? "";
    reasoning += choice.delta.reasoning_content ?? "";
    finish = choice.finish_reason ?? finish;
    if (typeof choice.delta.status === "string") statuses.push(choice.delta.status);
    for (const call of choice.delta.tool_calls ?? [])
      calls[call.index] = { id: call.id, name: call.function.name, arguments: call.function.arguments };
  }
  return {
    raw,
    content,
    reasoning,
    finish,
    error,
    role,
    calls,
    statuses,
    done: raw.trimEnd().endsWith("data: [DONE]"),
  };
}

/** Asks and reads the streamed answer's text. */
async function say(
  served: Gateway,
  messages: Message[],
  headers: Record<string, string> = {},
  model = "fake",
): Promise<string> {
  const answer = await read(await post(served, { model, stream: true, messages }, headers));
  if (answer.error) throw new Error(answer.error);
  return answer.content;
}

const user = (content: unknown): Message => ({ role: "user", content });
const assistant = (content: string): Message => ({ role: "assistant", content });

test("gateway: the installed agents are listed, then their models once a session has listed them", async () => {
  const served = await start();
  try {
    const list = async () =>
      (
        (await (await fetch(`http://127.0.0.1:${served.port}/v1/models`)).json()) as {
          data: { id: string; meta: { ready: boolean } }[];
        }
      ).data;
    expect((await list()).map((model) => model.id)).toEqual(["fake"]);
    expect((await list())[0].meta.ready).toBe(true);
    await say(served, [user("hello")]);
    expect((await list()).map((model) => model.id)).toEqual(["fake", "fake/mini", "fake/large"]);
  } finally {
    await served.close();
  }
});

type Listed = {
  id: string;
  meta: { agent: string; efforts?: string[]; title?: string; description?: string; model?: string };
};
async function listed(served: Gateway): Promise<Listed[]> {
  const list = await fetch(`http://127.0.0.1:${served.port}/v1/models`);
  return ((await list.json()) as { data: Listed[] }).data;
}
const levels = (list: Listed[]) => Object.fromEntries(list.map((model) => [model.id, model.meta.efforts]));

test("models: each agent is asked for its models and their efforts at the start, and they're kept", async () => {
  const folder = mkdtempSync(join(tmpdir(), "acp-chat-gateway-"));
  const state = join(folder, "state.json");
  let served = await start({ state, listModels: true });
  try {
    // asked at once: the first list waits for them; efforts least to most, the agent's "default" left out
    const first = await listed(served);
    expect(first.map((model) => model.meta.agent)).toEqual(["fake", "fake", "fake"]);
    // the models as the agent names them; the agent's own entry, the model its sessions open with
    expect(first.map(({ meta: { title, description, model } }) => ({ title, description, model }))).toEqual([
      { title: "Mini", description: undefined, model: "mini" },
      { title: "Mini", description: undefined, model: undefined },
      { title: "Large", description: "slow", model: undefined },
    ]);
    expect(levels(first)).toEqual({
      fake: ["low"],
      "fake/mini": ["low"],
      "fake/large": ["low", "high"],
    });
    // the session it asked in is closed, so the agent stops (nothing left running): a chat starts it again
    expect(await say(served, [user("settings")])).toBe("model=mini effort=low mode=agent");
    await served.close();
    served = await start({ state });
    const again = await listed(served);
    expect(levels(again)["fake/large"]).toEqual(["low", "high"]);
    expect(again.map((model) => model.meta.title)).toEqual(["Mini", "Mini", "Large"]);
  } finally {
    await served.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("models: lists saved before titles are asked again, /v1/models waiting; onModels says they changed", async () => {
  const folder = mkdtempSync(join(tmpdir(), "acp-chat-gateway-"));
  const state = join(folder, "state.json");
  // as a gateway before titles saved them
  writeFileSync(state, JSON.stringify({ models: { fake: ["mini", "large"] }, levels: {} }));
  let told = 0;
  let served = await start({ state, listModels: true, onModels: () => told++ });
  try {
    expect((await listed(served)).map((model) => model.meta.title)).toEqual(["Mini", "Mini", "Large"]);
    expect(told).toBe(1);
    await served.close();
    // up to date: listed at once, not waiting for an agent that's slow to answer
    const slow = {
      ...fake,
      prepare: (setup: Setup) => ({ ...fake.prepare(setup), env: { FAKE_HANG: "session/new" } }),
    };
    served = await start({ state, listModels: true, agents: [slow], openLimitMs: 20_000 });
    const asked = Date.now();
    expect((await listed(served)).map((model) => model.meta.title)).toEqual(["Mini", "Mini", "Large"]);
    expect(Date.now() - asked).toBeLessThan(2000);
  } finally {
    await served.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("models: an agent that can't be asked (no session in time) is listed anyway, without models", async () => {
  const served = await start({
    listModels: true,
    agents: [
      { ...fake, prepare: (setup) => ({ ...fake.prepare(setup), env: { FAKE_HANG: "session/new" } }) },
    ],
    openLimitMs: 200,
  });
  try {
    const asked = Date.now();
    expect(levels(await listed(served))).toEqual({ fake: undefined });
    expect(Date.now() - asked).toBeLessThan(5000);
  } finally {
    await served.close();
  }
});

test("effort: reasoning_effort sets the model's; without it the session's own; one it hasn't is refused", async () => {
  const served = await start({ listModels: true });
  // one conversation, each request the chat so far
  const messages: Message[] = [];
  const effort = async (model: string, reasoning_effort: unknown) => {
    const response = await post(
      served,
      { model, stream: true, reasoning_effort, messages: [...messages, user("settings")] },
      { "x-conversation": "effort" },
    );
    return response;
  };
  const turn = async (model: string, reasoning_effort: unknown) => {
    const answer = await read(await effort(model, reasoning_effort));
    messages.push(user("settings"), assistant(answer.content));
    return answer.content;
  };
  try {
    expect(await turn("fake/large", "high")).toBe("model=large effort=high mode=agent");
    expect(await turn("fake/large", "high")).toBe("model=large effort=high mode=agent");
    // left out: the effort the session opened with
    expect(await turn("fake/large", undefined)).toBe("model=large effort=low mode=agent");
    expect(await turn("fake/large", "high")).toBe("model=large effort=high mode=agent");
    expect(await turn("fake/large", null)).toBe("model=large effort=low mode=agent");

    // known levels: refused before anything starts, with the ones there are
    const refused = await effort("fake/large", "max");
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: { message: string } }).error.message).toBe(
      'no effort "max" for Fake\'s large: low, high',
    );
    const odd = await effort("fake/large", 3);
    expect(odd.status).toBe(400);
  } finally {
    await served.close();
  }
  // levels not known yet: refused once the session says them
  const fresh = await start();
  try {
    const answer = await read(
      await post(fresh, {
        model: "fake",
        stream: true,
        reasoning_effort: "high",
        messages: [user("settings")],
      }),
    );
    expect(answer.error).toBe('no effort "high" for Fake\'s mini: low');
  } finally {
    await fresh.close();
  }
});

test("setAgents: an agent whose adapter comes after the start is listed and asked; one gone isn't", async () => {
  const later: AgentSpec = { ...fake, id: "later", label: "Later" };
  const served = await start({ listModels: true, agents: [fake, { ...later, command: "not-yet" }] });
  try {
    expect((await listed(served)).map((model) => model.id)).toEqual(["fake", "fake/mini", "fake/large"]);
    await served.setAgents([fake, later]);
    expect(levels(await listed(served))).toMatchObject({ later: ["low"], "later/large": ["low", "high"] });
    expect(await say(served, [user("hello")], {}, "later/large")).toBe("Hello");

    await served.setAgents([fake]);
    expect((await listed(served)).map((model) => model.id)).toEqual(["fake", "fake/mini", "fake/large"]);
    const gone = await post(served, { model: "later", messages: [user("hello")] });
    expect(gone.status).toBe(404);
  } finally {
    await served.close();
  }
});

test('gateway: while the agent uses a tool, the stream says which in `status`, then "" once it\'s done', async () => {
  const served = await start();
  try {
    // Claude's call (its arguments in an update without a title), then Codex's
    const used = await read(await post(served, { model: "fake", stream: true, messages: [user("calls")] }));
    expect(used.statuses).toEqual(["digest: thread", "", "digest: sql", ""]);
    const plain = await read(await post(served, { model: "fake", stream: true, messages: [user("hello")] }));
    expect(plain.statuses).toEqual([]);
  } finally {
    await served.close();
  }
});

test("gateway: an answer streams as OpenAI's chunks, thinking as reasoning_content; or comes whole", async () => {
  const served = await start();
  try {
    const hello = await read(await post(served, { model: "fake", stream: true, messages: [user("hello")] }));
    expect(hello).toMatchObject({
      content: "Hello",
      finish: "stop",
      role: "assistant",
      error: null,
      done: true,
    });
    const thought = await read(
      await post(served, {
        model: "fake",
        stream: true,
        // an unknown field (Llama Chat's) is ignored
        chat_template_kwargs: { enable_thinking: true },
        messages: [user("think")],
      }),
    );
    expect([thought.reasoning, thought.content]).toEqual(["Hmm", "Done"]);
    const whole = await post(served, { model: "fake", messages: [user("hello")] });
    expect(whole.headers.get("content-type")).toBe("application/json");
    expect(await whole.json()).toMatchObject({
      object: "chat.completion",
      model: "fake",
      choices: [{ message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }],
    });
  } finally {
    await served.close();
  }
});

test("gateway: a conversation id keeps its session; a changed message starts one with the chat replayed", async () => {
  const served = await start();
  const id = { "x-conversation": "chat-1" };
  try {
    const first = await say(served, [user("session")], id);
    expect(await say(served, [user("session"), assistant(first), user("session")], id)).toBe(first);
    // the answer as the client shows it may differ: the id decides
    expect(
      await say(
        served,
        [user("session"), assistant(first), user("session"), assistant("?"), user("session")],
        id,
      ),
    ).toBe(first);
    // an edited message: a new session, which gets the chat so far, tool results included
    const shown = JSON.parse(
      await say(
        served,
        [
          user("edited"),
          {
            role: "assistant",
            content: "Let me look.",
            tool_calls: [{ id: "t1", function: { name: "find", arguments: "{}" } }],
          } as Message,
          { role: "tool", tool_call_id: "t1", content: "found it" },
          assistant("It's there."),
          user("show"),
        ],
        id,
      ),
    );
    expect(shown.prompt).toContain("User: edited");
    expect(shown.prompt).toContain("[called find({})]");
    expect(shown.prompt).toContain("[result of t1] found it");
    expect(shown.prompt).toContain("You answered: It's there.");
    expect(shown.prompt.endsWith("The user's next message:\n\nshow")).toBe(true);
    // and the conversation goes on in it
    const next = await say(
      served,
      [user("edited"), assistant("…"), user("show"), assistant("x"), user("session")],
      id,
    );
    expect(next).not.toBe(first);
  } finally {
    await served.close();
  }
});

test("gateway: without an id, the messages and the answer pick the session; two chats begun alike stay apart", async () => {
  const served = await start();
  try {
    const a = await say(served, [user("session")]);
    const b = await say(served, [user("session")]);
    expect(a).not.toBe(b);
    expect(await say(served, [user("session"), assistant(a), user("session")])).toBe(a);
    expect(await say(served, [user("session"), assistant(b), user("session")])).toBe(b);
    // a message it didn't see: another session
    const c = await say(served, [user("other"), assistant(a), user("session")]);
    expect([a, b]).not.toContain(c);
  } finally {
    await served.close();
  }
});

test("gateway: the system message is the session's instructions, the model one of the agent's own", async () => {
  const served = await start();
  const prompted = await start({
    agents: [{ ...fake, prepare: () => ({ instructionsInPrompt: true }) }],
  });
  try {
    const shown = JSON.parse(await say(served, [{ role: "system", content: "Be brief." }, user("show")]));
    expect(shown.session._meta).toEqual({ systemPrompt: "Be brief." });
    expect(shown.session.mcpServers).toEqual([]);
    const plain = JSON.parse(await say(served, [user("show")]));
    expect(plain.session._meta.systemPrompt).toMatch(/assistant/);
    // an agent that takes them only in the prompt: before the first message
    const first = JSON.parse(await say(prompted, [{ role: "system", content: "Be brief." }, user("show")]));
    expect(first.prompt).toBe("Be brief.\n\nshow");

    expect(await say(served, [user("settings")], {}, "fake/large")).toBe("model=large effort=low mode=agent");
    const wrong = await read(
      await post(served, { model: "fake/nope", stream: true, messages: [user("hi")] }),
    );
    expect(wrong.error).toBe('Fake has no model "nope"');
  } finally {
    await served.close();
    await prompted.close();
  }
});

test("gateway: Claude waits for the client's tools longer than the gateway holds them", async () => {
  const served = await start({ agents: [fake, { ...fake, id: "claude", label: "Claude" }] });
  try {
    expect(JSON.parse(await say(served, [user("show")])).toolTimeout).toBeNull();
    expect(JSON.parse(await say(served, [user("show")], {}, "claude")).toolTimeout).toBe("360000");
  } finally {
    await served.close();
  }
});

test("gateway: one turn at a time per agent, the second request waiting for the first", async () => {
  const served = await start();
  try {
    const answers = await Promise.all([
      say(served, [user("busy")], { "x-conversation": "a" }),
      say(served, [user("busy")], { "x-conversation": "b" }),
    ]);
    expect(answers).toEqual(["busy=1", "busy=1"]);
  } finally {
    await served.close();
  }
});

test("gateway: Stop cancels the answer, and the conversation goes on in its session", async () => {
  const served = await start();
  const id = { "x-conversation": "stopped" };
  try {
    const before = await say(served, [user("session")], id);
    const stop = new AbortController();
    const response = await post(
      served,
      { model: "fake", stream: true, messages: [user("session"), assistant(before), user("wait")] },
      id,
      stop.signal,
    );
    expect(response.status).toBe(200);
    stop.abort();
    const after = await say(
      served,
      [user("session"), assistant(before), user("wait"), assistant(""), user("session")],
      id,
    );
    expect(after).toBe(before);
  } finally {
    await served.close();
  }
});

test("gateway: after a Stop before any answer, the message sent again with the next isn't sent twice", async () => {
  const served = await start();
  try {
    const ids: Record<string, string>[] = [{ "x-conversation": "empty" }, {}];
    for (const id of ids) {
      const before = await say(served, [user("session")], id);
      const stop = new AbortController();
      await post(
        served,
        { model: "fake", stream: true, messages: [user("session"), assistant(before), user("wait")] },
        id,
        stop.signal,
      );
      stop.abort();
      // Llama Chat leaves the empty answer out
      const shown = await say(served, [user("session"), assistant(before), user("wait"), user("show")], id);
      expect(JSON.parse(shown).prompt).toBe("show");
      expect(
        await say(
          served,
          [user("session"), assistant(before), user("wait"), user("show"), assistant(shown), user("session")],
          id,
        ),
      ).toBe(before);
    }
  } finally {
    await served.close();
  }
});

test("gateway: comments keep a silent answer's connection alive; an answer past the limit is stopped", async () => {
  const served = await start({ keepAliveMs: 30, turnLimitMs: 300 });
  try {
    const slow = await read(await post(served, { model: "fake", stream: true, messages: [user("slow")] }));
    expect(slow.raw).toContain(": keep-alive\n\n");
    expect(slow.content).toBe("slow");
    const long = await read(await post(served, { model: "fake", stream: true, messages: [user("wait")] }));
    expect(long.error).toBe("stopped: the answer took longer than 0.3 s");
    // the agent is free again
    expect(await say(served, [user("hello")])).toBe("Hello");
  } finally {
    await served.close();
  }
});

test("gateway: an idle session is closed, then resumed by its id, also after a restart", async () => {
  const folder = mkdtempSync(join(tmpdir(), "acp-chat-gateway-"));
  const state = join(folder, "state.json");
  const id = { "x-conversation": "kept" };
  let served = await start({ state, idleMs: 100 });
  try {
    const first = await say(served, [user("session")], id);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const resumed = await say(served, [user("session"), assistant(first), user("session")], id);
    expect(resumed).toBe(first);
    await served.close();
    served = await start({ state });
    const again = await say(
      served,
      [user("session"), assistant(first), user("session"), assistant(first), user("session")],
      id,
    );
    expect(again).toBe(first);
    // the models listed before the restart
    const models = (await (await fetch(`http://127.0.0.1:${served.port}/v1/models`)).json()) as {
      data: { id: string }[];
    };
    expect(models.data.map((model) => model.id)).toContain("fake/large");
  } finally {
    await served.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("gateway: images reach the agent as data: URLs only; an agent that dies ends the answer with an error", async () => {
  const served = await start();
  try {
    const image = { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } };
    const shown = JSON.parse(await say(served, [user([{ type: "text", text: "show" }, image])]));
    expect(shown.blocks).toEqual(["text", "image"]);
    const remote = await post(served, {
      model: "fake",
      messages: [user([{ type: "image_url", image_url: { url: "https://example.com/a.png" } }])],
    });
    expect(remote.status).toBe(400);

    const died = await read(await post(served, { model: "fake", stream: true, messages: [user("die")] }));
    expect(died.content).toBe("partial");
    expect(died.error).toMatch(/^Fake: .*(closed|stopped)/);
    expect(await say(served, [user("hello")])).toBe("Hello");
  } finally {
    await served.close();
  }
});

/** A raw request, with headers fetch won't set (Host). */
function raw(
  port: number,
  headers: Record<string, string>,
  body = "",
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method: "POST", path: "/v1/chat/completions", headers },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

test("gateway: another address, a web page, a body that isn't JSON and an unknown model are refused", async () => {
  const served = await start();
  const body = JSON.stringify({ model: "fake", messages: [user("hello")] });
  const json = { "content-type": "application/json" };
  try {
    expect((await raw(served.port, { ...json, host: `evil.example:${served.port}` }, body)).status).toBe(403);
    expect((await raw(served.port, { ...json, host: `localhost:${served.port}` }, body)).status).toBe(200);
    expect((await post(served, JSON.parse(body), { origin: "https://evil.example" })).status).toBe(403);
    expect(
      (await raw(served.port, { "content-type": "text/plain", host: `127.0.0.1:${served.port}` }, body))
        .status,
    ).toBe(415);
    expect((await raw(served.port, { ...json, host: `127.0.0.1:${served.port}` }, "{nope")).status).toBe(400);
    const unknown = await post(served, { model: "missing", messages: [user("hello")] });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: { message: string } }).error.message).toMatch(
      /no model "missing"/,
    );
    expect((await post(served, { model: "fake", messages: [user("hi"), assistant("yes")] })).status).toBe(
      400,
    );
    expect((await fetch(`http://127.0.0.1:${served.port}/v1/embeddings`)).status).toBe(404);
  } finally {
    await served.close();
  }
});

const TOOLS = ["clock", "alarm"].map((name) => ({
  type: "function",
  function: { name, description: `The phone's ${name}`, parameters: { type: "object", properties: {} } },
}));

/** The assistant message a client keeps for an answer that called tools. */
function called(content: string, calls: { id: string; name: string; arguments: string }[]): Message {
  return {
    role: "assistant",
    content,
    tool_calls: calls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.arguments },
    })),
  };
}
const result = (id: string, content: unknown): Message => ({ role: "tool", tool_call_id: id, content });

async function ask(served: Gateway, messages: Message[], headers: Record<string, string> = {}) {
  return read(await post(served, { model: "fake", stream: true, tools: TOOLS, messages }, headers));
}

test("tools: a call ends the answer with tool_calls; its result, by id alone, goes on with the turn", async () => {
  const served = await start();
  const id = { "x-conversation": "tools" };
  try {
    const first = await ask(served, [user("use clock")], id);
    expect(first.content).toBe("Let me check.");
    expect(first.finish).toBe("tool_calls");
    expect(first.calls).toEqual([{ id: expect.stringMatching(/^call_/), name: "clock", arguments: "{}" }]);
    // the client cut older results from its history: the call's id is enough
    const second = await ask(
      served,
      [user("use clock"), called(first.content, first.calls), result(first.calls[0].id, "5 pm")],
      id,
    );
    expect([second.content, second.finish]).toEqual(["clock said: 5 pm", "stop"]);
    // not streamed: the calls in the message
    const whole = await post(served, { model: "fake", tools: TOOLS, messages: [user("use alarm")] });
    const json = (await whole.json()) as {
      choices: { message: { tool_calls: { function: { name: string } }[] }; finish_reason: string }[];
    };
    expect(json.choices[0].finish_reason).toBe("tool_calls");
    expect(json.choices[0].message.tool_calls[0].function.name).toBe("alarm");
  } finally {
    await served.close();
  }
});

test("tools: two calls together go out together; a later one starts the next answer", async () => {
  const served = await start();
  const id = { "x-conversation": "two" };
  try {
    const both = await ask(served, [user("use2 clock alarm")], id);
    expect(both.calls.map((call) => call.name)).toEqual(["clock", "alarm"]);
    const done = await ask(
      served,
      [
        user("use2 clock alarm"),
        called(both.content, both.calls),
        result(both.calls[0].id, "5 pm"),
        result(both.calls[1].id, [
          { type: "text", text: "set" },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
        ]),
      ],
      id,
    );
    expect(done.content).toBe("clock said: 5 pm; alarm said: set\n[image]");

    const id2 = { "x-conversation": "late" };
    const first = await ask(served, [user("use2late clock alarm")], id2);
    expect(first.calls.map((call) => call.name)).toEqual(["clock"]);
    const history = [
      user("use2late clock alarm"),
      called(first.content, first.calls),
      result(first.calls[0].id, "5 pm"),
    ];
    const next = await ask(served, history, id2);
    expect([next.calls.map((call) => call.name), next.finish]).toEqual([["alarm"], "tool_calls"]);
    const last = await ask(
      served,
      [...history, called(next.content, next.calls), result(next.calls[0].id, "set")],
      id2,
    );
    expect(last.content).toBe("clock said: 5 pm; alarm said: set");
  } finally {
    await served.close();
  }
});

test("tools: what the user wrote after a result is told in the same turn, as theirs; nothing is stopped", async () => {
  const log: string[] = [];
  const served = await start({ log: (line) => log.push(line) });
  try {
    // without an id: the turn is found by its answer
    const first = await ask(served, [user("use clock")]);
    const history = [
      user("use clock"),
      called(first.content, first.calls),
      result(first.calls[0].id, "opened"),
    ];
    const done = await ask(served, [
      ...history,
      user([
        { type: "text", text: "The screen now:" },
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      ]),
      user("and hurry"),
    ]);
    expect(done.content).toBe("clock said: opened; user said: The screen now:\n\nand hurry\n[image]");
    expect(log.filter((line) => line.includes("turn over"))).toEqual(["gateway: Fake: turn over (end_turn)"]);
    // the next message goes on in the same session, those two not sent again
    const next = await ask(served, [
      ...history,
      user([
        { type: "text", text: "The screen now:" },
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      ]),
      user("and hurry"),
      assistant(done.content),
      user("echo"),
    ]);
    expect(next.content).toBe("echo");
  } finally {
    await served.close();
  }
});

test("tools: with another call still waiting, what the user wrote is told after its result", async () => {
  const served = await start();
  const id = { "x-conversation": "later" };
  try {
    const first = await ask(served, [user("use2late clock alarm")], id);
    expect(first.calls.map((call) => call.name)).toEqual(["clock"]);
    await new Promise((resolve) => setTimeout(resolve, 400)); // the second call waits by now, not sent yet
    const history = [
      user("use2late clock alarm"),
      called(first.content, first.calls),
      result(first.calls[0].id, "5 pm"),
      user("and hurry"),
    ];
    const next = await ask(served, history, id);
    expect(next.calls.map((call) => call.name)).toEqual(["alarm"]);
    const last = await ask(
      served,
      [...history, called(next.content, next.calls), result(next.calls[0].id, "set")],
      id,
    );
    expect(last.content).toBe("clock said: 5 pm; alarm said: set; user said: and hurry");
  } finally {
    await served.close();
  }
});

test("tools: an agent that takes no message in a running turn is stopped, then sent it", async () => {
  process.env.FAKE_NO_STEER = "1";
  const served = await start();
  const id = { "x-conversation": "no-steer" };
  try {
    const first = await ask(served, [user("use clock")], id);
    const after = await ask(
      served,
      [
        user("use clock"),
        called(first.content, first.calls),
        result(first.calls[0].id, "5 pm"),
        user("hello"),
      ],
      id,
    );
    expect(after.content).toBe("Hello");
  } finally {
    delete process.env.FAKE_NO_STEER;
    await served.close();
  }
});

test("tools: a call past its hold time is answered with an error, and its late result goes as text", async () => {
  const served = await start({ holdMs: { default: 150 } });
  const id = { "x-conversation": "slow-device" };
  try {
    const first = await ask(served, [user("use clock")], id);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const shown = JSON.parse(
      (
        await ask(
          served,
          [
            user("use clock"),
            called(first.content, first.calls),
            result(first.calls[0].id, "5 pm"),
            user("show"),
          ],
          id,
        )
      ).content,
    );
    expect(shown.prompt).toMatch(
      /^\[The user's device answered your earlier call to clock after it had timed out .*: 5 pm\]\n\nshow$/,
    );
  } finally {
    await served.close();
  }
});

test("tools: a message that leaves a call without its result gave it up: the turn ends, the message goes on", async () => {
  const served = await start();
  const id = { "x-conversation": "left" };
  try {
    const before = (await ask(served, [user("session")], id)).content;
    const history = [user("session"), assistant(before), user("use clock")];
    const first = await ask(served, history, id);
    const after = await ask(served, [...history, called(first.content, first.calls), user("session")], id);
    expect(after.content).toBe(before);
  } finally {
    await served.close();
  }
});

test("tools: only the client's own tools are allowed; the tool server wants the session's token", async () => {
  const served = await start();
  try {
    expect((await ask(served, [user("sneak")])).content).toBe("Bash=no");
    // a tool the client didn't give: refused before it's called
    expect((await ask(served, [user("use camera")])).content).toBe("Let me check.\n\ncamera refused");
    const shown = JSON.parse((await ask(served, [user("show")])).content);
    const [server] = shown.session.mcpServers as {
      url: string;
      headers: { name: string; value: string }[];
    }[];
    const headers = Object.fromEntries(server.headers.map((header) => [header.name, header.value]));
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const call = (key: string) =>
      fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: key },
        body: JSON.stringify(list),
      });
    expect((await call("Bearer wrong")).status).toBe(401);
    const tools = (await (await call(headers.authorization)).json()) as {
      result: { tools: { name: string }[] };
    };
    expect(tools.result.tools.map((tool) => tool.name)).toEqual(["clock", "alarm"]);
    // without tools: no tool server
    expect(JSON.parse(await say(served, [user("show")])).session.mcpServers).toEqual([]);
  } finally {
    await served.close();
  }
});

test("tools: a request with other tools tells the agent, which lists them again", async () => {
  const served = await start();
  const id = { "x-conversation": "changing" };
  try {
    const first = await ask(served, [user("hello")], id);
    expect(first.content).toBe("Hello");
    // the same tools again: nothing to tell
    const same = await ask(
      served,
      [user("hello"), { role: "assistant", content: "Hello" }, user("changes")],
      id,
    );
    expect(same.content).toBe("changes=0 tools=clock,alarm");
    const more = [
      ...TOOLS,
      { type: "function", function: { name: "camera", parameters: { type: "object" } } },
    ];
    const changed = await read(
      await post(
        served,
        {
          model: "fake",
          stream: true,
          tools: more,
          messages: [
            user("hello"),
            { role: "assistant", content: "Hello" },
            user("changes"),
            { role: "assistant", content: same.content },
            user("changes"),
          ],
        },
        id,
      ),
    );
    expect(changed.content).toBe("changes=1 tools=clock,alarm,camera");
  } finally {
    await served.close();
  }
});

test("gateway: a one-shot (a chat's title) runs in a session closed after it", async () => {
  const served = await start();
  try {
    // another chat keeps the agent (and its session numbers) going
    await say(served, [user("hello")], { "x-conversation": "keep" });
    const once = await say(served, [user("session")], { "x-one-shot": "1" });
    const next = await say(served, [user("session"), assistant(once), user("session")]);
    expect(next).not.toBe(once);
  } finally {
    await served.close();
  }
});

test("gateway: a session's own instructions as the spec says (Codex: systemPrompt); a replay keeps its images", async () => {
  const codexLike: AgentSpec = {
    ...fake,
    sessionInstructions: (text) => ({ systemPrompt: { mode: "append", content: [{ type: "text", text }] } }),
  };
  const served = await start({ agents: [codexLike] });
  try {
    const shown = JSON.parse(await say(served, [{ role: "system", content: "Be brief." }, user("show")]));
    expect(shown.session.systemPrompt).toEqual({
      mode: "append",
      content: [{ type: "text", text: "Be brief." }],
    });
    expect(shown.session._meta.systemPrompt).toMatch(/assistant/);
    const image = { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } };
    const replayed = JSON.parse(
      await say(served, [user([{ type: "text", text: "look" }, image]), assistant("A cat."), user("show")]),
    );
    expect(replayed.prompt).toContain("User: look [image 1]");
    expect(replayed.blocks).toEqual(["text", "image"]);
  } finally {
    await served.close();
  }
});

/** A fake `tailscale`: this machine at 127.0.0.2 (owned by user 1), and who the peer is. */
function tailscale(peer: { User?: number; Tags?: string[] }): TailscaleRunner {
  return async (args) => {
    if (args[0] === "status")
      return JSON.stringify({
        BackendState: "Running",
        Self: { DNSName: "pc.tail1.ts.net.", TailscaleIPs: ["127.0.0.2"], UserID: 1 },
      });
    if (args[0] === "whois") return JSON.stringify({ Node: peer });
    throw new Error(`no ${args[0]}`);
  };
}

function models(port: number, host: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.2", port, path: "/v1/models", headers: { host } }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("tailnet: the user's own devices are answered; someone else's, a tagged one, another Host refused", async () => {
  const own = await start({ tailnet: tailscale({ User: 1 }) });
  const other = await start({ tailnet: tailscale({ User: 2 }) });
  const tagged = await start({ tailnet: tailscale({ User: 1, Tags: ["tag:server"] }) });
  try {
    expect(own.tailnet()).toEqual({ on: true, addresses: ["pc.tail1.ts.net", "127.0.0.2"] });
    expect((await models(own.port, `pc:${own.port}`)).status).toBe(200);
    expect((await models(own.port, `pc.tail1.ts.net:${own.port}`)).status).toBe(200);
    expect((await models(own.port, `127.0.0.1:${own.port}`)).status).toBe(403);
    expect((await models(other.port, `pc:${other.port}`)).status).toBe(403);
    expect((await models(tagged.port, `pc:${tagged.port}`)).status).toBe(403);
  } finally {
    await Promise.all([own.close(), other.close(), tagged.close()]);
  }
});

test("tailnet: without Tailscale, 127.0.0.1 only", async () => {
  const served = await start({ tailnet: async () => JSON.stringify({ BackendState: "Stopped" }) });
  try {
    expect(served.tailnet()).toMatchObject({ on: true, addresses: [], error: expect.any(String) });
    expect(await say(served, [user("hello")])).toBe("Hello");
  } finally {
    await served.close();
  }
});

test("tools: a turn waiting for the client's tools lets the agent's other chats go first (a sub-chat)", async () => {
  const served = await start();
  const parent = { "x-conversation": "parent" };
  try {
    const first = await ask(served, [user("use clock")], parent);
    expect(first.finish).toBe("tool_calls");
    // the tool runs a chat of its own on the same agent: it isn't stuck behind its parent
    const child = await say(served, [user("hello")], { "x-conversation": "child" });
    expect(child).toBe("Hello");
    const second = await ask(
      served,
      [user("use clock"), called(first.content, first.calls), result(first.calls[0].id, child)],
      parent,
    );
    expect([second.content, second.finish]).toEqual(["clock said: Hello", "stop"]);
  } finally {
    await served.close();
  }
});

test("tools: none sent, or [], means none: the agent is told, and a later call in the turn is refused", async () => {
  const served = await start();
  const id = { "x-conversation": "no-tools" };
  try {
    const before = (await ask(served, [user("changes")], id)).content;
    expect(before).toBe("changes=0 tools=clock,alarm");
    const history = [user("changes"), assistant(before), user("changes")];
    const without = await post(served, { model: "fake", stream: true, messages: history }, id);
    expect((await read(without)).content).toBe("changes=1 tools=");
    // mid-turn: the results come with tools: [] (a client's last round), so the second call is refused
    const late = { "x-conversation": "last-round" };
    const first = await ask(served, [user("use2late clock alarm")], late);
    expect(first.calls.map((call) => call.name)).toEqual(["clock"]);
    const rest = await read(
      await post(
        served,
        {
          model: "fake",
          stream: true,
          tools: [],
          messages: [
            user("use2late clock alarm"),
            called(first.content, first.calls),
            result(first.calls[0].id, "5 pm"),
          ],
        },
        late,
      ),
    );
    expect([rest.content, rest.finish]).toEqual(["clock said: 5 pm; alarm refused", "stop"]);
    // the same with no tools field at all (OpenAI's API refuses an empty list)
    const omitted = { "x-conversation": "last-round-omitted" };
    const again = await ask(served, [user("use2late clock alarm")], omitted);
    const end = await read(
      await post(
        served,
        {
          model: "fake",
          stream: true,
          messages: [
            user("use2late clock alarm"),
            called(again.content, again.calls),
            result(again.calls[0].id, "6 pm"),
          ],
        },
        omitted,
      ),
    );
    expect([end.content, end.finish]).toEqual(["clock said: 6 pm; alarm refused", "stop"]);
  } finally {
    await served.close();
  }
});

function cancel(served: Gateway, id: string): Promise<{ cancelled: boolean }> {
  return fetch(`http://127.0.0.1:${served.port}/v1/conversations/${encodeURIComponent(id)}/cancel`, {
    method: "POST",
  }).then((response) => response.json() as Promise<{ cancelled: boolean }>);
}

test("gateway: cancel stops a conversation's turn waiting for tools at once; the chat goes on in its session", async () => {
  const served = await start();
  const id = { "x-conversation": "cancel/me" };
  try {
    const session = (await ask(served, [user("session")], id)).content;
    const history = [user("session"), assistant(session), user("use clock")];
    const first = await ask(served, history, id);
    expect(first.finish).toBe("tool_calls");
    const began = Date.now();
    expect(await cancel(served, "cancel/me")).toEqual({ cancelled: true });
    expect(Date.now() - began).toBeLessThan(2000);
    expect(await cancel(served, "cancel/me")).toEqual({ cancelled: false });
    expect(await cancel(served, "unknown")).toEqual({ cancelled: false });
    // the client keeps the stopped answer as it showed it, and the chat goes on in the same session
    const next = await ask(served, [...history, assistant(first.content), user("session")], id);
    expect(next.content).toBe(session);
    // or with the calls and what it says came of them
    const again = await ask(
      served,
      [
        ...history,
        called(first.content, first.calls),
        result(first.calls[0].id, "not done"),
        user("session"),
      ],
      id,
    );
    expect(again.finish).toBe("stop");
  } finally {
    await served.close();
  }
});

const lifecycle = new URL("./_lifecycle.ts", import.meta.url).pathname;
/** tests/_lifecycle.ts in a process of its own: it must end by itself, nothing left to keep it alive. */
function alone(mode: string): { status: number | null; output: string } {
  const run = spawnSync(process.execPath, [lifecycle, mode, fakeAgent], {
    encoding: "utf8",
    timeout: 10_000,
  });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

test("lifecycle: started and closed again and again on one port, nothing is left listening or running", () => {
  const run = alone("cycles");
  expect(run.output).toContain("3 rounds, each agent gone after close");
  expect(run.status).toBe(0);
});

test("lifecycle: a port taken fails the start with nothing left listening", () => {
  const run = alone("taken");
  expect(run.output).toContain("EADDRINUSE");
  expect(run.status).toBe(0);
});

test("lifecycle: an agent that doesn't start, or doesn't open a session, in time fails the answer", async () => {
  const hanging = (method: string): AgentSpec => ({
    ...fake,
    prepare: (setup) => ({ ...fake.prepare(setup), env: { FAKE_HANG: method } }),
  });
  const served = await start({ agents: [hanging("initialize")], startLimitMs: 300 });
  try {
    await expect(say(served, [user("hello")])).rejects.toThrow(/didn't start in/);
  } finally {
    await served.close();
  }
  const opening = await start({ agents: [hanging("session/new")], openLimitMs: 300 });
  try {
    await expect(say(opening, [user("hello")])).rejects.toThrow(/didn't open a session in/);
  } finally {
    await opening.close();
  }
});

test("tailnet: off by default, turned on and off while the gateway runs", async () => {
  const served = await start({ tailnet: undefined });
  try {
    expect(served.tailnet()).toEqual({ on: false, addresses: [] });
    expect(await served.setTailnet(tailscale({ User: 1 }))).toEqual({
      on: true,
      addresses: ["pc.tail1.ts.net", "127.0.0.2"],
    });
    expect((await models(served.port, `pc:${served.port}`)).status).toBe(200);
    expect(await served.setTailnet(false)).toEqual({ on: false, addresses: [] });
    await expect(models(served.port, `pc:${served.port}`)).rejects.toThrow(/ECONNREFUSED/);
    // the agents went on meanwhile
    expect(await say(served, [user("hello")])).toBe("Hello");
  } finally {
    await served.close();
  }
});

test("gateway: a tool's status names the client's own tools alone, another server's as server: tool", () => {
  expect(activity("mcp__device__write_page")).toBe("write_page");
  expect(activity("device: write_page")).toBe("write_page");
  expect(activity("mcp.device.write_page")).toBe("write_page");
  expect(activity("device.write_page")).toBe("write_page");
  expect(activity("mcp__digest__thread")).toBe("digest: thread");
  expect(activity("Read src/app.ts")).toBe("Read src/app.ts");
});
