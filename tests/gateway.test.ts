// The gateway against the fake agent, over real HTTP on 127.0.0.1: the OpenAI-style answers (streamed and
// not), sessions matched by conversation id or by the messages, replays, instructions and models per session,
// one turn at a time per agent, Stop, keep-alives, the turn limit, idle sessions resumed from the state file,
// and what it refuses.

import { request as httpRequest } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import type { AgentSpec } from "../src/agent.ts";
import { gateway, type Gateway, type GatewayOptions } from "../src/gateway.ts";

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

type Message = { role: string; content: unknown; tool_call_id?: string };

function start(options: Partial<GatewayOptions> = {}): Promise<Gateway> {
  return gateway({ agents: [fake, missing], cwd, port: 0, ...options });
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
  }
  return { raw, content, reasoning, finish, error, role, done: raw.trimEnd().endsWith("data: [DONE]") };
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
