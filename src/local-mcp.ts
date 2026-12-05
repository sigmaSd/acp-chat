// The `local` agent's MCP client (src/local-agent.ts): just what it needs of the app's tool servers, to list their
// tools and call them. Over stdio (a process it starts, JSON-RPC lines on src/rpc.ts) or MCP's streamable HTTP
// (a server the app serves itself: each request a POST, answered with JSON or a stream of events, the session's
// id kept from the first answer).

import { spawn } from "node:child_process";
import { RpcError, RpcPeer } from "./rpc.ts";

/** A tool server as ACP's session/new gives it. */
export type McpServer =
  | { name: string; command: string; args?: string[]; env?: { name: string; value: string }[] }
  | { type: "http"; name: string; url: string; headers?: { name: string; value: string }[] };

export type McpTool = { name: string; description?: string; inputSchema?: Record<string, unknown> };

/** A tool's answer, as text for the model; `error` when the tool said it failed. */
export type McpResult = { text: string; error: boolean };

export type McpClient = {
  name: string;
  tools: McpTool[];
  call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpResult>;
  close(): void;
};

const PROTOCOL = "2025-06-18";
const CLIENT = { name: "acp-chat-local", version: "1" };

type Transport = {
  request<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T>;
  notify(method: string, params?: unknown): Promise<void> | void;
  close(): void;
};

/** Connects to a tool server and lists its tools. */
export async function connect(server: McpServer): Promise<McpClient> {
  const transport = "url" in server ? http(server) : stdio(server);
  try {
    await transport.request("initialize", {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: CLIENT,
    });
    await transport.notify("notifications/initialized");
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    do {
      const page = await transport.request<{ tools?: McpTool[]; nextCursor?: string }>(
        "tools/list",
        cursor ? { cursor } : {},
      );
      tools.push(...(page.tools ?? []));
      cursor = page.nextCursor;
    } while (cursor);
    return {
      name: server.name,
      tools,
      async call(tool, args, signal) {
        const result = await transport.request<{
          content?: unknown[];
          structuredContent?: unknown;
          isError?: boolean;
        }>("tools/call", { name: tool, arguments: args }, signal);
        return { text: resultText(result), error: result?.isError === true };
      },
      close: () => transport.close(),
    };
  } catch (error) {
    transport.close();
    throw new Error(`tool server "${server.name}": ${(error as Error).message}`, { cause: error });
  }
}

/** MCP's contents as text: texts as they are, a resource's text, other kinds named. */
function resultText(result: { content?: unknown[]; structuredContent?: unknown } | null): string {
  const parts = (result?.content ?? []).map((item) => {
    const entry = item as { type?: string; text?: unknown; resource?: { text?: unknown; uri?: unknown } };
    if (entry.type === "text" && typeof entry.text === "string") return entry.text;
    if (entry.type === "resource" && typeof entry.resource?.text === "string") return entry.resource.text;
    if (entry.type === "resource_link") return `[resource ${String((item as { uri?: unknown }).uri)}]`;
    return `[${entry.type ?? "content"}]`;
  });
  if (parts.length === 0 && result?.structuredContent !== undefined)
    return JSON.stringify(result.structuredContent);
  return parts.join("\n");
}

/** Waits for `promise`, or rejects when `signal` aborts. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error("cancelled"));
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new Error("cancelled"));
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

function stdio(server: Extract<McpServer, { command: string }>): Transport {
  const env = Object.fromEntries((server.env ?? []).map(({ name, value }) => [name, value]));
  const child = spawn(server.command, server.args ?? [], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  // its log isn't ours to show; read so it never blocks on a full pipe
  child.stderr.resume();
  const peer = new RpcPeer(child.stdout, child.stdin);
  child.once("error", (error) => peer.close(new Error(`can't start "${server.command}": ${error.message}`)));
  child.once("exit", (code, signal) => peer.close(new Error(`stopped (${signal ?? `exit ${code}`})`)));
  child.stdin.on("error", () => {}); // it exited: the peer says so
  return {
    request: (method, params, signal) => abortable(peer.request(method, params), signal),
    notify: (method, params) => peer.notify(method, params),
    close: () => {
      peer.close(new Error("closed"));
      child.kill();
    },
  };
}

function http(server: Extract<McpServer, { url: string }>): Transport {
  const given = Object.fromEntries((server.headers ?? []).map(({ name, value }) => [name, value]));
  let session: string | null = null;
  let protocol: string | null = null;
  let nextId = 1;
  const closing = new AbortController();

  async function post(message: object, signal?: AbortSignal): Promise<Response> {
    const response = await fetch(server.url, {
      method: "POST",
      headers: {
        ...given,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {}),
        ...(protocol ? { "mcp-protocol-version": protocol } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
      signal: signal ? AbortSignal.any([signal, closing.signal]) : closing.signal,
    });
    session = response.headers.get("mcp-session-id") ?? session;
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`${response.status} ${response.statusText}${text ? `: ${text.slice(0, 300)}` : ""}`);
    }
    return response;
  }

  return {
    async request<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
      const id = nextId++;
      const response = await post({ id, method, params }, signal);
      const answer = (response.headers.get("content-type") ?? "").includes("text/event-stream")
        ? await fromEvents(response, id)
        : pick(await response.json(), id);
      if (!answer) throw new Error(`no answer to ${method}`);
      if (answer.error) throw new RpcError(answer.error.code, answer.error.message, answer.error.data);
      if (method === "initialize")
        protocol = (answer.result as { protocolVersion?: string })?.protocolVersion ?? PROTOCOL;
      return answer.result as T;
    },
    async notify(method: string, params?: unknown) {
      const response = await post({ method, ...(params === undefined ? {} : { params }) });
      await response.body?.cancel();
    },
    close() {
      closing.abort();
      if (session)
        void fetch(server.url, {
          method: "DELETE",
          headers: { ...given, "mcp-session-id": session },
          signal: AbortSignal.timeout(2000),
        }).catch(() => {});
    },
  };
}

type Answer = { id?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };

/** The answer with this id, from a JSON body (one message or a batch). */
function pick(body: unknown, id: number): Answer | null {
  const messages = (Array.isArray(body) ? body : [body]) as Answer[];
  return messages.find((message) => message?.id === id) ?? null;
}

/** The answer with this id, from a stream of server-sent events (the server may send others first). */
async function fromEvents(response: Response, id: number): Promise<Answer | null> {
  for await (const data of events(response)) {
    try {
      const found = pick(JSON.parse(data), id);
      if (found) {
        await response.body?.cancel().catch(() => {});
        return found;
      }
    } catch {
      // not JSON: not an answer
    }
  }
  return null;
}

/** Each event's data, from a text/event-stream body. */
export async function* events(response: Response): AsyncGenerator<string> {
  if (!response.body) return;
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, "");
      buffer = buffer.slice(end + 1);
      if (line === "") {
        if (data.length) yield data.join("\n");
        data = [];
      } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
  }
  if (data.length) yield data.join("\n");
}
