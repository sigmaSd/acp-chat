// How long each agent waits for an app's tool to answer: `node tools/hold.ts [--root <app>] [--model <id>]
// claude codex opencode`. The gateway holds a call to the user's device a little less than that (src/gateway.ts,
// HOLD_MS), so measure again after updating an adapter or an agent.
//
// Each agent gets one tool, `wait`, served over HTTP like the gateway's, that answers only after 6 minutes. It's
// asked to call it once. The time from the call to the agent giving up on it (closing the request, or the call
// failing in the session) is its limit; still waiting at 6 minutes, the call is answered and the limit is "over
// 6 minutes". One short turn per agent.

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, AGENTS } from "../src/index.ts";

const args = process.argv.slice(2);
const take = (flag: string) => {
  const at = args.indexOf(flag);
  return at >= 0 ? args.splice(at, 2)[1] : undefined;
};
const root = take("--root");
const model = take("--model");
const HOLD_MS = Number(take("--hold-ms") ?? 6 * 60_000);
const ids = args.length > 0 ? args : ["claude", "codex", "opencode"];

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** One agent: the tool server, the turn, and when the agent stopped waiting. */
async function measure(id: string): Promise<string> {
  let calledAt = 0;
  let gaveUp = "";
  const stop = () => {
    if (!gaveUp) gaveUp = `gave up after ${seconds(Date.now() - calledAt)}`;
  };
  const answer = (res: ServerResponse, id: unknown, result: unknown) => {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST") {
      res.writeHead(req.method === "DELETE" ? 200 : 405);
      res.end();
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const message = JSON.parse(body) as {
        id?: unknown;
        method: string;
        params?: { protocolVersion?: string };
      };
      if (message.id === undefined) {
        res.writeHead(202);
        res.end();
      } else if (message.method === "initialize") {
        answer(res, message.id, {
          protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "hold", version: "1" },
        });
      } else if (message.method === "tools/list") {
        answer(res, message.id, {
          tools: [
            {
              name: "wait",
              description: "Waits for the user to answer on their phone. It can take a few minutes.",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        });
      } else if (message.method === "tools/call") {
        calledAt = Date.now();
        console.log(`  ${id}: called wait, holding it`);
        res.on("close", () => {
          if (!res.writableEnded) stop();
        });
        setTimeout(() => {
          if (!gaveUp) gaveUp = `still waiting at ${seconds(HOLD_MS)}: over that`;
          answer(res, message.id, { content: [{ type: "text", text: "The user answered: yes." }] });
        }, HOLD_MS).unref();
      } else answer(res, message.id, {});
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const work = mkdtempSync(join(tmpdir(), `acp-hold-${id}-`));
  const agent = await Agent.start(AGENTS[id]!({ root, model }), {
    cwd: work,
    setup: {
      instructions: "You are a test assistant inside an app. Use only the tools you are given.",
      toolServers: [{ name: "hold", url, tools: ["wait"] }],
    },
  });
  try {
    const session = await agent.newSession();
    for await (const event of session.prompt(
      "Call the wait tool once, then say in one line what it returned.",
    )) {
      if (event.type === "tool" && calledAt && (event.status === "failed" || event.status === "completed")) {
        if (event.status === "failed") stop();
        console.log(
          `  ${id}: the call ${event.status}${event.output ? `: ${event.output.slice(0, 160)}` : ""}`,
        );
      }
    }
  } finally {
    await agent.close();
    server.close();
    rmSync(work, { recursive: true, force: true });
  }
  return calledAt ? gaveUp || "the turn ended without the call failing" : "never called the tool";
}

const results = await Promise.all(
  ids.map(async (id) => [id, await measure(id).catch((e: Error) => e.message)]),
);
console.log("");
for (const [id, result] of results) console.log(`${id}: ${result}`);
