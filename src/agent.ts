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

/**
 * A tool server and the tools of it the app allows: one the agent starts (MCP over stdio), or one the app
 * already serves over HTTP (MCP's streamable HTTP, inside the app's own server).
 */
export type ToolServer = {
  name: string;
  /** Tool names on this server; calls to them are allowed when the agent asks. */
  tools: string[];
} & (
  | { command: string; args?: string[]; env?: Record<string, string> }
  | {
      url: string;
      /** Sent with every call (a token). Each conversation adds `x-acp-chat`: which chat is calling. */
      headers?: Record<string, string>;
    }
);

/** What an agent needs to know to set itself up for one app. */
export type Setup = {
  /** Instructions for the model: who it talks to and what for (replaces a coding agent's own prompt where the agent allows it). */
  instructions: string;
  toolServers: ToolServer[];
  /**
   * Lets the model search the web and read pages (each agent's own web tools), for an app whose answers
   * need sources it doesn't have. Off by default: a page can then hold instructions for the model.
   */
  web?: boolean;
};

/**
 * A setting an agent offers for a session (ACP's session config options): its model, its effort ("thought
 * level"), its mode… Each agent lists its own, with its own ids and values.
 */
export type SessionOption = {
  id: string;
  name: string;
  /** What kind of setting: "model", "thought_level" (effort), "mode", "speed"… */
  category: string;
  current: string;
  values: {
    value: string;
    name: string;
    description?: string;
    free?: boolean;
    images?: boolean;
    /** The group it's listed in (ACP's option groups: the local agent's agents and servers), and its folder there. */
    group?: string;
    folder?: string;
    /** Its folder open from the start, before the others (a provider on the user's own computers). */
    open?: boolean;
    /** Its short name, for the button showing the current one, when not `name`. */
    label?: string;
  }[];
  /** What the agent says of the setting as a whole (the local agent: why some models aren't there). */
  note?: string;
};

/** What an agent knows of one of its models beyond its name: whether it costs nothing, whether it reads images. */
export type ModelFacts = { free?: boolean; images?: boolean };

/** How to run one kind of agent; src/agents.ts has Claude's, Codex's and opencode's. */
export type AgentSpec = {
  id: string;
  label: string;
  command: string;
  args?: string[];
  /** Where to get it (a web page), said when it isn't installed. */
  install?: string;
  /**
   * Whether it can answer now, when that takes more than its program being installed (local: a model server
   * running). Asked each time the panel lists the agents; false offers it as not running.
   */
  ready?: () => Promise<boolean>;
  /**
   * Settings for every session, by option id, applied as it opens (Codex's read-only mode). One the
   * agent doesn't offer is skipped; one it offers but refuses fails the session.
   */
  sessionOptions?: Record<string, string>;
  /**
   * Facts about its models, by model value (opencode's catalogue: which are free). Asked once per agent
   * process; a failure only means fewer facts.
   */
  models?: () => Promise<Record<string, ModelFacts>>;
  /**
   * How a session with instructions of its own (SessionExtras.instructions) gets them, for an agent whose
   * `prepare` puts them where a session can't change them (Codex: its config): params added to session/new and
   * session/resume. Without it, `prepare` is asked again with the session's instructions.
   */
  sessionInstructions?: (instructions: string) => Record<string, unknown>;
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
  /** `messageId`: which message of the answer it belongs to, when the agent says (a note before a tool, the answer). */
  | { type: "text"; text: string; messageId?: string }
  | { type: "thought"; text: string }
  | {
      type: "tool";
      id: string;
      title: string;
      status: string;
      /** The call's arguments, once the agent sends them. */
      input?: Record<string, unknown>;
      /** What the tool answered, as text, once it has. */
      output?: string;
    }
  | { type: "refused"; title: string }
  | { type: "end"; stopReason: string };

/** An image sent with a message: its type (image/png, image/jpeg…) and its bytes in base64. */
export type Image = { mimeType: string; data: string };

/**
 * What a session is opened with beyond the setup: headers for the HTTP tool servers (`x-acp-chat`), and
 * instructions of its own instead of the setup's (a gateway's client sends its own system prompt). Codex takes
 * its instructions per process (CODEX_CONFIG), so its sessions keep the setup's.
 */
export type SessionExtras = {
  headers?: Record<string, string>;
  instructions?: string;
  /** The session's tool servers instead of the setup's (a gateway's: the client's own tools). */
  toolServers?: ToolServer[];
};

/** A tool call the agent wants permission for, and in which session. */
export type PermissionAsk = { title: string; kind?: string; rawInput?: unknown; sessionId?: string };

/** Decides permission asks; the default allows only the setup's tool servers. */
export type Policy = (ask: PermissionAsk) => boolean;

export type StartOptions = {
  /** The folder the agent works in: an empty one is best (it's also where the agent may look for config). */
  cwd: string;
  setup: Setup;
  policy?: Policy;
  /** The agent's stderr, for debugging. */
  log?: (line: string) => void;
  /** How long the agent may take to start and answer ACP's initialize (60 s): past it, it's stopped. */
  startLimitMs?: number;
};

/** What the agent says it can do, as ACP's initialize gives it (the parts read here). */
type AgentCapabilities = {
  promptCapabilities?: { image?: boolean };
  sessionCapabilities?: { close?: unknown };
};

/** ACP's extension to add a message to the running turn; an agent says it takes it in initialize's `_meta`. */
const STEER = "_session/steering";

type SessionUpdate = {
  sessionUpdate: string;
  configOptions?: unknown[];
  /** A message chunk's {type, text}; a tool call's list of contents. */
  content?: unknown;
  toolCallId?: string;
  messageId?: string;
  title?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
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
  return (ask) => patterns.some((pattern) => pattern.test(ask.title)) || (setup.web === true && isWeb(ask));
}

/**
 * A call to an agent's own web tools: Claude's WebSearch and WebFetch (asked as "Fetch <url>", "Search
 * <words>" or by name), opencode's websearch and webfetch. Codex's search runs without asking.
 */
function isWeb(ask: PermissionAsk): boolean {
  if (ask.kind === "fetch" || ask.kind === "search") return true;
  return /^(?:WebSearch|WebFetch|websearch|webfetch|web_search|web_fetch)\b/.test(ask.title);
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
  #sessions = new Map<string, Session>();
  /** The spec's model facts, once read; a failed read is tried again with the next session. */
  #models: Record<string, ModelFacts> | null = null;
  #refusals = new Map<string, (title: string) => void>();
  /** Each tool call's title as the agent announced it, by call id: Codex asks permission without one. */
  #titles = new Map<string, string>();
  #capabilities: AgentCapabilities;
  #steers = false;

  private constructor(
    spec: AgentSpec,
    options: StartOptions,
    prepared: ReturnType<AgentSpec["prepare"]>,
    name: string,
    child: ChildProcess,
    peer: RpcPeer,
    capabilities: AgentCapabilities,
  ) {
    this.spec = spec;
    this.name = name;
    this.#process = child;
    this.#peer = peer;
    this.#options = options;
    this.#prepared = prepared;
    this.#policy = options.policy ?? toolsOnly(options.setup);
    this.#capabilities = capabilities;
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
        reject(
          new Error(
            (error as NodeJS.ErrnoException).code === "ENOENT"
              ? `${spec.label} isn't installed${spec.install ? `: get it at ${spec.install}` : ""} ("${spec.command}" not found)`
              : `${spec.label}: can't start "${spec.command}": ${error.message}`,
          ),
        ),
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

    const limit = options.startLimitMs ?? 60_000;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${spec.label} didn't start in ${Math.round(limit / 1000)} s`)),
        limit,
      );
    });
    let init: {
      protocolVersion: number;
      agentInfo?: { name?: string; version?: string };
      agentCapabilities?: AgentCapabilities;
      _meta?: { steering?: { supported?: boolean } } | null;
    };
    try {
      init = await Promise.race([
        peer.request<typeof init>("initialize", {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: "acp-chat", version: "0.1.0" },
        }),
        failed,
        late,
      ]);
      if (init.protocolVersion !== 1)
        throw new Error(`${spec.label} speaks ACP version ${init.protocolVersion}; this client speaks 1`);
    } catch (error) {
      peer.close(error as Error);
      await ended(child);
      throw error;
    } finally {
      clearTimeout(timer);
    }
    const name = [init.agentInfo?.name, init.agentInfo?.version].filter(Boolean).join(" ") || spec.label;
    agent = new Agent(spec, options, prepared, name, child, peer, init.agentCapabilities ?? {});
    agent.#steers = init._meta?.steering?.supported === true;
    return agent;
  }

  /** Whether a message can be added to a turn that is running (`Session.steer`). */
  get steers(): boolean {
    return this.#steers;
  }

  /** Whether the agent reads images sent with a message. */
  get readsImages(): boolean {
    return this.#capabilities.promptCapabilities?.image === true;
  }

  /** A new conversation. */
  async newSession(extras: SessionExtras = {}): Promise<Session> {
    const result = await this.#peer.request<{ sessionId: string; configOptions?: unknown[] }>(
      "session/new",
      this.#sessionParams(extras),
    );
    return this.#opened(result.sessionId, result.configOptions, extras.instructions);
  }

  /**
   * A conversation of this agent's from before, maybe from an earlier process: the agent keeps its own
   * copy and picks up where it was, remembering everything (ACP's session/resume). Fails when the agent
   * can't (it doesn't resume, or no longer has that conversation).
   */
  async resumeSession(sessionId: string, extras: SessionExtras = {}): Promise<Session> {
    const result = await this.#peer.request<{ configOptions?: unknown[] }>("session/resume", {
      sessionId,
      ...this.#sessionParams(extras),
    });
    // the instructions went with the conversation's first message already
    return this.#opened(sessionId, result?.configOptions, null);
  }

  #sessionParams(extras: SessionExtras): Record<string, unknown> {
    const { setup, cwd } = this.#options;
    const own = extras.instructions;
    const meta =
      own === undefined || this.spec.sessionInstructions
        ? this.#prepared.sessionMeta
        : this.spec.prepare({ ...setup, instructions: own }).sessionMeta;
    const pairs = (record: Record<string, string> = {}) =>
      Object.entries(record).map(([name, value]) => ({ name, value }));
    return {
      cwd,
      ...(own !== undefined && this.spec.sessionInstructions ? this.spec.sessionInstructions(own) : {}),
      mcpServers: (extras.toolServers ?? setup.toolServers).map((server) =>
        "url" in server
          ? {
              type: "http",
              name: server.name,
              url: server.url,
              headers: pairs({ ...server.headers, ...extras.headers }),
            }
          : {
              name: server.name,
              command: server.command,
              args: server.args ?? [],
              env: pairs(server.env),
            },
      ),
      ...(meta ? { _meta: meta } : {}),
    };
  }

  /** `instructions`: the session's own (undefined: the setup's); null when resumed (they went already). */
  async #opened(
    sessionId: string,
    configOptions: unknown[] | undefined,
    instructions: string | null | undefined,
  ): Promise<Session> {
    const preamble =
      instructions !== null && this.#prepared.instructionsInPrompt
        ? (instructions ?? this.#options.setup.instructions)
        : "";
    const session = new Session(
      this,
      sessionId,
      preamble,
      parseOptions(configOptions),
      await this.#modelFacts(),
    );
    this.#sessions.set(session.id, session);
    for (const [id, value] of Object.entries(this.spec.sessionOptions ?? {})) {
      const option = session.options.find((candidate) => candidate.id === id);
      if (option && option.current !== value) await session.setOption(id, value);
    }
    return session;
  }

  async #modelFacts(): Promise<Record<string, ModelFacts>> {
    if (this.#models || !this.spec.models) return this.#models ?? {};
    try {
      this.#models = await this.spec.models();
      return this.#models;
    } catch (error) {
      this.#options.log?.(`${this.spec.label}: no model catalogue this time: ${(error as Error).message}`);
      return {};
    }
  }

  /** Forgets a session the app is done with, here only: the agent keeps its copy (to resume it later). */
  forget(session: Session): void {
    this.#sessions.delete(session.id);
  }

  /**
   * Ends a session the app is done with, in the agent too where it can (ACP's session/close: it frees what the
   * session holds there), and forgets it here. The agent's saved copy stays, to resume later.
   */
  async closeSession(session: Session): Promise<void> {
    this.forget(session);
    if (this.#capabilities.sessionCapabilities?.close === undefined || !this.running) return;
    await this.#peer.request("session/close", { sessionId: session.id });
  }

  /** How many sessions are open here. */
  get sessions(): number {
    return this.#sessions.size;
  }

  /**
   * False once the agent process has exited (crashed, killed or closed), or its output has closed: that comes
   * before Node reports the exit, and a request sent in between would only fail.
   */
  get running(): boolean {
    return !this.#peer.closed && this.#process.exitCode === null && this.#process.signalCode === null;
  }

  /** Stops the agent process; resolves once it has exited (killed outright if it takes over 5 s). */
  close(): Promise<void> {
    this.#peer.close(new Error("closed"));
    return ended(this.#process);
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
    if (update.toolCallId && update.title) {
      this.#titles.set(update.toolCallId, update.title);
      if (this.#titles.size > 1000) this.#titles.delete(this.#titles.keys().next().value!);
    }
    if (update.sessionUpdate === "config_option_update" && update.configOptions) {
      this.#sessions.get(sessionId)?._setOptions(parseOptions(update.configOptions));
    }
    this.#listeners.get(sessionId)?.(update);
  }

  #onRequest(method: string, params: unknown): unknown {
    if (method === "session/request_permission") {
      const { sessionId, toolCall, options } = params as {
        sessionId: string;
        toolCall: { toolCallId?: string; title?: string; kind?: string; rawInput?: unknown };
        options: { optionId: string; kind: string }[];
      };
      // asked without a name (Codex): the name it announced the call with
      const title =
        toolCall.title || (toolCall.toolCallId ? this.#titles.get(toolCall.toolCallId) : "") || "";
      const ask = { title, kind: toolCall.kind, rawInput: toolCall.rawInput, sessionId };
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
  #options: SessionOption[] = [];
  #models: Record<string, ModelFacts>;

  constructor(
    agent: Agent,
    id: string,
    preamble: string,
    options: SessionOption[] = [],
    models: Record<string, ModelFacts> = {},
  ) {
    this.agent = agent;
    this.id = id;
    this.#preamble = preamble;
    this.#models = models;
    this._setOptions(options);
  }

  /** The settings the agent offers for this session, with their current values. */
  get options(): SessionOption[] {
    return this.#options;
  }

  /** Changes a setting (a model, an effort…) to one of its values; gives back the settings after. */
  async setOption(id: string, value: string): Promise<SessionOption[]> {
    const option = this.#options.find((candidate) => candidate.id === id);
    if (!option) throw new Error(`${this.agent.spec.label} has no setting "${id}"`);
    if (!option.values.some((candidate) => candidate.value === value)) {
      throw new Error(`${this.agent.spec.label}: "${value}" isn't one of ${option.name}'s values`);
    }
    const result = await this.agent._request<{ configOptions?: unknown[] }>("session/set_config_option", {
      sessionId: this.id,
      configId: id,
      value,
    });
    if (result?.configOptions) this._setOptions(parseOptions(result.configOptions));
    else option.current = value;
    return this.#options;
  }

  /** @internal: the options as the agent sent them, its models marked free where known. */
  _setOptions(options: SessionOption[]): void {
    for (const option of options) {
      if (option.category !== "model") continue;
      for (const value of option.values) {
        // the catalogue's word first, else the naming: opencode's "-free", OpenRouter's ":free"
        const free = this.#models[value.value]?.free ?? (/[:-]free$/i.test(value.value) ? true : undefined);
        if (free !== undefined) value.free = free;
        const images = this.#models[value.value]?.images;
        if (images !== undefined) value.images = images;
      }
    }
    this.#options = options;
  }

  /**
   * Sends a message, with images to read if any; the answer comes as events, ending with `end`. One message
   * at a time per session.
   */
  async *prompt(text: string, images: Image[] = []): AsyncGenerator<ChatEvent> {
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
        prompt: blocks(message, images),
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

  /**
   * Adds the user's message to the answer being written, which goes on having read it. False when it can't be
   * (no answer is being written any more, or the agent doesn't do this): send it with `prompt` then.
   *
   * Not while a tool call the agent made is waiting: Claude moves that call to the background to read the message
   * at once, and its result no longer comes as the call's.
   */
  async steer(text: string, images: Image[] = []): Promise<boolean> {
    if (!this.agent.steers || !this.#busy) return false;
    const { outcome } = await this.agent._request<{ outcome?: string }>(STEER, {
      sessionId: this.id,
      prompt: blocks(text, images),
      _meta: { steering: { idleBehavior: "promptRequired" } },
    });
    return outcome === "injected";
  }

  /** Asks the agent to stop the current answer; the stream then ends with stopReason "cancelled". */
  cancel(): void {
    this.agent._notify("session/cancel", { sessionId: this.id });
  }
}

/** A message as ACP takes it. */
function blocks(text: string, images: Image[]): Record<string, unknown>[] {
  return [
    { type: "text", text },
    ...images.map((image) => ({ type: "image", mimeType: image.mimeType, data: image.data })),
  ];
}

type RawOption = {
  id?: string;
  name?: string;
  description?: unknown;
  category?: string;
  type?: string;
  currentValue?: unknown;
  options?: RawValue[];
};
type RawValue = {
  value?: string;
  name?: string;
  description?: string;
  group?: string;
  options?: RawValue[];
  _meta?: { acpChat?: { folder?: unknown; label?: unknown; open?: unknown } };
};

/** ACP's select options, their groups flattened; other kinds (booleans) aren't offered to the app. */
function parseOptions(raw: unknown[] | undefined): SessionOption[] {
  const options: SessionOption[] = [];
  for (const item of (raw ?? []) as RawOption[]) {
    if (item.type !== "select" || !item.id || typeof item.currentValue !== "string") continue;
    const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
    const values = (item.options ?? [])
      .flatMap((entry) =>
        entry.options
          ? entry.options.map((inner) => ({ ...inner, group: entry.name ?? entry.group }))
          : [entry],
      )
      .filter((entry): entry is RawValue & { value: string } => typeof entry.value === "string")
      .map((entry) => {
        const group = text(entry.group);
        const folder = text(entry._meta?.acpChat?.folder);
        const label = text(entry._meta?.acpChat?.label);
        return {
          value: entry.value,
          name: entry.name ?? entry.value,
          description: entry.description,
          ...(group ? { group } : {}),
          ...(folder ? { folder } : {}),
          ...(label ? { label } : {}),
          ...(folder && entry._meta?.acpChat?.open === true ? { open: true } : {}),
        };
      });
    options.push({
      id: item.id,
      name: item.name ?? item.id,
      category: item.category ?? "",
      current: item.currentValue,
      values,
      ...(typeof item.description === "string" && item.description ? { note: item.description } : {}),
    });
  }
  return options;
}

function toEvent(update: SessionUpdate): ChatEvent | null {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const chunk = update.content as { type?: string; text?: string } | undefined;
      if (chunk?.type !== "text") return null;
      if (update.sessionUpdate === "agent_thought_chunk") return { type: "thought", text: chunk.text ?? "" };
      return {
        type: "text",
        text: chunk.text ?? "",
        ...(typeof update.messageId === "string" ? { messageId: update.messageId } : {}),
      };
    }
    case "tool_call":
    case "tool_call_update": {
      const input = toolInput(update.rawInput);
      const output = toolOutput(update.content) ?? toolOutput(update.rawOutput);
      return {
        type: "tool",
        id: update.toolCallId ?? "",
        title: update.title ?? "",
        status: update.status ?? (update.sessionUpdate === "tool_call" ? "pending" : ""),
        ...(input ? { input } : {}),
        ...(output !== undefined ? { output } : {}),
      };
    }
    default:
      return null;
  }
}

/**
 * A call's arguments as each agent sends them: Claude its arguments as they are, Codex wrapped in
 * {server, tool, arguments}. Nothing yet (Claude's first `{}`): undefined.
 */
function toolInput(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const args =
    "arguments" in record && record.arguments && typeof record.arguments === "object"
      ? (record.arguments as Record<string, unknown>)
      : record;
  return Object.keys(args).length > 0 ? args : undefined;
}

/**
 * What a tool answered, as text: ACP's contents ([{type: "content", content: {type: "text", text}}]), MCP's
 * ([{type: "text", text}]), Codex's {result: {content}, error}, or a string of any of these.
 */
function toolOutput(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") {
    try {
      return toolOutput(JSON.parse(raw)) ?? raw;
    } catch {
      return raw;
    }
  }
  if (Array.isArray(raw)) {
    const texts = raw.flatMap((item: unknown) => {
      const entry = item as { type?: string; text?: unknown; content?: { type?: string; text?: unknown } };
      if (entry?.type === "text" && typeof entry.text === "string") return [entry.text];
      if (entry?.type === "content" && typeof entry.content?.text === "string") return [entry.content.text];
      return [];
    });
    return texts.length > 0 ? texts.join("\n") : undefined;
  }
  if (typeof raw === "object") {
    const record = raw as { result?: { content?: unknown }; error?: unknown };
    if (record.error)
      return `Error: ${typeof record.error === "string" ? record.error : JSON.stringify(record.error)}`;
    if (record.result) return toolOutput(record.result.content);
  }
  return undefined;
}

/** Stops a process (SIGTERM, then SIGKILL after `graceMs`) and resolves once it has exited. */
function ended(child: ChildProcess, graceMs = 5000): Promise<void> {
  // never started (not installed), or gone already
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill();
  });
}
