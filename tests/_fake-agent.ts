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
//   "pid"        answers with its process id
//   "think"      thinks "Hmm", then answers "Done"
//   "slow"       says nothing for 150 ms, then "slow"
//   "busy"       takes 100 ms, then says how many answers ran at once at most in this process (busy=1)
//   "use <tool> [<json>]"  says "Let me check.", asks permission for mcp__device__<tool>, calls it on the
//                session's HTTP tool server and says what it answered (or that it was refused)
//                A message steered in once it has the answers is said too: "; user said: …"
//   "use2 <a> <b>"         calls two tools at once, then says both answers ("use2late": the second 300 ms later)
//   "sneak"      asks permission for Bash, and says whether it got it
//   "changes"    says how many tools/list_changed notices its tool server sent (on the GET stream every session
//                opens to it, like Claude) and the tools it lists now: changes=1 tools=a,b
//   anything else: echoes it
// Sessions offer a model (in groups), an effort and a mode, changed with session/set_config_option.
// FAKE_NO_STEER=1: it takes no message in a running turn.
// FAKE_HANG=<method> (initialize, session/new): that request is never answered.

import { connect, type McpServer } from "../src/local-mcp.ts";
import { RpcPeer } from "../src/rpc.ts";

let lastSession: unknown = null;
/** Each session's tool servers, as session/new or session/resume gave them. */
const servers = new Map<string, McpServer[]>();
/** Each session's tools/list_changed notices, from its first HTTP tool server's GET stream. */
const changes = new Map<string, number>();

/** Opens the server's GET stream and counts the notices on it. */
function listen(sessionId: string, server: Extract<McpServer, { url: string }>): void {
  changes.set(sessionId, 0);
  const headers: Record<string, string> = { accept: "text/event-stream" };
  for (const header of server.headers ?? []) headers[header.name] = header.value;
  void fetch(server.url, { headers })
    .then(async (response) => {
      if (!response.ok || !response.body) return;
      const decoder = new TextDecoder();
      for await (const chunk of response.body) {
        const seen =
          decoder.decode(chunk, { stream: true }).split("notifications/tools/list_changed").length - 1;
        changes.set(sessionId, (changes.get(sessionId) ?? 0) + seen);
      }
    })
    .catch(() => {});
}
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
      // like opencode: what efforts there are depends on the model, in no order, with a "default"
      options:
        current.model === "large"
          ? [
              { value: "high", name: "High" },
              { value: "low", name: "Low" },
              { value: "default", name: "Default" },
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
/** The turns using tools: what was steered into each, and whether a call still waits. */
const steered = new Map<string, { said: string[]; waiting: boolean }>();
let cancelled: (() => void) | null = null;
let running = 0;
let mostRunning = 0;

const peer: RpcPeer = new RpcPeer(process.stdin, process.stdout, {
  request: async (method, params) => {
    const p = params as Record<string, any>;
    if (process.env.FAKE_HANG === method) return new Promise(() => {});
    if (method === "initialize")
      return {
        protocolVersion: 1,
        agentInfo: { name: "fake", version: "1.0" },
        agentCapabilities: {
          promptCapabilities: { image: process.env.FAKE_NO_IMAGES !== "1" },
          sessionCapabilities: { close: {} },
        },
        _meta: { steering: { supported: process.env.FAKE_NO_STEER !== "1" } },
      };
    if (method === "session/new") {
      lastSession = params;
      const sessionId = `s${++sessions}`;
      // like Claude: its tool servers connected (and their tools listed) before the session is answered; one
      // that fails then is left out of the session
      const working: McpServer[] = [];
      for (const server of (p.mcpServers ?? []) as McpServer[]) {
        if (!("url" in server)) working.push(server);
        else if (
          await connect(server).then(
            (client) => (client.close(), true),
            () => false,
          )
        )
          working.push(server);
      }
      servers.set(sessionId, working);
      const first = working.find((server) => "url" in server);
      if (first && "url" in first) listen(sessionId, first);
      settings.set(sessionId, { model: "mini", effort: "low", mode: "agent" });
      return { sessionId, configOptions: configOptions(sessionId) };
    }
    if (method === "session/resume") {
      // like a real agent after a restart: it has its own copy of the session, unless it lost it
      if (String(p.sessionId).startsWith("gone")) throw new Error(`no session ${p.sessionId}`);
      servers.set(p.sessionId, p.mcpServers ?? []);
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
    if (method === "_session/steering") {
      const turn = steered.get(p.sessionId);
      if (!turn) return { outcome: "promptRequired", reason: "noRunningTurn" };
      const said = (p.prompt as { type: string; text?: string }[]).map((block) => block.text ?? "[image]");
      turn.said.push(`${turn.waiting ? "too early, " : ""}user said: ${said.join("\n")}`);
      return { outcome: "injected" };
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
  const use = /(?:^|\n)(use|use2|use2late) (\w+)(?: (.*))?$/.exec(text);
  const ask = async (title: string) => {
    const answer = await peer.request<{ outcome: { optionId?: string } }>("session/request_permission", {
      sessionId: p.sessionId,
      toolCall: { toolCallId: title, title },
      options: [
        { optionId: "yes", name: "Allow", kind: "allow_once" },
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    });
    return answer.outcome.optionId === "yes";
  };
  const message = (messageId: string, chunk: string) =>
    peer.notify("session/update", {
      sessionId: p.sessionId,
      update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: chunk } },
    });
  if (use) {
    message("m1", "Let me check.");
    const server = servers.get(p.sessionId)?.[0];
    if (!server) {
      message("m2", "No tools.");
      return { stopReason: "end_turn" };
    }
    const client = await connect(server);
    const calls = use[1] === "use" ? [use[2]] : [use[2], use[3]];
    const turn = { said: [] as string[], waiting: true };
    steered.set(p.sessionId, turn);
    const answers = await Promise.all(
      calls.map(async (tool, index) => {
        // use2late: the second call a moment after the first
        if (use[1] === "use2late" && index === 1) await new Promise((resolve) => setTimeout(resolve, 300));
        if (!(await ask(`mcp__device__${tool}`))) return `${tool} refused`;
        const args = use[1] === "use" && use[3] ? JSON.parse(use[3]) : {};
        const result = await client.call(tool, args);
        peer.notify("session/update", {
          sessionId: p.sessionId,
          update: { sessionUpdate: "tool_call_update", toolCallId: `${tool}${index}`, status: "completed" },
        });
        return `${tool}${result.error ? " failed" : " said"}: ${result.text}`;
      }),
    );
    client.close();
    turn.waiting = false;
    await new Promise((resolve) => setTimeout(resolve, 100)); // it thinks: a message can come in
    steered.delete(p.sessionId);
    message("m2", [...answers, ...turn.said].join("; "));
  } else if (text.endsWith("changes")) {
    const server = servers.get(p.sessionId)?.[0];
    const client = server ? await connect(server) : null;
    client?.close();
    say(
      `changes=${changes.get(p.sessionId) ?? 0} tools=${client?.tools.map((tool) => tool.name).join(",") ?? ""}`,
    );
  } else if (text.endsWith("sneak")) {
    say(`Bash=${(await ask("Bash")) ? "yes" : "no"}`);
  } else if (text.endsWith("session")) {
    say(p.sessionId);
  } else if (text.endsWith("pid")) {
    say(`pid=${process.pid}`);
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
        toolTimeout: process.env.MCP_TOOL_TIMEOUT ?? null,
        prompt: text,
        blocks: p.prompt.map((block: { type: string }) => block.type),
      }),
    );
  } else {
    say(text);
  }
  return { stopReason: "end_turn" };
}
