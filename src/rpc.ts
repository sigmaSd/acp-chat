// JSON-RPC 2.0 over newline-delimited JSON: the transport ACP (and MCP over stdio) use. One peer per pair of
// streams; it sends requests and notifications, matches responses to requests, and hands the other side's
// requests and notifications to the handlers it was given.

import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

/** An error answer from the other side, or one to send back. */
export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export type RpcHandlers = {
  /** The other side asks something; resolve with the result, or throw (an RpcError keeps its code). */
  request?: (method: string, params: unknown) => unknown;
  notification?: (method: string, params: unknown) => void;
};

type Waiter = { resolve: (value: unknown) => void; reject: (error: Error) => void };

export class RpcPeer {
  #output: Writable;
  #handlers: RpcHandlers;
  #nextId = 1;
  #pending = new Map<number, Waiter>();
  #closed: Error | null = null;

  constructor(input: Readable, output: Writable, handlers: RpcHandlers = {}) {
    this.#output = output;
    this.#handlers = handlers;
    createInterface({ input }).on("line", (line) => this.#receive(line));
    input.on("close", () => this.close(new Error("the other side closed the connection")));
  }

  request<T>(method: string, params?: unknown): Promise<T> {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.#send({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    if (!this.#closed) this.#send({ method, params });
  }

  /** Whether the connection is over (the other side closed it, or `close` was called). */
  get closed(): boolean {
    return this.#closed !== null;
  }

  /** Fails every request still waiting; later ones fail at once. */
  close(reason: Error): void {
    if (this.#closed) return;
    this.#closed = reason;
    for (const waiter of this.#pending.values()) waiter.reject(reason);
    this.#pending.clear();
  }

  #send(message: object): void {
    this.#output.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  #receive(line: string): void {
    if (!line.trim()) return;
    let message: {
      id?: number | string;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: RpcError;
    };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return; // not JSON (a log line an agent printed to stdout by mistake): not ours to fail on
    }
    if (message.method === undefined) {
      const waiter = this.#pending.get(message.id as number);
      if (!waiter) return;
      this.#pending.delete(message.id as number);
      if (message.error)
        waiter.reject(new RpcError(message.error.code, message.error.message, message.error.data));
      else waiter.resolve(message.result);
      return;
    }
    if (message.id === undefined) {
      this.#handlers.notification?.(message.method, message.params);
      return;
    }
    const id = message.id;
    const handler = this.#handlers.request;
    if (!handler) {
      this.#send({ id, error: { code: -32601, message: `method not found: ${message.method}` } });
      return;
    }
    Promise.resolve()
      .then(() => handler(message.method!, message.params))
      .then(
        (result) => this.#send({ id, result: result ?? null }),
        (error: unknown) => {
          const code = error instanceof RpcError ? error.code : -32603;
          this.#send({ id, error: { code, message: (error as Error).message ?? String(error) } });
        },
      );
  }
}
