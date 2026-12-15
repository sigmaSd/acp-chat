// A fake ACP agent for the tests, run as its own process like a real one. What it does depends on the message:
//   "hello"      answers "Hello" in two chunks
//   "tools"      asks permission for digest's thread tool and for Bash, then reports what it was told
//   "untitled"   asks permission for a call announced by name, without naming it (as Codex does)
//   "wait"       answers nothing until cancelled
//   "die"        exits mid-answer
//   "show"       answers with what session/new got, the environment it was started with, and the prompt's
//                blocks (text, images)
//   "settings"   answers with the session's settings (model, effort, mode), as id=value
//   "calls"      reports two tool calls, one as Claude sends them and one as Codex does
//   "session"    answers with the session's id
//   "think"      thinks "Hmm", then answers "Done"
//   "slow"       says nothing for 150 ms, then "slow"
//   "busy"       takes 100 ms, then says how many answers ran at once at most in this process (busy=1)
//   anything else: echoes it
// Sessions offer a model (in groups), an effort and a mode, changed with session/set_config_option.

import { RpcPeer } from "../src/rpc.ts";

let lastSession: unknown = null;
let sessions = 0;
const settings = new Map<string, Record<string, string>>();

function configOptions(sessionId: string) {
  const current = settings.get(sessionId)!;
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: current.model,
      options: [
        { group: "small", name: "Small", options: [{ value: "mini", name: "Mini" }] },
        { group: "big", name: "Big", options: [{ value: "large", name: "Large", description: "slow" }] },
      ],
    },
    {
      id: "effort",
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue: current.effort,
      // like opencode: what efforts there are depends on the model
      options:
        current.model === "large"
          ? [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ]
          : [{ value: "low", name: "Low" }],
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: current.mode,
      options: [
        { value: "agent", name: "Agent" },
        { value: "read-only", name: "Read only" },
      ],
    },
    { id: "fast", name: "Fast", category: "speed", type: "boolean", currentValue: false },
  ];
}
let cancelled: (() => void) | null = null;
let running = 0;
let mostRunning = 0;

const peer: RpcPeer = new RpcPeer(process.stdin, process.stdout, {
  request: async (method, params) => {
    const p = params as Record<string, any>;
    if (method === "initialize")
      return {
        protocolVersion: 1,
        agentInfo: { name: "fake", version: "1.0" },
        agentCapabilities: {
          promptCapabilities: { image: process.env.FAKE_NO_IMAGES !== "1" },
          sessionCapabilities: { close: {} },
        },
      };
    if (method === "session/new") {
      lastSession = params;
      const sessionId = `s${++sessions}`;
      settings.set(sessionId, { model: "mini", effort: "low", mode: "agent" });
      return { sessionId, configOptions: configOptions(sessionId) };
    }
    if (method === "session/resume") {
      // like a real agent after a restart: it has its own copy of the session, unless it lost it
      if (String(p.sessionId).startsWith("gone")) throw new Error(`no session ${p.sessionId}`);
      if (!settings.has(p.sessionId))
        settings.set(p.sessionId, { model: "mini", effort: "low", mode: "agent" });
      return { configOptions: configOptions(p.sessionId) };
    }
    if (method === "session/close") {
      settings.delete(p.sessionId);
      return {};
    }
    if (method === "session/set_config_option") {
      const current = settings.get(p.sessionId)!;
      if (!(p.configId in current)) throw new Error(`no option ${p.configId}`);
      current[p.configId] = p.value;
      return { configOptions: configOptions(p.sessionId) };
    }
    if (method === "session/prompt") {
      running++;
      mostRunning = Math.max(mostRunning, running);
      try {
        return await answer(p);
      } finally {
        running--;
      }
    }
    throw new Error(`fake agent: no ${method}`);
  },
  notification: (method) => {
    if (method === "session/cancel") cancelled?.();
  },
});

async function answer(p: Record<string, any>): Promise<{ stopReason: string }> {
  const text: string = p.prompt[0].text;
  const say = (chunk: string) =>
    peer.notify("session/update", {
      sessionId: p.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } },
    });
  if (text.endsWith("session")) {
    say(p.sessionId);
  } else if (text.endsWith("think")) {
    peer.notify("session/update", {
      sessionId: p.sessionId,
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hmm" } },
    });
    say("Done");
  } else if (text.endsWith("slow")) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    say("slow");
  } else if (text.endsWith("busy")) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    say(`busy=${mostRunning}`);
  } else if (text.endsWith("hello")) {
    say("Hel");
    say("lo");
  } else if (text.endsWith("untitled")) {
    // like Codex: the call announced with its name, permission asked without it
    peer.notify("session/update", {
      sessionId: p.sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "u1",
        title: "mcp.digest.thread",
        status: "pending",
      },
    });
    const answer = await peer.request<{ outcome: { optionId?: string } }>("session/request_permission", {
      sessionId: p.sessionId,
      toolCall: { toolCallId: "u1" },
      options: [
        { optionId: "yes", name: "Allow", kind: "allow_once" },
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    });
    say(`untitled=${answer.outcome.optionId}`);
  } else if (text.endsWith("tools")) {
    const outcomes: string[] = [];
    for (const title of ["mcp__digest__thread", "Bash"]) {
      peer.notify("session/update", {
        sessionId: p.sessionId,
        update: { sessionUpdate: "tool_call", toolCallId: title, title, status: "pending" },
      });
      const answer = await peer.request<{ outcome: { outcome: string; optionId?: string } }>(
        "session/request_permission",
        {
          sessionId: p.sessionId,
          toolCall: { toolCallId: title, title },
          options: [
            { optionId: "yes", name: "Allow", kind: "allow_once" },
            { optionId: "no", name: "Reject", kind: "reject_once" },
          ],
        },
      );
      outcomes.push(`${title}=${answer.outcome.optionId}`);
    }
    say(outcomes.join(" "));
  } else if (text.endsWith("wait")) {
    await new Promise<void>((resolve) => (cancelled = resolve));
    return { stopReason: "cancelled" };
  } else if (text.endsWith("die")) {
    say("partial");
    setTimeout(() => process.exit(3), 20);
    return new Promise(() => {});
  } else if (text.endsWith("calls")) {
    const update = (fields: Record<string, unknown>) =>
      peer.notify("session/update", { sessionId: p.sessionId, update: fields });
    // Claude: arguments in a later update, the answer as ACP contents
    update({
      sessionUpdate: "tool_call",
      toolCallId: "c1",
      title: "digest: thread",
      status: "pending",
      rawInput: {},
    });
    update({ sessionUpdate: "tool_call_update", toolCallId: "c1", rawInput: { ref: "hn/1" } });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "the thread" } }],
    });
    // Codex: arguments wrapped, the answer in rawOutput as a string
    update({
      sessionUpdate: "tool_call",
      toolCallId: "x1",
      title: "mcp.digest.sql",
      status: "in_progress",
      rawInput: { server: "digest", tool: "sql", arguments: { query: "SELECT 1" } },
    });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "x1",
      status: "completed",
      rawOutput: JSON.stringify({ result: { content: [{ type: "text", text: "1" }] }, error: null }),
    });
  } else if (text.endsWith("settings")) {
    say(
      Object.entries(settings.get(p.sessionId)!)
        .map(([id, value]) => `${id}=${value}`)
        .join(" "),
    );
  } else if (text.endsWith("show")) {
    say(
      JSON.stringify({
        session: lastSession,
        env: process.env.FAKE_ENV ?? null,
        prompt: text,
        blocks: p.prompt.map((block: { type: string }) => block.type),
      }),
    );
  } else {
    say(text);
  }
  return { stopReason: "end_turn" };
}
