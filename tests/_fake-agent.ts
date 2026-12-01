// A fake ACP agent for the tests, run as its own process like a real one. What it does depends on the message:
//   "hello"      answers "Hello" in two chunks
//   "tools"      asks permission for digest's thread tool and for Bash, then reports what it was told
//   "wait"       answers nothing until cancelled
//   "die"        exits mid-answer
//   "show"       answers with what session/new got and the environment it was started with
//   anything else: echoes it

import { RpcPeer } from "../src/rpc.ts";

let lastSession: unknown = null;
let cancelled: (() => void) | null = null;

const peer: RpcPeer = new RpcPeer(process.stdin, process.stdout, {
  request: async (method, params) => {
    const p = params as Record<string, any>;
    if (method === "initialize") return { protocolVersion: 1, agentInfo: { name: "fake", version: "1.0" } };
    if (method === "session/new") {
      lastSession = params;
      return { sessionId: "s1" };
    }
    if (method === "session/prompt") {
      const text: string = p.prompt[0].text;
      const say = (chunk: string) =>
        peer.notify("session/update", {
          sessionId: p.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } },
        });
      if (text.endsWith("hello")) {
        say("Hel");
        say("lo");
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
      } else if (text.endsWith("show")) {
        say(JSON.stringify({ session: lastSession, env: process.env.FAKE_ENV ?? null, prompt: text }));
      } else {
        say(text);
      }
      return { stopReason: "end_turn" };
    }
    throw new Error(`fake agent: no ${method}`);
  },
  notification: (method) => {
    if (method === "session/cancel") cancelled?.();
  },
});
