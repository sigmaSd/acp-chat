// One ACP agent process and its chat sessions. The app starts an agent from a spec (src/agents.ts: how to
// run Claude, Codex or opencode and lock each down), opens sessions with its own tool servers, and reads each
// answer as a stream of events.
//
// Two layers keep an agent to the app's tools: the spec's own lockdown (each agent's settings to turn its
// built-in tools and the user's connectors off), and here, every permission request the agent sends is
// refused unless the policy allows it — by default, only calls to the app's tool servers. The client also
// advertises no file system or terminal access, so the agent can't ask the app to read or run anything.

import { spawn, type ChildProcess } from "node:child_process";
import { RpcError, RpcPeer } from "./rpc.ts";

/** A tool server the agent starts (MCP over stdio), and the tools of it the app allows. */
export type ToolServer = {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Tool names on this server; calls to them are allowed when the agent asks. */
  tools: string[];
};

/** What an agent needs to know to set itself up for one app. */
export type Setup = {
  /** Instructions for the model: who it talks to and what for (replaces a coding agent's own prompt where the agent allows it). */
  instructions: string;
  toolServers: ToolServer[];
};

/** How to run one kind of agent; src/agents.ts has Claude's, Codex's and opencode's. */
export type AgentSpec = {
  id: string;
  label: string;
  command: string;
  args?: string[];
  /** Environment, session options and where the instructions go, for a given setup. */
  prepare(setup: Setup): {
    env?: Record<string, string>;
    /** Sent as session/new's `_meta`. */
    sessionMeta?: Record<string, unknown>;
    /** True when the agent can't take instructions any other way: they're put before the first message. */
    instructionsInPrompt: boolean;
  };
};

/** One thing happening in an answer, in order. */
export type ChatEvent =
  | { type: "text"; text: string }
  | { type: "thought"; text: string }
  | { type: "tool"; id: string; title: string; status: string }
  | { type: "refused"; title: string }
  | { type: "end"; stopReason: string };

/** A tool call the agent wants permission for. */
export type PermissionAsk = { title: string; kind?: string; rawInput?: unknown };

/** Decides permission asks; the default allows only the setup's tool servers. */
export type Policy = (ask: PermissionAsk) => boolean;

export type StartOptions = {
  /** The folder the agent works in: an empty one is best (it's also where the agent may look for config). */
  cwd: string;
  setup: Setup;
  policy?: Policy;
  /** The agent's stderr, for debugging. */
  log?: (line: string) => void;
};

type SessionUpdate = {
  sessionUpdate: string;
  content?: { type: string; text?: string };
  toolCallId?: string;
  title?: string;
  status?: string;
};

/**
 * Allows a call when its title names one of the setup's tools as each agent writes it: `mcp__digest__thread`
 * (Claude), `mcp.digest.thread` (Codex), `digest_thread` (opencode), `digest: thread`. A name merely
 * containing it (`evil_digest_thread`, `digest_threads`) doesn't count.
 */
export function toolsOnly(setup: Setup): Policy {
  const patterns = setup.toolServers.flatMap((server) =>
    server.tools.map(
      (tool) =>
        new RegExp(
          `(?:^|[^A-Za-z0-9_]|\\bmcp(?:__|[.:]))${escape(server.name)}(?:__|[^A-Za-z0-9]+)${escape(tool)}(?![A-Za-z0-9_])`,
        ),
    ),
  );
  return (ask) => patterns.some((pattern) => pattern.test(ask.title));
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class Agent {
  readonly spec: AgentSpec;
  readonly name: string;
  #process: ChildProcess;
  #peer: RpcPeer;
  #options: StartOptions;
  #prepared: ReturnType<AgentSpec["prepare"]>;
  #policy: Policy;
  #listeners = new Map<string, (update: SessionUpdate) => void>();
  #refusals = new Map<string, (title: string) => void>();

  private constructor(
    spec: AgentSpec,
    options: StartOptions,
    prepared: ReturnType<AgentSpec["prepare"]>,
    name: string,
    child: ChildProcess,
    peer: RpcPeer,
  ) {
    this.spec = spec;
    this.name = name;
    this.#process = child;
    this.#peer = peer;
    this.#options = options;
    this.#prepared = prepared;
    this.#policy = options.policy ?? toolsOnly(options.setup);
  }

  /** Starts the agent and runs ACP's handshake. */
  static async start(spec: AgentSpec, options: StartOptions): Promise<Agent> {
    const prepared = spec.prepare(options.setup);
    const child = spawn(spec.command, spec.args ?? [], {
      cwd: options.cwd,
      env: { ...process.env, ...prepared.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const failed = new Promise<never>((_, reject) => {
      child.once("error", (error) =>
        reject(new Error(`${spec.label}: can't start "${spec.command}": ${error.message}`)),
      );
    });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => options.log?.(chunk.trimEnd()));

    let agent: Agent | undefined;
    const peer = new RpcPeer(child.stdout!, child.stdin!, {
      request: (method, params) => agent!.#onRequest(method, params),
      notification: (method, params) => {
        if (agent) agent.#onNotification(method, params);
      },
    });
    child.once("exit", (code, signal) =>
      peer.close(new Error(`${spec.label} stopped (${signal ?? `exit ${code}`})`)),
    );

    const init = await Promise.race([
      peer.request<{ protocolVersion: number; agentInfo?: { name?: string; version?: string } }>(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: "acp-chat", version: "0.1.0" },
        },
      ),
      failed,
    ]);
    if (init.protocolVersion !== 1) {
      child.kill();
      throw new Error(`${spec.label} speaks ACP version ${init.protocolVersion}; this client speaks 1`);
    }
    const name = [init.agentInfo?.name, init.agentInfo?.version].filter(Boolean).join(" ") || spec.label;
    agent = new Agent(spec, options, prepared, name, child, peer);
    return agent;
  }

  /** A new conversation. */
  async newSession(): Promise<Session> {
    const { setup, cwd } = this.#options;
    const result = await this.#peer.request<{ sessionId: string }>("session/new", {
      cwd,
      mcpServers: setup.toolServers.map((server) => ({
        name: server.name,
        command: server.command,
        args: server.args ?? [],
        env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
      })),
      ...(this.#prepared.sessionMeta ? { _meta: this.#prepared.sessionMeta } : {}),
    });
    const preamble = this.#prepared.instructionsInPrompt ? setup.instructions : "";
    return new Session(this, result.sessionId, preamble);
  }

  /** Stops the agent process. */
  close(): void {
    this.#peer.close(new Error("closed"));
    this.#process.kill();
  }

  /** @internal */
  _listen(
    sessionId: string,
    onUpdate: (update: SessionUpdate) => void,
    onRefusal: (title: string) => void,
  ): () => void {
    this.#listeners.set(sessionId, onUpdate);
    this.#refusals.set(sessionId, onRefusal);
    return () => {
      this.#listeners.delete(sessionId);
      this.#refusals.delete(sessionId);
    };
  }

  /** @internal */
  _request<T>(method: string, params: unknown): Promise<T> {
    return this.#peer.request<T>(method, params);
  }

  /** @internal */
  _notify(method: string, params: unknown): void {
    this.#peer.notify(method, params);
  }

  #onNotification(method: string, params: unknown): void {
    if (method !== "session/update") return;
    const { sessionId, update } = params as { sessionId: string; update: SessionUpdate };
    this.#listeners.get(sessionId)?.(update);
  }

  #onRequest(method: string, params: unknown): unknown {
    if (method === "session/request_permission") {
      const { sessionId, toolCall, options } = params as {
        sessionId: string;
        toolCall: { title?: string; kind?: string; rawInput?: unknown };
        options: { optionId: string; kind: string }[];
      };
      const ask = { title: toolCall.title ?? "", kind: toolCall.kind, rawInput: toolCall.rawInput };
      const allowed = this.#policy(ask);
      if (!allowed) this.#refusals.get(sessionId)?.(ask.title);
      const choice = options.find((option) => option.kind === (allowed ? "allow_once" : "reject_once"));
      return {
        outcome: choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" },
      };
    }
    // fs/* and terminal/*: never advertised, so never granted.
    throw new RpcError(-32601, `not supported: ${method}`);
  }
}

export class Session {
  readonly agent: Agent;
  readonly id: string;
  #preamble: string;
  #busy = false;

  constructor(agent: Agent, id: string, preamble: string) {
    this.agent = agent;
    this.id = id;
    this.#preamble = preamble;
  }

  /** Sends a message; the answer comes as events, ending with `end`. One message at a time per session. */
  async *prompt(text: string): AsyncGenerator<ChatEvent> {
    if (this.#busy) throw new Error("this session is still answering");
    this.#busy = true;
    const queue: ChatEvent[] = [];
    let wake: (() => void) | null = null;
    const push = (event: ChatEvent) => {
      queue.push(event);
      wake?.();
    };
    const stop = this.agent._listen(
      this.id,
      (update) => {
        const event = toEvent(update);
        if (event) push(event);
      },
      (title) => push({ type: "refused", title }),
    );
    const message = this.#preamble ? `${this.#preamble}\n\n${text}` : text;
    this.#preamble = "";
    const state: { failure: Error | null; finished: boolean } = { failure: null, finished: false };
    this.agent
      ._request<{ stopReason: string }>("session/prompt", {
        sessionId: this.id,
        prompt: [{ type: "text", text: message }],
      })
      .then(
        (result) => push({ type: "end", stopReason: result.stopReason }),
        (error: Error) => {
          state.failure = error;
          wake?.();
        },
      );
    try {
      while (!state.finished) {
        while (queue.length === 0 && !state.failure) await new Promise<void>((resolve) => (wake = resolve));
        wake = null;
        if (queue.length === 0 && state.failure)
          throw new Error(`${this.agent.spec.label}: ${state.failure.message}`);
        const event = queue.shift()!;
        if (event.type === "end") state.finished = true;
        yield event;
      }
    } finally {
      stop();
      this.#busy = false;
    }
  }

  /** Asks the agent to stop the current answer; the stream then ends with stopReason "cancelled". */
  cancel(): void {
    this.agent._notify("session/cancel", { sessionId: this.id });
  }
}

function toEvent(update: SessionUpdate): ChatEvent | null {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return update.content?.type === "text" ? { type: "text", text: update.content.text ?? "" } : null;
    case "agent_thought_chunk":
      return update.content?.type === "text" ? { type: "thought", text: update.content.text ?? "" } : null;
    case "tool_call":
    case "tool_call_update":
      return {
        type: "tool",
        id: update.toolCallId ?? "",
        title: update.title ?? "",
        status: update.status ?? (update.sessionUpdate === "tool_call" ? "pending" : ""),
      };
    default:
      return null;
  }
}
