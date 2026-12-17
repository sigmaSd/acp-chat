// The `local` agent: a small ACP agent of acp-chat's own, for models served on this computer (llamatop's gateway,
// llama-server, Ollama, LM Studio: OpenAI's chat API). src/agents.ts `local()` runs this file with Node; ACP
// comes over stdin and stdout, on src/rpc.ts.
//
// A coding agent sends its own prompt, tools and context with every request (opencode's first one: 10.4k
// tokens, 14 s of reading on a 7600 XT before the first word). This one sends only what the app gives it:
//
//   - The system prompt is the app's instructions (session/new's `_meta.acpChat.systemPrompt`), as they are:
//     every chat starts with the same tokens, so llama.cpp reuses what it read for the last one. Then the tools,
//     always in the same order, then the conversation (what changes, the page's context, comes in the messages).
//   - The only tools are the MCP servers of session/new (src/local-mcp.ts), named `<server>_<tool>`. Each call
//     is announced (tool_call), asked for (session/request_permission: the app's policy decides), run, and its
//     answer given back to the model, until it answers without calling one. A broken call (arguments that
//     aren't JSON, a tool that doesn't exist, a tool that fails) gets its error back as the result.
//   - Thinking (`reasoning_content`) streams as thought chunks; images go only to a model that reads them.
//   - No sampling settings: the server's or the model file's apply. No request to name the chat.
//   - When the run's context is known (src/local-models.ts), the oldest turns are dropped before a request
//     wouldn't fit, down to 60% of it, so that it doesn't happen again on the next message (each time, the
//     whole prompt is read again). A server that says it's too big anyway (llama-server names its n_ctx) is
//     trimmed for and asked again, once.
//
// The model is a session setting ("model", values "<server>/<model>": src/local-models.ts finds them), and so
// is its thinking ("effort", where the model's chat template has one: Default, Off, then its own levels, sent
// as `chat_template_kwargs`; for acp-gateway's agents, Default then the levels it lists, sent as the request's
// `reasoning_effort`). Sessions live in this process: resumed while it runs; after that, acp-chat gives
// the chat so far as text.
//
// With the user's other computers (`devices`), their models are listed after this computer's, each named with
// where it runs ("Qwen4-35B-A3B · pc"), and never chosen by default when this computer has one; why a computer's
// models aren't there ("pc is off") is the model setting's description. A chat on a computer that stopped
// answering says so, and its model list is asked again.
//
// Started with: ACP_CHAT_LOCAL_URL (a server of the app's own), ACP_CHAT_LOCAL_KEY (its key),
// ACP_CHAT_LOCAL_MODEL (the model to start with), ACP_CHAT_LOCAL_DISCOVER=0 (that server only),
// ACP_CHAT_LOCAL_DEVICES=1 (the user's other computers too), ACP_CHAT_LOCAL_SEEN (the file remembering them),
// ACP_CHAT_LOCAL_DEVICE_PORT (llamatop's port there, 9931).

import { randomUUID } from "node:crypto";
import { connect, events, type McpClient, type McpServer, type McpTool } from "./local-mcp.ts";
import { details, findLocal, type LocalModel, type LocalOptions } from "./local-models.ts";
import { place, type GroupedModel } from "./model-groups.ts";
import { RpcError, RpcPeer } from "./rpc.ts";

type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type Part = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: string | Part[] }
  | { role: "assistant"; content: string | null; reasoning_content?: string; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
type FunctionTool = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

/** The session's tools: as the model sees them, and where each call goes. */
type Tools = {
  list: FunctionTool[];
  byName: Map<string, { client: McpClient; tool: string }>;
  clients: McpClient[];
  /** The tools' size in characters, for the context's estimate. */
  chars: number;
};

type Session = {
  id: string;
  systemPrompt: string;
  servers: McpServer[];
  tools: Promise<Tools> | null;
  /** The conversation, without the system prompt. */
  history: Message[];
  models: LocalModel[];
  /** Why some computers' models aren't listed ("pc is off"). */
  notes: string[];
  model: LocalModel | null;
  /** Its thinking: "default" (the model's own, nothing sent), "off", or one of the model's efforts. */
  effort: string;
  /** Tokens per character of what was sent last, from the server's own count. */
  ratio: number;
  running: AbortController | null;
  used: number;
};

const CONFIG: LocalOptions & { model?: string } = {
  ...(process.env.ACP_CHAT_LOCAL_URL ? { url: process.env.ACP_CHAT_LOCAL_URL } : {}),
  ...(process.env.ACP_CHAT_LOCAL_KEY ? { key: process.env.ACP_CHAT_LOCAL_KEY } : {}),
  ...(process.env.ACP_CHAT_LOCAL_MODEL ? { model: process.env.ACP_CHAT_LOCAL_MODEL } : {}),
  discover: process.env.ACP_CHAT_LOCAL_DISCOVER !== "0",
  devices: process.env.ACP_CHAT_LOCAL_DEVICES === "1",
  ...(process.env.ACP_CHAT_LOCAL_SEEN ? { seen: process.env.ACP_CHAT_LOCAL_SEEN } : {}),
  ...(Number(process.env.ACP_CHAT_LOCAL_DEVICE_PORT) > 0
    ? { devicePort: Number(process.env.ACP_CHAT_LOCAL_DEVICE_PORT) }
    : {}),
};

/** Another of the user's computers didn't answer at all (off, asleep, off the tailnet). */
class Unreachable extends Error {
  readonly device: string;
  constructor(device: string, cause: unknown) {
    super(`${device} isn't answering`, { cause });
    this.device = device;
  }
}

/** Rounds of tool calls in one answer, at most. */
const MAX_ROUNDS = 30;
/** Sessions kept; past it, the least recently used one is closed (its tool servers stopped). */
const MAX_SESSIONS = 32;
/** What an image costs in the context's estimate, in tokens. */
const IMAGE_TOKENS = 1024;
const NO_SERVER =
  "No model server is running on this computer (llamatop, llama-server, Ollama or LM Studio). Start one, then ask again.";

const sessions = new Map<string, Session>();

const peer = new RpcPeer(process.stdin, process.stdout, {
  request: (method, params) => onRequest(method, params as Record<string, unknown>),
  notification: (method, params) => {
    if (method === "session/cancel")
      sessions.get((params as { sessionId: string }).sessionId)?.running?.abort();
  },
});
process.stdin.on("close", () => {
  for (const session of sessions.values()) void close(session);
  process.exit(0);
});

function log(line: string): void {
  process.stderr.write(`local: ${line}\n`);
}

function update(session: Session, value: Record<string, unknown>): void {
  peer.notify("session/update", { sessionId: session.id, update: value });
}

async function onRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: 1,
        agentInfo: { name: "acp-chat local", version: "1" },
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: true, sse: false },
          sessionCapabilities: { resume: {} },
        },
        authMethods: [],
      };
    case "session/new": {
      const meta = params._meta as { acpChat?: { systemPrompt?: unknown } } | undefined;
      const systemPrompt = meta?.acpChat?.systemPrompt;
      const session: Session = {
        id: randomUUID(),
        systemPrompt: typeof systemPrompt === "string" ? systemPrompt : "",
        servers: (params.mcpServers as McpServer[] | undefined) ?? [],
        tools: null,
        history: [],
        models: [],
        notes: [],
        model: null,
        effort: "default",
        ratio: 1 / 3,
        running: null,
        used: Date.now(),
      };
      await discover(session);
      keep(session);
      return { sessionId: session.id, configOptions: configOptions(session) };
    }
    case "session/resume": {
      const session = sessions.get(params.sessionId as string);
      if (!session) throw new RpcError(-32002, `no session ${String(params.sessionId)} here`);
      const servers = (params.mcpServers as McpServer[] | undefined) ?? [];
      if (JSON.stringify(servers) !== JSON.stringify(session.servers)) {
        await close(session);
        session.servers = servers;
      }
      session.used = Date.now();
      return { configOptions: configOptions(session) };
    }
    case "session/set_config_option": {
      const session = known(params.sessionId);
      const model = session.models.find((candidate) => candidate.value === params.value);
      if (params.configId === "model" && model) {
        session.model = model;
        // another model, other efforts
        if (!efforts(model).includes(session.effort)) session.effort = "default";
      } else if (
        params.configId === "effort" &&
        session.model &&
        efforts(session.model).includes(params.value as string)
      ) {
        session.effort = params.value as string;
      } else throw new RpcError(-32602, `no setting ${String(params.configId)}=${String(params.value)}`);
      return { configOptions: configOptions(session) };
    }
    case "session/prompt":
      return prompt(known(params.sessionId), (params.prompt as Block[] | undefined) ?? []);
    default:
      throw new RpcError(-32601, `method not found: ${method}`);
  }
}

function known(id: unknown): Session {
  const session = sessions.get(id as string);
  if (!session) throw new RpcError(-32002, `no session ${String(id)} here`);
  session.used = Date.now();
  return session;
}

function keep(session: Session): void {
  sessions.set(session.id, session);
  while (sessions.size > MAX_SESSIONS) {
    const oldest = [...sessions.values()]
      .filter((candidate) => !candidate.running)
      .sort((a, b) => a.used - b.used)[0];
    if (!oldest) break;
    sessions.delete(oldest.id);
    void close(oldest);
  }
}

/** Stops a session's tool servers (started again when it's next asked something). */
async function close(session: Session): Promise<void> {
  const tools = session.tools;
  session.tools = null;
  for (const client of (await tools?.catch(() => null))?.clients ?? []) client.close();
}

/**
 * The models running now; the session's model kept if it's still there, else the one asked for, a loaded one,
 * the first: one of this computer's when there's one, the user's other computers' after.
 */
async function discover(session: Session): Promise<void> {
  const found = await findLocal(CONFIG);
  session.models = found.models;
  session.notes = found.notes;
  const current = session.model && session.models.find((model) => model.value === session.model!.value);
  const wanted = CONFIG.model
    ? session.models.find((model) => model.value === CONFIG.model || model.id === CONFIG.model)
    : undefined;
  const here = session.models.filter((model) => !model.server.device);
  session.model =
    current ??
    wanted ??
    here.find((model) => model.ready) ??
    here[0] ??
    session.models.find((model) => model.ready) ??
    session.models[0] ??
    null;
  if (session.model && !efforts(session.model).includes(session.effort)) session.effort = "default";
}

/** The efforts a model takes: none when its thinking can't be set (or isn't known yet). */
function efforts(model: LocalModel): string[] {
  const thinking = model.thinking;
  return thinking ? ["default", ...(thinking.off === null ? [] : ["off"]), ...thinking.levels] : ["default"];
}

const EFFORT_NAMES: Record<string, string> = {
  default: "Default",
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  // acp-gateway's agents' (Codex's, opencode's)
  none: "None",
  ultra: "Ultra",
};

/**
 * What a request sends for the session's effort, for the model's chat template: nothing by default (the
 * template's own); off as `enable_thinking: false` with the effort that means off; a level as
 * `reasoning_effort`. To acp-gateway, a level as the request's own `reasoning_effort` (the agent's setting). The effort is part of the prompt (Qwen4 writes it in the system message), so changing it
 * means reading the conversation again; keeping it, the start stays the same.
 */
function thinkingSent(session: Session, model: LocalModel): Record<string, unknown> {
  const thinking = model.thinking;
  if (!thinking || session.effort === "default") return {};
  if (thinking.request) return { reasoning_effort: session.effort };
  if (session.effort === "off")
    return { chat_template_kwargs: { enable_thinking: false, reasoning_effort: thinking.off } };
  return { chat_template_kwargs: { reasoning_effort: session.effort } };
}

/** A model's server as the list names it: with the computer it runs on when that's another of the user's. */
const whereOf = ({ server }: LocalModel) =>
  server.device && server.label !== server.device ? `${server.label} · ${server.device}` : server.label;

/**
 * The model setting's values in ACP's groups (src/model-groups.ts: an agent's or a server's), each with the
 * folder it goes in and its short label as `_meta.acpChat`; a single group's models unwrapped.
 */
function modelValues(session: Session): unknown[] {
  const grouped: GroupedModel[] = session.models.map((model) => ({
    value: model.value,
    id: model.id,
    where: whereOf(model),
    ...(model.agent ? { agent: model.agent } : {}),
    ...(model.title ? { title: model.title } : {}),
    ...(model.about ? { about: model.about } : {}),
    ...(model.opens ? { opens: model.opens } : {}),
  }));
  const groups = new Map<string, unknown[]>();
  for (const [index, model] of grouped.entries()) {
    const where = place(model, grouped);
    const device = session.models[index]!.server.device;
    // on the button, which computer it's on
    if (device && !model.agent) where.label = `${where.label} · ${device}`;
    // the current one stays listed, whatever it is
    if (where.hidden && model.value !== session.model?.value) continue;
    const list = groups.get(where.group) ?? [];
    list.push({
      value: model.value,
      name: where.name,
      ...(model.about || model.title ? { description: model.about ?? model.title } : {}),
      _meta: {
        acpChat: {
          label: where.label,
          ...(where.folder ? { folder: where.folder } : {}),
          ...(where.open ? { open: true } : {}),
        },
      },
    });
    groups.set(where.group, list);
  }
  if (groups.size === 1) return [...groups.values()][0]!;
  return [...groups].map(([name, options]) => ({ group: name, name, options }));
}

function configOptions(session: Session): unknown[] {
  if (!session.model) return [];
  const levels = efforts(session.model);
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: session.model.value,
      // why some computers' models aren't there
      ...(session.notes.length ? { description: session.notes.join(" · ") } : {}),
      options: modelValues(session),
    },
    ...(levels.length > 1
      ? [
          {
            id: "effort",
            name: "Effort",
            category: "thought_level",
            type: "select",
            currentValue: session.effort,
            options: levels.map((level) => ({
              value: level,
              name: EFFORT_NAMES[level] ?? level.charAt(0).toUpperCase() + level.slice(1),
            })),
          },
        ]
      : []),
  ];
}

type Block = {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  resource?: { text?: string };
};

async function prompt(session: Session, blocks: Block[]): Promise<{ stopReason: string }> {
  if (session.running) throw new RpcError(-32000, "still answering");
  const abort = new AbortController();
  session.running = abort;
  const question = userMessage(blocks);
  try {
    if (!session.model) {
      await discover(session);
      if (session.model)
        update(session, { sessionUpdate: "config_option_update", configOptions: configOptions(session) });
    }
    const model = session.model;
    if (!model)
      throw new RpcError(
        -32000,
        session.notes.length ? `${NO_SERVER} (${session.notes.join("; ")}.)` : NO_SERVER,
      );
    const before = JSON.stringify(configOptions(session));
    await details(model);
    // its thinking's settings, known once its run is there
    const after = configOptions(session);
    if (JSON.stringify(after) !== before)
      update(session, { sessionUpdate: "config_option_update", configOptions: after });
    const tools = await toolsOf(session);
    session.history.push(question);
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const reply = await complete(session, model, tools, abort.signal);
      if (reply.message) session.history.push(reply.message);
      if (abort.signal.aborted) return cancelled(session, question);
      if (reply.calls.length === 0)
        return { stopReason: reply.finish === "length" ? "max_tokens" : "end_turn" };
      for (const call of reply.calls) {
        const content = abort.signal.aborted
          ? "Cancelled by the user."
          : await runCall(session, model, tools, call, abort.signal);
        session.history.push({ role: "tool", tool_call_id: call.id, content });
      }
      if (abort.signal.aborted) return cancelled(session, question);
    }
    return { stopReason: "max_turn_requests" };
  } catch (error) {
    if (error instanceof CutOff && !abort.signal.aborted) {
      // what was said stays, as on the screen
      session.history.push(error.said);
      throw new RpcError(
        -32000,
        `${session.model?.server.label ?? "The server"} stopped answering midway (${error.message}). What it said is kept: say "Continue" to go on.`,
      );
    }
    // what this question added goes: the next one starts where the last answer ended
    forget(session, question);
    if (abort.signal.aborted) return { stopReason: "cancelled" };
    if (error instanceof Unreachable) {
      // the other computer went away (off, asleep): the list as it is now, the model there no longer chosen
      const gone = error.device;
      await discover(session);
      update(session, { sessionUpdate: "config_option_update", configOptions: configOptions(session) });
      throw new RpcError(
        -32000,
        `${gone} isn't answering (is it off?). ${session.model ? "Ask again: the chat goes on with a model still running." : NO_SERVER}`,
      );
    }
    throw error;
  } finally {
    session.running = null;
  }
}

/** Stopped: what was said is kept, unless nothing was (then the question goes too). */
function cancelled(session: Session, question: Message): { stopReason: string } {
  if (session.history.at(-1) === question) forget(session, question);
  return { stopReason: "cancelled" };
}

/** The question, and everything after it, out of the conversation. */
function forget(session: Session, question: Message): void {
  const at = session.history.indexOf(question);
  if (at >= 0) session.history.length = at;
}

/** The message's text and images; the images given to the model only if it reads them (`forModel`). */
function userMessage(blocks: Block[]): Message {
  const texts = blocks.flatMap((block) =>
    block.type === "text" && typeof block.text === "string"
      ? [block.text]
      : block.type === "resource" && typeof block.resource?.text === "string"
        ? [block.resource.text]
        : [],
  );
  const text = texts.join("\n\n");
  const images = blocks.filter((block) => block.type === "image" && block.data && block.mimeType);
  if (images.length === 0) return { role: "user", content: text };
  return {
    role: "user",
    content: [
      { type: "text", text },
      ...images.map((image) => ({
        type: "image_url" as const,
        image_url: { url: `data:${image.mimeType};base64,${image.data}` },
      })),
    ],
  };
}

/** The tool servers, started on the first question; one that fails is left out (and said in the log). */
function toolsOf(session: Session): Promise<Tools> {
  session.tools ??= (async () => {
    const clients = (
      await Promise.all(
        session.servers.map((server) =>
          connect(server).catch((error: Error) => {
            log(error.message);
            return null;
          }),
        ),
      )
    ).filter((client): client is McpClient => client !== null);
    const list: FunctionTool[] = [];
    const byName = new Map<string, { client: McpClient; tool: string }>();
    for (const client of clients) {
      for (const tool of client.tools) {
        const name = functionName(client.name, tool);
        if (byName.has(name)) continue;
        byName.set(name, { client, tool: tool.name });
        list.push({
          type: "function",
          function: {
            name,
            description: tool.description ?? "",
            parameters: tool.inputSchema ?? { type: "object", properties: {} },
          },
        });
      }
    }
    return { list, byName, clients, chars: JSON.stringify(list).length };
  })();
  return session.tools;
}

/** `<server>_<tool>`, as OpenAI's API takes names (letters, digits, _ and -, 64 at most). */
function functionName(server: string, tool: McpTool): string {
  return `${server}_${tool.name}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

type Reply = { message: Message | null; calls: ToolCall[]; finish: string };

/**
 * An answer cut off midway (the connection dropped: on a phone, often the system freezing the app once it's out
 * of sight), with what had been said: the chat keeps it, so "Continue" goes on from there.
 */
class CutOff extends Error {
  said: Message;
  constructor(said: Message, cause: unknown) {
    super((cause as Error).message, { cause });
    this.said = said;
  }
}

/** One request to the model, streamed to the client as it comes. */
async function complete(
  session: Session,
  model: LocalModel,
  tools: Tools,
  signal: AbortSignal,
): Promise<Reply> {
  for (let retried = false; ; retried = true) {
    const messages = fit(session, model, tools);
    let response: Response;
    try {
      response = await fetch(`${model.server.url}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(model.server.key ? { authorization: `Bearer ${model.server.key}` } : {}),
        },
        body: JSON.stringify({
          model: model.id,
          messages,
          ...(tools.list.length ? { tools: tools.list } : {}),
          stream: true,
          stream_options: { include_usage: true },
          ...thinkingSent(session, model),
        }),
        signal,
      });
    } catch (error) {
      if (signal.aborted) return { message: null, calls: [], finish: "cancelled" };
      if (model.server.device) throw new Unreachable(model.server.device, error);
      throw new Error(`${model.server.label} (${model.server.url}): ${(error as Error).message}`, {
        cause: error,
      });
    }
    if (response.ok) return read(response, session, model, tools, messages, signal);
    const failure = await serverError(response);
    if (failure.ctx && !retried) {
      // llama-server: too big for its context, which it names; trimmed for that, and asked once more
      log(`${model.value}: ${failure.message}; trimming to ${failure.ctx} tokens`);
      if (failure.tokens)
        session.ratio = Math.max(session.ratio, tokensPerChar(failure.tokens, messages, tools));
      model.ctx = failure.ctx;
      continue;
    }
    throw new Error(`${model.server.label}: ${failure.message}`);
  }
}

async function serverError(response: Response): Promise<{ message: string; ctx?: number; tokens?: number }> {
  const text = await response.text().catch(() => "");
  try {
    const body = JSON.parse(text) as {
      error?: { message?: string; type?: string; n_ctx?: number; n_prompt_tokens?: number } | string;
    };
    const error = typeof body.error === "string" ? { message: body.error } : body.error;
    if (error?.message) {
      return {
        message: error.message,
        ...(error.type === "exceed_context_size_error" && typeof error.n_ctx === "number"
          ? { ctx: error.n_ctx, ...(error.n_prompt_tokens ? { tokens: error.n_prompt_tokens } : {}) }
          : {}),
      };
    }
  } catch {
    // not JSON
  }
  return { message: `${response.status} ${response.statusText}${text ? `: ${text.slice(0, 300)}` : ""}` };
}

type Delta = {
  content?: unknown;
  reasoning_content?: unknown;
  reasoning?: unknown;
  tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
};
type Chunk = {
  choices?: { delta?: Delta; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  timings?: { cache_n?: number; prompt_n?: number };
  error?: { message?: string } | string;
};

async function read(
  response: Response,
  session: Session,
  model: LocalModel,
  tools: Tools,
  sent: Message[],
  signal: AbortSignal,
): Promise<Reply> {
  const messageId = randomUUID();
  let text = "";
  let thought = "";
  let finish = "";
  let usage: Chunk["usage"];
  let timings: Chunk["timings"];
  const pieces: { id: string; name: string; args: string }[] = [];
  try {
    for await (const data of events(response)) {
      if (data === "[DONE]") break;
      let chunk: Chunk;
      try {
        chunk = JSON.parse(data) as Chunk;
      } catch {
        continue;
      }
      if (chunk.error)
        throw new Error(typeof chunk.error === "string" ? chunk.error : (chunk.error.message ?? "failed"));
      if (chunk.usage) usage = chunk.usage;
      if (chunk.timings) timings = chunk.timings;
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? {};
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === "string" && reasoning) {
        thought += reasoning;
        update(session, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: reasoning } });
      }
      if (typeof delta.content === "string" && delta.content) {
        text += delta.content;
        update(session, {
          sessionUpdate: "agent_message_chunk",
          messageId,
          content: { type: "text", text: delta.content },
        });
      }
      for (const piece of delta.tool_calls ?? []) {
        const call = (pieces[piece.index ?? pieces.length] ??= { id: "", name: "", args: "" });
        if (piece.id) call.id = piece.id;
        if (piece.function?.name) call.name += piece.function.name;
        if (piece.function?.arguments) call.args += piece.function.arguments;
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
  } catch (error) {
    if (!signal.aborted) {
      if (text || thought)
        throw new CutOff(
          { role: "assistant", content: text, ...(thought ? { reasoning_content: thought } : {}) },
          error,
        );
      throw error;
    }
  }
  if (usage?.prompt_tokens) {
    session.ratio = tokensPerChar(usage.prompt_tokens, sent, tools);
    const cached = timings?.cache_n !== undefined ? ` (${timings.cache_n} of them from cache)` : "";
    log(`${model.value}: read ${usage.prompt_tokens} tokens${cached}, wrote ${usage.completion_tokens ?? 0}`);
  }
  // a call cut off by Stop isn't made
  const calls: ToolCall[] = signal.aborted
    ? []
    : pieces
        .filter((piece) => piece && piece.name)
        .map((piece) => ({
          id: piece.id || `call_${randomUUID().slice(0, 8)}`,
          type: "function",
          function: { name: piece.name, arguments: piece.args },
        }));
  if (!text && !thought && calls.length === 0) return { message: null, calls, finish };
  return {
    message: {
      role: "assistant",
      content: text || (calls.length ? null : ""),
      ...(thought ? { reasoning_content: thought } : {}),
      ...(calls.length ? { tool_calls: calls } : {}),
    },
    calls,
    finish,
  };
}

/** Runs one call the model made, and gives back what the model gets to read. */
async function runCall(
  session: Session,
  model: LocalModel,
  tools: Tools,
  call: ToolCall,
  signal: AbortSignal,
): Promise<string> {
  const title = call.function.name;
  const target = tools.byName.get(title);
  let args: Record<string, unknown> = {};
  let problem = "";
  try {
    const parsed: unknown = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      args = parsed as Record<string, unknown>;
    else problem = "its arguments must be a JSON object";
  } catch (error) {
    problem = `its arguments aren't valid JSON (${(error as Error).message})`;
  }
  if (!target)
    problem = `there is no tool named "${title}"; the tools are: ${[...tools.byName.keys()].join(", ") || "none"}`;
  update(session, {
    sessionUpdate: "tool_call",
    toolCallId: call.id,
    title,
    kind: "other",
    status: "pending",
    rawInput: problem ? { arguments: call.function.arguments } : args,
  });
  const done = (status: string, text: string) => {
    update(session, {
      sessionUpdate: "tool_call_update",
      toolCallId: call.id,
      status,
      content: [{ type: "content", content: { type: "text", text } }],
    });
    return text;
  };
  if (problem || !target)
    return done("failed", `Error: the call failed: ${problem}. Call it again, correctly.`);

  const asked = peer.request<{ outcome?: { outcome?: string; optionId?: string } }>(
    "session/request_permission",
    {
      sessionId: session.id,
      toolCall: { toolCallId: call.id, title, kind: "other", status: "pending", rawInput: args },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    },
  );
  const answer = await Promise.race([
    asked,
    new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true })),
  ]);
  if (!answer || signal.aborted) return done("failed", "Cancelled by the user.");
  if (answer.outcome?.outcome !== "selected" || answer.outcome.optionId !== "allow")
    return done("failed", "Error: the app didn't allow this call.");

  update(session, { sessionUpdate: "tool_call_update", toolCallId: call.id, status: "in_progress" });
  try {
    const result = await target.client.call(target.tool, args, signal);
    return done(result.error ? "failed" : "completed", cap(result.text, model, session));
  } catch (error) {
    return done("failed", signal.aborted ? "Cancelled by the user." : `Error: ${(error as Error).message}`);
  }
}

/** A tool's answer, cut to a third of the model's context at most. */
function cap(text: string, model: LocalModel, session: Session): string {
  const most = model.ctx ? Math.floor((model.ctx * 0.3) / session.ratio) : 400_000;
  return text.length <= most ? text : `${text.slice(0, most)}\n[… cut: the rest was too long to read]`;
}

/** The answer's room at the end of the context: what's left out of what's sent. */
function reserve(ctx: number): number {
  return Math.min(8192, Math.floor(ctx / 4));
}

/** The messages to send: the system prompt, then the conversation, its oldest turns dropped if it can't fit. */
function fit(session: Session, model: LocalModel, tools: Tools): Message[] {
  const all = () =>
    forModel(
      [
        ...(session.systemPrompt ? [{ role: "system" as const, content: session.systemPrompt }] : []),
        ...session.history,
      ],
      model,
    );
  if (!model.ctx) return all();
  const tokens = (messages: Message[]) => {
    const { chars, images } = size(messages);
    return (chars + tools.chars) * session.ratio + images * IMAGE_TOKENS;
  };
  const room = model.ctx - reserve(model.ctx);
  if (tokens(all()) <= room) return all();
  // whole turns, the oldest first, down to 60% of the context; the question being answered stays
  const target = model.ctx * 0.6;
  let dropped = 0;
  while (tokens(all()) > target) {
    const next = session.history.findIndex((message, index) => index > 0 && message.role === "user");
    if (next <= 0) break;
    session.history.splice(0, next);
    dropped++;
  }
  // still too big (this question's tools read a lot): the longest answers are cut
  while (tokens(all()) > room) {
    const longest = session.history
      .filter((message): message is Extract<Message, { role: "tool" }> => message.role === "tool")
      .sort((a, b) => b.content.length - a.content.length)[0];
    if (!longest || longest.content.length < 2000) break;
    longest.content = `${longest.content.slice(0, Math.floor(longest.content.length / 2))}\n[… cut: too long for the model's context]`;
  }
  if (dropped) log(`${model.value}: ${dropped} earliest turn(s) left out, to fit in ${model.ctx} tokens`);
  return all();
}

/** Images for a model that reads them; for one that doesn't, a word that there was one. */
function forModel(messages: Message[], model: LocalModel): Message[] {
  if (model.images) return messages;
  return messages.map((message) => {
    if (message.role !== "user" || typeof message.content === "string") return message;
    const images = message.content.filter((part) => part.type === "image_url").length;
    const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n");
    return {
      role: "user",
      content: `${text}\n\n[${images} image${images === 1 ? "" : "s"} attached, which this model can't see]`,
    };
  });
}

function size(messages: Message[]): { chars: number; images: number } {
  let chars = 0;
  let images = 0;
  for (const message of messages) {
    chars += 16; // the template's own tokens around each message
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === "text") chars += part.text.length;
        else images++;
      }
    } else chars += message.content?.length ?? 0;
    if (message.role === "assistant") {
      chars += message.reasoning_content?.length ?? 0;
      if (message.tool_calls) chars += JSON.stringify(message.tool_calls).length;
    }
  }
  return { chars, images };
}

function tokensPerChar(tokens: number, sent: Message[], tools: Tools): number {
  const { chars, images } = size(sent);
  return Math.max(0.05, (tokens - images * IMAGE_TOKENS) / Math.max(1, chars + tools.chars));
}
