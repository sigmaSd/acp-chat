// An app's own tools, served to the agent: a minimal MCP server over stdio. The app writes a small script
// that calls `serveTools` with its tools, and gives the agent that script as a ToolServer. The agent starts
// it as its own process, so the tools run outside the app: they should open the app's data read-only.
//
//   // app/chat-tools.ts
//   serveTools({ name: "digest" }, [
//     { name: "thread", description: "…", input: { ref: { type: "string" } }, run: ({ ref }) => thread(String(ref)) },
//   ]);

import type { Readable, Writable } from "node:stream";
import { RpcError, RpcPeer } from "./rpc.ts";

/** A JSON Schema for one argument. */
export type ArgumentSchema = {
  type: "string" | "number" | "integer" | "boolean";
  description?: string;
  enum?: unknown[];
};

export type Tool = {
  name: string;
  description: string;
  /** The arguments, by name; all required unless listed in `optional`. */
  input: Record<string, ArgumentSchema>;
  optional?: string[];
  /** The answer, as text for the model. Throwing reports the error to the model, which can try again. */
  run(args: Record<string, unknown>): string | Promise<string>;
};

/** Serves the tools over stdin/stdout until stdin closes. */
export function serveTools(
  server: { name: string; version?: string },
  tools: Tool[],
  io: { input: Readable; output: Writable } = { input: process.stdin, output: process.stdout },
): RpcPeer {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return new RpcPeer(io.input, io.output, {
    request: async (method, params) => {
      switch (method) {
        case "initialize":
          return {
            protocolVersion: (params as { protocolVersion?: string })?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: server.name, version: server.version ?? "0.0.0" },
          };
        case "ping":
          return {};
        case "tools/list":
          return {
            tools: tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: {
                type: "object",
                properties: tool.input,
                required: Object.keys(tool.input).filter((name) => !tool.optional?.includes(name)),
              },
              annotations: { readOnlyHint: true },
            })),
          };
        case "tools/call": {
          const { name, arguments: args } = params as { name: string; arguments?: Record<string, unknown> };
          const tool = byName.get(name);
          if (!tool) throw new RpcError(-32602, `no tool named ${name}`);
          try {
            return { content: [{ type: "text", text: await tool.run(args ?? {}) }] };
          } catch (error) {
            return { content: [{ type: "text", text: `Error: ${(error as Error).message}` }], isError: true };
          }
        }
        default:
          throw new RpcError(-32601, `method not found: ${method}`);
      }
    },
  });
}
