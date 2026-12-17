// A fake model server for the local agent's tests: OpenAI's /v1/models and a streamed /v1/chat/completions,
// llama-server's /props, and Ollama's and LM Studio's own routes when given. Each chat request is kept, and
// answered as the test's `reply` says.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type Delta = {
  content?: string;
  reasoning_content?: string;
  tool_calls?: { index: number; id?: string; function: { name?: string; arguments?: string } }[];
};

export type Reply = {
  deltas?: Delta[];
  finish?: string;
  /** Prompt tokens to report (else a quarter of the request's characters). */
  promptTokens?: number;
  /** An error answer instead. */
  status?: number;
  error?: Record<string, unknown>;
  /** Sends the deltas, then waits for the client to go away (Stop). */
  hold?: boolean;
  /** Sends the deltas, then drops the connection (the network gone). */
  drop?: boolean;
};

export type FakeServer = {
  url: string;
  requests: Record<string, unknown>[];
  /** Every request's method and path, in order. */
  paths: string[];
  close(): Promise<void>;
};

export async function fakeOpenAI(options: {
  reply?: (body: Record<string, unknown>, n: number) => Reply;
  /** Each route's answer, by "GET /path" (beside the chat's). */
  routes?: Record<string, (body: unknown) => unknown>;
}): Promise<FakeServer> {
  const requests: Record<string, unknown>[] = [];
  const paths: string[] = [];
  const routes = options.routes ?? {};
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      let text = "";
      for await (const chunk of request) text += String(chunk);
      const path = (request.url ?? "").split("?")[0]!;
      paths.push(`${request.method} ${request.url}`);
      const route = routes[`${request.method} ${path}`];
      if (route) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(route(text ? JSON.parse(text) : undefined)));
        return;
      }
      if (request.method !== "POST" || path !== "/v1/chat/completions") {
        response.writeHead(404).end("not here");
        return;
      }
      const body = JSON.parse(text) as Record<string, unknown>;
      requests.push(body);
      const reply = options.reply?.(body, requests.length) ?? { deltas: [{ content: "ok" }] };
      if (reply.status) {
        response.writeHead(reply.status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: reply.error ?? { message: "failed" } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (data: unknown) => response.write(`data: ${JSON.stringify(data)}\n\n`);
      for (const delta of reply.deltas ?? []) send({ choices: [{ index: 0, delta }] });
      if (reply.drop) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        response.socket?.destroy();
        return;
      }
      if (reply.hold) {
        await new Promise((resolve) => response.once("close", resolve));
        return;
      }
      send({ choices: [{ index: 0, delta: {}, finish_reason: reply.finish ?? "stop" }] });
      send({
        choices: [],
        usage: { prompt_tokens: reply.promptTokens ?? Math.ceil(text.length / 4), completion_tokens: 5 },
      });
      response.end("data: [DONE]\n\n");
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    paths,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
