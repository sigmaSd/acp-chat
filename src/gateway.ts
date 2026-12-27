// The gateway: the agents on this computer (Claude Code, Codex, opencode) served as an OpenAI-style chat API, so
// a chat client the user already has (Llama Chat) can talk to them as it talks to a model server, with its own
// tools. Its own server on port 9932, beside llamatop's gateway (9931), not part of it. Plan:
// docs/plans/gateway.md.
//
//   GET  /v1/models              one model per agent installed (`claude`, `codex`, `opencode`), and each
//                                agent's own models (`claude/sonnet`, `opencode/<provider>/<model>`), all
//                                ready, `meta.agent` the agent's id; a model's effort levels, least to most (the
//                                agent's own values, its "default" left out), where known and it has any, as
//                                `meta.efforts` (as llamatop lists its runs'); a model's `meta.title` and
//                                `meta.description` as the agent names it; the agent's own entry's
//                                `meta.model`, the model a session opens with, and that one's title and
//                                description
//   POST /v1/chat/completions    OpenAI's chat request, streamed (server-sent events) or not: the answer's text,
//                                the agent's thinking as `reasoning_content` (as llama-server sends it), and
//                                calls to the client's tools as `tool_calls`; `reasoning_effort` sets the
//                                model's effort (its thought_level option), one of the levels listed. While
//                                the agent uses a tool, streamed answers say so in a `status` field of the
//                                delta (the tool's title: "Read src/app.ts", or a client tool's name while the
//                                agent writes its arguments), "" once it's done: clients that don't know the
//                                field skip it
//   POST /v1/conversations/<id>/cancel   stops the turn of the conversation with that x-conversation id
//   GET  /health
//
// Sessions. A chat request carries the whole conversation; an agent keeps its own. So each request is matched
// to an agent session: by its `x-conversation` header when the client sends one, else by the user's typed
// messages (a hash of each) and the last answer. The session gets only what's new (everything after the last
// assistant message); a conversation the session didn't see (a rewind, an edited message, a chat from
// before) starts a new session with the conversation so far given as text. The request's system message is the
// session's instructions. `x-one-shot: 1` (a chat title, a rewrite) runs in a session closed at the end.
// Without `reasoning_effort`, a session keeps the effort it opened with (the agent's default).
//
// Models. Each agent is asked for its models and each one's efforts when it's added (at the start, or by
// `setAgents`): a session opened, each model set in turn, closed, nothing sent to a model. The lists are kept in
// the state file, and brought up to date by each session; /v1/models waits a little (15 s at most) for an agent
// being asked the first time, or whose saved lists are older than what's asked now (`onModels` says when they
// change).
// Sessions idle for 30 minutes are closed; a conversation with an id is picked up again later by the agent
// (ACP's session/resume) from the state file, which keeps each id's session.
//
// The client's tools. A request's `tools` become an MCP server the gateway serves to that session (on
// 127.0.0.1, another port, a token per session). When the agent calls one, the answer ends with
// `finish_reason: "tool_calls"` (calls within 100 ms go out together) while the agent waits; the next request's
// `tool` messages answer the calls by `tool_call_id`, and the turn goes on in that response. User messages after
// the results (what the user wrote meanwhile, a screenshot, what the client's own background work came to) are
// told to the agent in that same turn, as messages (`Session.steer`): it read the results and goes on. They
// don't stop it: only a Stop does (below). As part of a result they'd be a tool's words, which agents rightly
// don't obey. A call the client doesn't answer in time (`holdMs`) is answered "The user's device didn't answer";
// its result, when it comes later, goes before the next message as text, never run again. A user message that
// leaves a call without its result gave the call up: the calls are answered as stopped, the turn cancelled, then
// the message sent (so too with an agent that takes no message in a running turn).
//
// The providers' terms (the plan's section of that name): this serves the person signed in on this computer,
// from their own devices, through the unmodified agents signed in by their own flows. So: 127.0.0.1, and, when
// the user turns it on (`tailnet`), this computer's tailnet addresses for the user's own untagged devices only
// (`tailscale whois`); no key that could be handed on, no LAN, no internet. One turn at a time per agent (a
// second request waits its turn; a turn waiting for the client's tools gives its place up meanwhile, and takes
// it again for the results, so a chat the tool runs on the same agent isn't stuck behind it), no retries, and
// no credential read, stored or passed on (an Authorization header is ignored). A request whose Host isn't the
// address it came to, or that carries an Origin (a web page), is refused, and bodies are JSON only, as
// llamatop's gateway does.
//
// Stop: a client that goes away mid-answer (Stop, a dropped connection) cancels the turn (session/cancel); the
// session goes on with the next message. A turn that ended its answer with tool calls has no response to drop:
// `POST /v1/conversations/<id>/cancel` stops it (and so does the conversation's next request that leaves
// its calls without results). While an answer waits its turn, starts its agent or thinks without output, a comment every
// 15 s keeps the client's read timeout from firing. A turn past `turnLimitMs` is stopped.

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, isAbsolute } from "node:path";
import {
  Agent,
  toolsOnly,
  type AgentSpec,
  type ChatEvent,
  type Image,
  type Session,
  type SessionExtras,
  type SessionOption,
} from "./agent.ts";
import {
  cliTailscale,
  Peers,
  self as tailnetSelf,
  tailnetHosts,
  type TailscaleRunner,
} from "@sigmasd/tailnet";

export type GatewayOptions = {
  /** The agents served (src/agents.ts: claude(), codex(), opencode()); those not installed aren't listed. */
  agents: AgentSpec[];
  /** The agents' working folder: an empty one (an agent resumes a session only from the folder it began in). */
  cwd: string;
  /** The port, on 127.0.0.1 and the tailnet addresses: 9932 by default; 0 for any free one. */
  port?: number;
  /**
   * The user's own devices over Tailscale, off by default (127.0.0.1 only): true to listen there too, or how to
   * run the `tailscale` command (tests pass a fake). Without Tailscale running, it's tried again every minute.
   * `setTailnet` turns it on and off later.
   */
  tailnet?: TailscaleRunner | boolean;
  /** A JSON file for what outlives the process: each conversation id's session, each agent's models. */
  state?: string;
  /** The agents' stderr, and what the gateway does. */
  log?: (line: string) => void;
  /** A session unused this long is closed (30 minutes). */
  idleMs?: number;
  /** A comment this often while an answer has nothing to send (15 s). */
  keepAliveMs?: number;
  /** A turn running this long is stopped (30 minutes). */
  turnLimitMs?: number;
  /** Sessions kept open at most (20); past it, the least recently used is closed. */
  maxSessions?: number;
  /**
   * How long a call to the client's tools waits for its result, by agent id: a little less than the agent's own
   * limit, as tools/hold.ts measured it (2026-12-15: Codex 300 s; Claude 60 s, raised to 6 minutes here with
   * its MCP_TOOL_TIMEOUT; opencode over 6 minutes), else 5 minutes. `default` for any agent.
   */
  holdMs?: Record<string, number>;
  /** How long an agent may take to start (ACP's initialize): 60 s. */
  startLimitMs?: number;
  /** How long opening a session may take (session/new, session/resume): 2 minutes. */
  openLimitMs?: number;
  /** Ask each agent for its models and their efforts when it's added (true): see the header. */
  listModels?: boolean;
  /** Called when what /v1/models lists has changed (an agent asked, a session's models): to list them again. */
  onModels?: () => void;
};

export type Gateway = {
  /** The port it listens on (the one asked for, or the one given for 0). */
  port: number;
  /** Whether it's shared with the user's own devices over Tailscale, and where. */
  tailnet(): TailnetStatus;
  /**
   * Shares it with the user's own devices over Tailscale (true, or how to run `tailscale`), or stops (false):
   * the tailnet listeners only, the agents and their sessions go on. Resolves once it's listening there, or
   * has failed (then it's tried again every minute, `error` saying why).
   */
  setTailnet(on: boolean | TailscaleRunner): Promise<TailnetStatus>;
  /**
   * Stops the turn of the conversation with this id (x-conversation): its waiting tool calls are answered as
   * stopped and the agent cancels. Resolves once the turn is over: true, or false when it had none running.
   */
  cancel(conversation: string): Promise<boolean>;
  /**
   * The agents served from now on (an app gives gatewayAgents() again once the adapters are installed): those
   * new or changed are listed, those gone aren't (their sessions end when idle). Resolves once the new ones
   * have said their models and efforts (or failed to).
   */
  setAgents(agents: AgentSpec[]): Promise<void>;
  /** Stops listening, ends the turns under way and stops the agents; resolves once their processes are gone. */
  close(): Promise<void>;
};

export type TailnetStatus = {
  /** Sharing is on (it may not be listening yet). */
  on: boolean;
  /** Listening there: this computer's tailnet name, then its addresses; empty while not. */
  addresses: string[];
  /** On but not listening: why (Tailscale not running…); it's tried again every minute. */
  error?: string;
};

const PORT = 9932;
const HOSTS = ["127.0.0.1", "localhost", "[::1]"];
/** Images and long chats, base64: big, but not unbounded. */
const BODY_LIMIT = 64 << 20;
/** How long a stopped turn may take to end before its session is given up. */
const STOP_WAIT_MS = 15_000;
/** Calls the agent makes this close together go out in one response. */
const BATCH_MS = 100;
/** How long opening a session may take, by default. */
const OPEN_LIMIT_MS = 2 * 60_000;
/** How long a prompt waits for the agent to list the client's tools again, told they changed. */
const RELIST_WAIT_MS = 2000;
/** How long /v1/models waits for agents being asked for their models. */
const LIST_WAIT_MS = 15_000;
const HOLD_MS: Record<string, number> = { default: 5 * 60_000, codex: 290_000 };
/** Claude's wait for an MCP tool (60 s by default): past the hold, so the gateway's answer comes first. */
const CLAUDE_TOOL_TIMEOUT_MS = 6 * 60_000;
/** Claude waiting for the client's tools as long as the gateway holds them (MCP_TOOL_TIMEOUT). */
function claudeWaiting(spec: AgentSpec): AgentSpec {
  return {
    ...spec,
    prepare: (setup) => {
      const prepared = spec.prepare(setup);
      return { ...prepared, env: { ...prepared.env, MCP_TOOL_TIMEOUT: String(CLAUDE_TOOL_TIMEOUT_MS) } };
    },
  };
}

/** Without a system message: the instructions a session gets. */
const DEFAULT_INSTRUCTIONS = "You are a helpful assistant, chatting with the user.";
/** How long the agent may take to say it has the results it was given, before it's told what the user wrote. */
const SETTLE_MS = 1000;

/** In a replay, each message at most, each tool result (characters), and the images kept. */
const REPLAY_MESSAGE = 20_000;
const REPLAY_TOOL = 2_000;
const REPLAY_IMAGES = 8;
/** Conversation ids kept in the state file at most. */
const SAVED_MAX = 500;
/** What's asked of an agent's models: 2 brought their titles and the model sessions open with. */
const MODELS_VERSION = 2;
/** The client's tools' server, as the agent sees it (mcp__device__<tool>). */
const SERVER = "device";
const MCP_PROTOCOL = "2025-06-18";

export class GatewayError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A tool result's content, as MCP gives it to the agent. */
type McpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** A message of the request, as read. `hash`: of its own content, to match it to what a session saw. */
type Message = {
  role: string;
  text: string;
  images: Image[];
  hash: string;
  /** A tool message's call, and its result for the agent. */
  callId?: string;
  result?: McpContent[];
};

/** A chat request, read. */
type Parsed = {
  /** The instructions: the system (and developer) messages. */
  system: string;
  /** What the session should have seen already: everything up to the last assistant message. */
  prior: Message[];
  /** What's new: the messages after it (tool results, the user's next message). */
  input: Message[];
  /** The client's tools (OpenAI's functions): none when it sent none, or `[]`. */
  tools: Tool[];
};

type Tool = { name: string; description: string; parameters: Record<string, unknown> };

/** A call to the client's tools, waiting for its result. */
type Call = {
  id: string;
  name: string;
  arguments: string;
  answer: (content: McpContent[], error: boolean) => void;
};

/** An agent's turn: it runs on its own, and the HTTP responses read it, one after another across tool calls. */
/** A session's endpoint of the client's tools: registered before the session opens, the conversation after. */
type Endpoint = {
  token: string;
  tools: Tool[];
  conversation?: Conversation;
  /** The agent's open GET streams, for notifications/tools/list_changed. */
  streams: Set<ServerResponse>;
  /** Told the tools changed: called when the agent lists them again. */
  relisted?: () => void;
};

type Turn = {
  events: ChatEvent[];
  /** Calls not sent to the client yet. */
  ready: Call[];
  /** Calls without a result, sent or not. */
  held: Map<string, Call>;
  /** The agent's tool calls that are over, as it says: it has their results. */
  settled: number;
  /** User messages the agent is still to be told in this turn: once no call waits. */
  untold: Message[];
  ended: boolean;
  failure: Error | null;
  stopping: boolean;
  overLimit: boolean;
  waiters: Set<() => void>;
  /** Resolves when the agent's turn is over. */
  finished: Promise<void>;
  /** Starts the countdown after which a turn that doesn't stop is given up. */
  giveUp: () => void;
  /** Frees its agent's line: set while the turn has its place, null while it waits for the client's tools. */
  hold: (() => void) | null;
  /** Taking its place in the line again (for tool results, or a call's timeout). */
  resuming: Promise<void> | null;
  /** Resolves when the turn is stopped. */
  stopped: Promise<void>;
  markStopped: () => void;
};

type Conversation = {
  /** The client's id (x-conversation), or null: matched by its messages. */
  id: string | null;
  /** Its tool endpoint's path, and the token the agent sends there. */
  key: string;
  token: string;
  spec: AgentSpec;
  agent: Agent;
  session: Session;
  /** A hash of the instructions it was opened with. */
  system: string;
  /** The user's typed messages it has seen, as hashes, in order. */
  typed: string[];
  /** A hash of the last response's text, as sent: a client without an id must show the same. */
  answered: string;
  used: number;
  /** The client's tools it serves (the latest request's), and whether it was opened with the tool server. */
  tools: Tool[];
  serving: boolean;
  turn: Turn | null;
  /** An HTTP response is reading its turn. */
  reading: boolean;
  /** Calls that timed out, by id: their tool's name (a late result is said as text, not run again). */
  late: Map<string, string>;
  /** Said before the next message: late results. */
  notes: string[];
  /** Closed after its turn (x-one-shot). */
  oneShot: boolean;
  /** The effort it opened with (the agent's default): what a request without `reasoning_effort` gets. */
  effort: string | undefined;
};

type Runner = {
  agent: Promise<Agent> | null;
  /** The turns, one after the other: each waits for the one before. */
  line: Line;
  /** Requests in line or turns running. */
  waiting: number;
  /** Sessions being closed: the agent stops after them. */
  closing: Set<Promise<void>>;
};

type Saved = {
  conversations: Record<
    string,
    { agent: string; session: string; system: string; typed: string[]; used: number }
  >;
  models: Record<string, string[]>;
  /** Each agent's efforts by model ("": the model a session opens with); [] when it has none. */
  levels: Record<string, Record<string, string[]>>;
  /** Each agent's models' names and descriptions, where it gives them. */
  about: Record<string, Record<string, ModelAbout>>;
  /** The model each agent's sessions open with. */
  opens: Record<string, string>;
  /** Each agent's lists, as of which version of what's asked (MODELS_VERSION): older ones are asked again. */
  asked: Record<string, number>;
};

/** What an agent says of one of its models: its name ("Sonnet"), a description. */
type ModelAbout = { title?: string; description?: string };

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export async function gateway(options: GatewayOptions): Promise<Gateway> {
  const log = options.log ?? (() => {});
  const idleMs = options.idleMs ?? 30 * 60_000;
  const keepAliveMs = options.keepAliveMs ?? 15_000;
  const turnLimitMs = options.turnLimitMs ?? 30 * 60_000;
  const maxSessions = options.maxSessions ?? 20;
  const holds = { ...HOLD_MS, ...options.holdMs };
  const openLimitMs = options.openLimitMs ?? OPEN_LIMIT_MS;
  // findBin gives back the bare name when it found nothing
  let installed = options.agents.filter((spec) => isAbsolute(spec.command));
  const listModels = options.listModels ?? true;
  /** Agents being asked for their models and efforts, with none known before, by id: /v1/models waits. */
  const listing = new Map<string, Promise<void>>();
  /** Agents being asked: `close` waits for them. */
  const asking = new Set<Promise<void>>();
  const runners = new Map<string, Runner>();
  const conversations = new Set<Conversation>();
  /**
   * The tool endpoints, by key: registered before the session opens (Claude connects to its tool servers
   * during session/new), their conversation once it has one.
   */
  const endpoints = new Map<string, Endpoint>();
  const saved = load(options.state);
  const servers: Server[] = [];
  /** Agents being stopped (no session left): `close` waits for them too. */
  const stopping = new Set<Promise<void>>();
  let closed = false;

  function save(): void {
    if (!options.state) return;
    const entries = Object.entries(saved.conversations).sort(([, a], [, b]) => b.used - a.used);
    saved.conversations = Object.fromEntries(entries.slice(0, SAVED_MAX));
    try {
      mkdirSync(dirname(options.state), { recursive: true });
      const next = `${options.state}.${process.pid}`;
      writeFileSync(next, JSON.stringify(saved));
      renameSync(next, options.state);
    } catch (error) {
      log(`gateway: can't save ${options.state}: ${(error as Error).message}`);
    }
  }

  /** What /v1/models lists changed: saved, and the app told. */
  function modelsChanged(): void {
    save();
    try {
      options.onModels?.();
    } catch (error) {
      log(`gateway: onModels: ${(error as Error).message}`);
    }
  }

  function runnerFor(spec: AgentSpec): Runner {
    let runner = runners.get(spec.id);
    if (!runner) {
      runner = { agent: null, line: new Line(), waiting: 0, closing: new Set() };
      runners.set(spec.id, runner);
    }
    return runner;
  }

  /** Only calls to the session's own tools of the client: anything else the agent asks for is refused. */
  function allowed(ask: { title: string; sessionId?: string }): boolean {
    const conversation = [...conversations].find((candidate) => candidate.session.id === ask.sessionId);
    if (!conversation?.serving) return false;
    const names = conversation.tools.map((tool) => tool.name);
    return toolsOnly({ instructions: "", toolServers: [{ name: SERVER, command: "", tools: names }] })(ask);
  }

  /** The agent for a spec, started if it isn't running (first use, or it died). */
  async function agentFor(spec: AgentSpec): Promise<Agent> {
    if (closed) throw new GatewayError(503, "the gateway is stopping");
    const runner = runnerFor(spec);
    if (runner.agent) {
      const agent = await runner.agent.catch(() => null);
      if (agent?.running) return agent;
    }
    const starting = Agent.start(spec.id === "claude" ? claudeWaiting(spec) : spec, {
      cwd: options.cwd,
      // the tool server's name, for an agent that allows tools per process (opencode: device_*); each session
      // gets its own server, with its own tools
      setup: {
        instructions: DEFAULT_INSTRUCTIONS,
        toolServers: [{ name: SERVER, url: "http://127.0.0.1/", tools: ["*"] }],
      },
      policy: allowed,
      log,
      ...(options.startLimitMs ? { startLimitMs: options.startLimitMs } : {}),
    });
    runner.agent = starting;
    starting.catch(() => {
      if (runner.agent === starting) runner.agent = null; // tried again next time
    });
    return starting;
  }

  /** Stops an agent with no session left and nothing waiting for it. */
  function settle(spec: AgentSpec): void {
    const runner = runners.get(spec.id);
    if (!runner?.agent || runner.waiting > 0) return;
    if ([...conversations].some((conversation) => conversation.spec.id === spec.id)) return;
    const starting = runner.agent;
    runner.agent = null;
    const closing = [...runner.closing];
    const done = starting.then(
      async (agent) => {
        await Promise.allSettled(closing);
        log(`gateway: ${spec.label} has no session left: stopped`);
        await agent.close();
      },
      () => {},
    );
    stopping.add(done);
    void done.then(() => stopping.delete(done));
  }

  const busy = (conversation: Conversation) => conversation.turn !== null || conversation.reading;

  /** Forgets a conversation here (its session is closed by `drop`, or already lost). */
  function forget(conversation: Conversation): void {
    conversations.delete(conversation);
    const endpoint = endpoints.get(conversation.key);
    if (endpoint?.conversation !== conversation) return;
    endpoints.delete(conversation.key);
    for (const stream of endpoint.streams) stream.end();
  }

  /**
   * A request's tools for a session that has the client's tool server: when they changed, the agent is told
   * (notifications/tools/list_changed, on the streams it opened) and lists them again.
   */
  async function setTools(conversation: Conversation, tools: Tool[]): Promise<void> {
    const shape = (list: Tool[]) => JSON.stringify(list);
    if (shape(conversation.tools) === shape(tools)) return;
    conversation.tools = tools;
    const endpoint = endpoints.get(conversation.key);
    const streams = endpoint?.streams ?? new Set();
    // the next prompt waits for the agent's new list (Claude takes the tools a turn has when it starts)
    const relisted =
      endpoint && streams.size > 0
        ? new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              if (endpoint.relisted === done) endpoint.relisted = undefined;
              resolve();
            };
            const timer = setTimeout(done, RELIST_WAIT_MS);
            endpoint.relisted = done;
          })
        : Promise.resolve();
    for (const stream of streams) {
      stream.write(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`,
      );
    }
    log(
      `gateway: ${conversation.spec.label}: the client's tools changed (${streams.size > 0 ? "told" : "not listening: from its next listing"})`,
    );
    await relisted;
  }

  function drop(conversation: Conversation): void {
    if (!conversations.has(conversation)) return;
    forget(conversation);
    const { closing } = runnerFor(conversation.spec);
    const closed = conversation.agent.closeSession(conversation.session).catch((error: Error) => {
      log(`gateway: ${conversation.spec.label}: closing a session: ${error.message}`);
    });
    closing.add(closed);
    void closed.then(() => closing.delete(closed));
  }

  /**
   * How many of the request's new typed messages the conversation saw already (a message stopped before any
   * answer, which Llama Chat sends again with the next, its empty answer left out), or null when it didn't see
   * exactly what came before them. `waiting`: a turn waiting for tool results, which a request goes on with.
   */
  function seen(
    conversation: Conversation,
    spec: AgentSpec,
    parsed: Parsed,
    waiting: boolean,
  ): number | null {
    const typed = typedOf(parsed.prior);
    const fresh = typedOf(parsed.input);
    if (
      conversation.spec.id !== spec.id ||
      conversation.system !== hash(parsed.system) ||
      conversation.oneShot ||
      !conversation.agent.running ||
      conversation.reading ||
      (conversation.turn !== null) !== waiting ||
      !sameList(conversation.typed.slice(0, typed.length), typed)
    )
      return null;
    const extra = conversation.typed.slice(typed.length);
    // something new must be left to send, unless the request answers a waiting turn's calls
    const room = waiting ? fresh.length + 1 : Math.max(fresh.length, 1);
    if (extra.length >= room || !sameList(extra, fresh.slice(0, extra.length))) return null;
    return extra.length;
  }

  /** The conversation this request goes on with (see `seen`), if one fits. */
  function pick(
    spec: AgentSpec,
    parsed: Parsed,
    id: string | null,
    waiting: boolean,
  ): { conversation: Conversation; seen: number } | null {
    if (id !== null) {
      const known = [...conversations].find((conversation) => conversation.id === id);
      const count = known ? seen(known, spec, parsed, waiting) : null;
      if (known && count !== null) return { conversation: known, seen: count };
      // a rewind, an edit, another agent: a new session (with the chat so far)
      if (known && !waiting && !busy(known)) drop(known);
      return null;
    }
    // Without an id, two chats begun alike are told apart by the answer each got: the request's last one,
    // or none when the session's last answer was stopped empty (and left out).
    const answered = parsed.prior.findLast((message) => message.role === "assistant")?.hash;
    const typed = typedOf(parsed.prior);
    let best: { conversation: Conversation; seen: number } | null = null;
    for (const conversation of conversations) {
      if (conversation.id !== null || (best && conversation.used < best.conversation.used)) continue;
      const count = seen(conversation, spec, parsed, waiting);
      if (count === null) continue;
      const fits =
        count === 0
          ? typed.length > 0 && conversation.answered === answered
          : conversation.answered === answerHash("");
      if (fits) best = { conversation, seen: count };
    }
    return best;
  }

  /** A session for a request no open session fits: resumed by its id when the agent still has it, else new. */
  async function open(
    spec: AgentSpec,
    agent: Agent,
    parsed: Parsed,
    id: string | null,
    oneShot: boolean,
  ): Promise<{ conversation: Conversation; replayed: boolean }> {
    const system = hash(parsed.system);
    const key = randomUUID();
    const token = randomBytes(24).toString("base64url");
    const tools = parsed.tools;
    const extras = {
      instructions: parsed.system,
      toolServers:
        tools.length > 0
          ? [
              {
                name: SERVER,
                url: `http://127.0.0.1:${toolPort}/mcp/${key}`,
                headers: { authorization: `Bearer ${token}` },
                tools: tools.map((tool) => tool.name),
              },
            ]
          : [],
    };
    const make = (session: Session): Conversation => ({
      id,
      key,
      token,
      spec,
      agent,
      session,
      system,
      typed: [],
      answered: "",
      used: Date.now(),
      tools,
      serving: tools.length > 0,
      turn: null,
      reading: false,
      late: new Map(),
      notes: [],
      oneShot,
      effort: effortOf(session.options)?.current,
    });
    const endpoint: Endpoint = { token, tools, streams: new Set() };
    if (tools.length > 0) endpoints.set(key, endpoint);
    const opened = (session: Session, replayed: boolean) => {
      const conversation = make(session);
      endpoint.conversation = conversation;
      return { conversation, replayed };
    };
    try {
      return await openSession(spec, agent, parsed, id, extras, opened);
    } catch (failure) {
      endpoints.delete(key);
      throw failure;
    }
  }

  async function openSession(
    spec: AgentSpec,
    agent: Agent,
    parsed: Parsed,
    id: string | null,
    extras: SessionExtras,
    opened: (session: Session, replayed: boolean) => { conversation: Conversation; replayed: boolean },
  ): Promise<{ conversation: Conversation; replayed: boolean }> {
    const system = hash(parsed.system);
    const before = id !== null ? saved.conversations[id] : undefined;
    if (
      before &&
      before.agent === spec.id &&
      before.system === system &&
      sameList(before.typed, typedOf(parsed.prior))
    ) {
      try {
        const session = await agent.resumeSession(before.session, extras);
        log(`gateway: ${spec.label}: conversation ${id} resumed`);
        return opened(session, false);
      } catch (error) {
        log(`gateway: ${spec.label}: can't resume ${id}, replaying it: ${(error as Error).message}`);
      }
    }
    const session = await agent.newSession(extras);
    return opened(session, parsed.prior.length > 0);
  }

  /** Closes sessions idle past `idleMs`, then the least recently used past `maxSessions`. */
  function prune(): void {
    const now = Date.now();
    for (const conversation of conversations) {
      if (!busy(conversation) && now - conversation.used > idleMs) drop(conversation);
    }
    const idle = [...conversations].filter((conversation) => !busy(conversation));
    idle.sort((a, b) => a.used - b.used);
    while (conversations.size > maxSessions && idle.length > 0) drop(idle.shift()!);
    for (const spec of installed) settle(spec);
  }
  const sweep = setInterval(prune, Math.min(idleMs, 60_000));
  sweep.unref();

  /**
   * What a session's options say of its agent's models: the list, and the efforts of the one it's on (also as
   * the agent's default, `opened`). True when that's news (then the caller saves).
   */
  function learn(spec: AgentSpec, options: SessionOption[], opened: boolean): boolean {
    const option = options.find((candidate) => candidate.category === "model");
    const efforts = (effortOf(options)?.values ?? []).map((value) => value.value);
    const levels = (saved.levels[spec.id] ??= {});
    let news = false;
    const keep = (model: string) => {
      if (sameList(levels[model] ?? ["?"], efforts)) return;
      levels[model] = efforts;
      news = true;
    };
    if (option) {
      const values = option.values.map((value) => value.value);
      if (!sameList(saved.models[spec.id] ?? [], values)) {
        saved.models[spec.id] = values;
        news = true;
      }
      if (option.current) keep(option.current);
      const about: Record<string, ModelAbout> = {};
      for (const { value, name, description } of option.values) {
        const said: ModelAbout = {
          // a name that's only the value again (the agent gave none) isn't a title
          ...(name && name !== value ? { title: name } : {}),
          ...(description ? { description } : {}),
        };
        if (said.title || said.description) about[value] = said;
      }
      if (JSON.stringify(saved.about[spec.id] ?? {}) !== JSON.stringify(about)) {
        saved.about[spec.id] = about;
        news = true;
      }
      if (opened && option.current && saved.opens[spec.id] !== option.current) {
        saved.opens[spec.id] = option.current;
        news = true;
      }
    }
    if (opened) keep("");
    return news;
  }

  /** The model asked for (`claude/sonnet`'s "sonnet"), set on the session if it's another. */
  async function useModel(conversation: Conversation, model: string | undefined): Promise<void> {
    const { spec, session } = conversation;
    if (learn(spec, session.options, false)) modelsChanged();
    const option = session.options.find((candidate) => candidate.category === "model");
    if (model === undefined || option?.current === model) return;
    if (!option || !option.values.some((value) => value.value === model))
      throw new GatewayError(404, `${spec.label} has no model "${model}"`);
    await session.setOption(option.id, model);
    if (learn(spec, session.options, false)) modelsChanged();
  }

  /** The effort asked for (`reasoning_effort`), or the one the session opened with, set if it's another. */
  async function useEffort(conversation: Conversation, effort: string | undefined): Promise<void> {
    const { spec, session } = conversation;
    const option = effortOf(session.options);
    const wanted = effort ?? conversation.effort;
    if (wanted === undefined || option?.current === wanted) return;
    const values = option?.values.map((value) => value.value) ?? [];
    if (!values.includes(wanted)) {
      // the default, not offered by the model the session is on now: left as it is
      if (effort === undefined) return;
      const model = session.options.find((candidate) => candidate.category === "model")?.current;
      throw new GatewayError(400, refusedEffort(spec, model, effort, values));
    }
    await session.setOption(option!.id, wanted);
  }

  /**
   * Asks an agent for its models and their efforts: a session opened, each model set in turn, closed; nothing
   * sent to a model. Resolves once it's done (or failed).
   */
  function ask(spec: AgentSpec): Promise<void> {
    const runner = runnerFor(spec);
    runner.waiting++;
    let news = false;
    const done: Promise<void> = (async () => {
      const agent = await agentFor(spec);
      // no tool server: the session is never prompted
      const opening = agent.newSession({ toolServers: [] });
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no session in ${duration(openLimitMs)}`)), openLimitMs);
      });
      const session = await Promise.race([opening, late])
        .catch((failure: unknown) => {
          // opened late: closed
          void opening.then(
            (opened) => agent.closeSession(opened).catch(() => {}),
            () => {},
          );
          throw failure;
        })
        .finally(() => clearTimeout(timer));
      const model = () => session.options.find((candidate) => candidate.category === "model");
      try {
        news = learn(spec, session.options, true) || news;
        let failed = 0;
        for (const { value } of model()?.values ?? []) {
          if (closed || !agent.running) break;
          // the list as it is now (opencode's changes as models are set)
          const option = model();
          if (!option?.values.some((candidate) => candidate.value === value)) continue;
          try {
            if (option.current !== value) await session.setOption(option.id, value);
            news = learn(spec, session.options, false) || news;
          } catch (error) {
            if (failed++ === 0)
              log(`gateway: ${spec.label}: no efforts for ${value}: ${(error as Error).message}`);
          }
        }
        log(`gateway: ${spec.label}: ${model()?.values.length ?? 0} models listed, with their efforts`);
        if (!closed) {
          news ||= saved.asked[spec.id] !== MODELS_VERSION;
          saved.asked[spec.id] = MODELS_VERSION;
        }
      } finally {
        save();
        await agent.closeSession(session).catch(() => {});
      }
    })()
      .catch((error: Error) => {
        if (!closed) log(`gateway: ${spec.label}: couldn't list its models: ${error.message}`);
      })
      .finally(() => {
        if (listing.get(spec.id) === done) listing.delete(spec.id);
        asking.delete(done);
        runner.waiting--;
        settle(spec);
        if (news && !closed) modelsChanged();
      });
    // never asked, or asked for less than now (titles): /v1/models waits for it
    if (saved.asked[spec.id] !== MODELS_VERSION) listing.set(spec.id, done);
    asking.add(done);
    return done;
  }

  /** The agents served from now on: those new or changed asked for their models. */
  function setAgents(agents: AgentSpec[]): Promise<void> {
    if (closed) return Promise.resolve();
    const before = new Map(installed.map((spec) => [spec.id, spec]));
    installed = agents.filter((spec) => isAbsolute(spec.command));
    const changed = installed.filter((spec) => {
      const old = before.get(spec.id);
      return !old || old.command !== spec.command || !sameList(old.args ?? [], spec.args ?? []);
    });
    for (const spec of changed) {
      if (before.has(spec.id)) log(`gateway: ${spec.label} changed: ${spec.command}`);
      else log(`gateway: ${spec.label} added`);
    }
    if (!listModels) return Promise.resolve();
    return Promise.all(changed.map(ask)).then(() => {});
  }

  function notify(turn: Turn): void {
    for (const wake of turn.waiters) wake();
    turn.waiters.clear();
  }

  /**
   * A turn waiting for the client's tools takes its place in its agent's line again (for the results, or to go
   * on past a call that timed out): while it waited, the agent's other conversations had their turns.
   */
  function resume(conversation: Conversation, turn: Turn): Promise<void> {
    if (turn.hold || turn.ended) return Promise.resolve();
    turn.resuming ??= runnerFor(conversation.spec)
      .line.acquire()
      .then((release) => {
        turn.resuming = null;
        if (turn.ended) release!();
        else turn.hold = release;
      });
    return turn.resuming;
  }

  /** Stops a turn: its waiting calls answered as stopped, the agent asked to cancel. */
  function stopTurn(conversation: Conversation, turn: Turn, why: string): void {
    if (turn.stopping || turn.ended) return;
    turn.stopping = true;
    turn.markStopped();
    for (const call of turn.held.values()) call.answer([{ type: "text", text: why }], true);
    turn.held.clear();
    turn.ready.length = 0;
    conversation.session.cancel();
    turn.giveUp();
  }

  /** Starts the agent's turn on its own; `release` frees the agent's line when it's over. */
  function startTurn(conversation: Conversation, text: string, images: Image[], release: () => void): Turn {
    let giveUp: () => void = () => {};
    const gaveUp = new Promise<"gave up">((resolve) => {
      giveUp = () => setTimeout(() => resolve("gave up"), STOP_WAIT_MS).unref();
    });
    let markStopped: () => void = () => {};
    const stopped = new Promise<void>((resolve) => (markStopped = resolve));
    const turn: Turn = {
      events: [],
      ready: [],
      held: new Map(),
      settled: 0,
      untold: [],
      ended: false,
      failure: null,
      stopping: false,
      overLimit: false,
      waiters: new Set(),
      finished: Promise.resolve(),
      giveUp,
      hold: release,
      resuming: null,
      stopped,
      markStopped,
    };
    conversation.turn = turn;
    conversation.used = Date.now();
    runnerFor(conversation.spec).waiting++;
    const limit = setTimeout(() => {
      turn.overLimit = true;
      stopTurn(conversation, turn, "The answer took too long: stopped.");
    }, turnLimitMs);
    limit.unref();
    const { spec } = conversation;
    turn.finished = (async () => {
      const events = conversation.session.prompt(text, images)[Symbol.asyncIterator]();
      try {
        for (;;) {
          const next = await Promise.race([events.next(), gaveUp]);
          if (next === "gave up") {
            // the agent didn't confirm the stop: this session is lost, the next message starts another
            log(`gateway: ${spec.label} didn't stop a turn: its session is given up`);
            void events.return(undefined);
            forget(conversation);
            conversation.agent.forget(conversation.session);
            break;
          }
          if (next.done) break;
          if (next.value.type === "end") log(`gateway: ${spec.label}: turn over (${next.value.stopReason})`);
          if (next.value.type === "tool" && /^(completed|failed)$/.test(next.value.status)) turn.settled++;
          turn.events.push(next.value);
          notify(turn);
        }
      } catch (error) {
        // the agent died, or the session failed: the next message starts afresh
        turn.failure = error as Error;
        forget(conversation);
      } finally {
        clearTimeout(limit);
        for (const call of turn.held.values()) call.answer([{ type: "text", text: "The turn ended." }], true);
        turn.held.clear();
        turn.ended = true;
        keep(conversation, turn.untold.splice(0));
        conversation.turn = null;
        conversation.used = Date.now();
        if (conversation.id !== null && conversations.has(conversation)) {
          saved.conversations[conversation.id] = {
            agent: spec.id,
            session: conversation.session.id,
            system: conversation.system,
            typed: conversation.typed,
            used: conversation.used,
          };
          save();
        }
        turn.hold?.();
        turn.hold = null;
        runnerFor(spec).waiting--;
        notify(turn);
        if (conversation.oneShot && !conversation.reading) drop(conversation);
        prune();
      }
    })();
    return turn;
  }

  /**
   * An HTTP response reads the turn: its events as they come, until the turn ends or calls the client's tools
   * (then the response ends with them, and the turn waits). A client that goes away mid-answer stops the turn.
   */
  async function read(
    conversation: Conversation,
    turn: Turn,
    answer: Answer,
    signal: AbortSignal,
  ): Promise<void> {
    conversation.reading = true;
    const flush = () => {
      for (const event of turn.events.splice(0)) answer.event(event);
    };
    const onAbort = () => stopTurn(conversation, turn, "The user stopped this.");
    signal.addEventListener("abort", onAbort, { once: true });
    const aborted = new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    try {
      for (;;) {
        flush();
        if (signal.aborted) return;
        if (turn.ready.length > 0 && !turn.stopping) {
          // calls close together go out together; the text before them first
          await Promise.race([new Promise((resolve) => setTimeout(resolve, BATCH_MS)), aborted]);
          if (signal.aborted) return;
          flush();
          // the agent waits for the client: its line is free meanwhile (a chat the tool runs, another chat)
          turn.hold?.();
          turn.hold = null;
          answer.toolCalls(turn.ready.splice(0));
          return;
        }
        if (turn.ended) {
          if (turn.failure) throw turn.failure;
          if (turn.overLimit)
            answer.fail(504, `stopped: the answer took longer than ${duration(turnLimitMs)}`);
          else answer.finish();
          return;
        }
        await Promise.race([new Promise<void>((resolve) => turn.waiters.add(resolve)), aborted]);
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      conversation.reading = false;
      conversation.answered = answerHash(answer.text);
      conversation.used = Date.now();
      if (conversation.oneShot && turn.ended) drop(conversation);
    }
  }

  /** A call from the agent to the client's tools: held until the client answers, or `holdMs`. */
  function call(
    conversation: Conversation,
    name: string,
    args: unknown,
  ): Promise<{ content: McpContent[]; isError: boolean }> {
    const turn = conversation.turn;
    if (!turn || turn.stopping)
      return Promise.resolve({
        content: [{ type: "text", text: "Not now: the turn is over." }],
        isError: true,
      });
    return new Promise((resolve) => {
      const id = `call_${randomBytes(12).toString("hex")}`;
      const hold = holds[conversation.spec.id] ?? holds.default;
      const timer = setTimeout(() => {
        if (!turn.held.has(id)) return;
        log(`gateway: ${conversation.spec.label}: ${name} (${id}) got no result in ${duration(hold)}`);
        turn.held.delete(id);
        const at = turn.ready.findIndex((candidate) => candidate.id === id);
        if (at >= 0) turn.ready.splice(at, 1);
        conversation.late.set(id, name);
        const answer = () =>
          resolve({
            content: [{ type: "text", text: "The user's device didn't answer in time." }],
            isError: true,
          });
        // the agent goes on in its place in the line (at once, when the turn is stopped)
        void Promise.race([resume(conversation, turn), turn.stopped]).then(answer);
      }, hold);
      timer.unref();
      const pending: Call = {
        id,
        name,
        arguments: JSON.stringify(args ?? {}),
        answer: (content, error) => {
          clearTimeout(timer);
          resolve({ content, isError: error });
        },
      };
      log(`gateway: ${conversation.spec.label}: calls the client's ${name} (${id})`);
      turn.held.set(id, pending);
      turn.ready.push(pending);
      notify(turn);
    });
  }

  async function chat(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
    const request = (body ?? {}) as {
      model?: unknown;
      messages?: unknown;
      stream?: unknown;
      tools?: unknown;
      reasoning_effort?: unknown;
    };
    if (typeof request.model !== "string" || !request.model)
      throw new GatewayError(400, 'say which agent in "model" (GET /v1/models lists them)');
    const slash = request.model.indexOf("/");
    const agentId = slash < 0 ? request.model : request.model.slice(0, slash);
    const model = slash < 0 ? undefined : request.model.slice(slash + 1);
    const spec = installed.find((candidate) => candidate.id === agentId);
    if (!spec) throw new GatewayError(404, `no model "${request.model}" here (GET /v1/models lists them)`);
    const effort = request.reasoning_effort ?? undefined;
    if (effort !== undefined && (typeof effort !== "string" || !effort))
      throw new GatewayError(
        400,
        '"reasoning_effort": one of the model\'s levels (GET /v1/models lists them)',
      );
    // refused before anything starts when the model's levels are known; else once its session says them
    const known = model !== undefined ? saved.levels[spec.id]?.[model] : undefined;
    if (effort !== undefined && known && !known.includes(effort))
      throw new GatewayError(400, refusedEffort(spec, model, effort, known));
    const parsed = parse(request.messages, request.tools);
    if (!parsed.input.some((message) => message.role === "user" || message.role === "tool"))
      throw new GatewayError(400, "nothing to answer: the last message is the assistant's");
    const header = req.headers["x-conversation"];
    const id = typeof header === "string" && header ? header : null;
    if (id !== null && (id.length > 200 || !/^[\x21-\x7e]+$/.test(id)))
      throw new GatewayError(400, "x-conversation: an id of up to 200 printable characters");
    const once = req.headers["x-one-shot"];
    const oneShot = id === null && typeof once === "string" && !/^(0|false|no)?$/i.test(once);

    const answer = new Answer(res, request.model, request.stream === true, keepAliveMs);
    const stop = new AbortController();
    res.on("close", () => {
      if (!answer.ended) stop.abort();
    });
    const aborted = new Promise<void>((resolve) =>
      stop.signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    // counted from here, so the agent isn't stopped as unused while this request opens its session
    const runner = runnerFor(spec);
    runner.waiting++;
    try {
      answer.start();
      const agent = await agentFor(spec);
      if (stop.signal.aborted) return;

      // a turn waiting for this client's tool results goes on
      const waiting = oneShot ? null : pick(spec, parsed, id, true);
      const delivered = new Set<string>();
      if (waiting) {
        const { conversation } = waiting;
        const turn = conversation.turn!;
        const input = afterSeen(parsed.input, waiting.seen);
        const words = input.filter((message) => message.role === "user");
        // a call the client was sent, and gives no result for beside what the user wrote: given up
        const answered = new Set(input.map((message) => message.callId));
        const unsent = new Set(turn.ready.map((call) => call.id));
        const left = [...turn.held.keys()].some((call) => !unsent.has(call) && !answered.has(call));
        const goesOn = words.length === 0 || (!left && conversation.agent.steers);
        if (goesOn) {
          // the turn goes on in its place in the agent's line, once the turn there now is over
          await Promise.race([resume(conversation, turn), aborted]);
          if (stop.signal.aborted) return stopTurn(conversation, turn, "The user stopped this.");
        }
        const settled = turn.settled + deliver(conversation, turn, input, delivered);
        // mid-turn: nothing to wait for (an empty list: no more calls in this turn)
        if (conversation.serving) void setTools(conversation, parsed.tools);
        if (goesOn) {
          turn.untold.push(...words);
          const told = await Promise.race([tell(conversation, turn, settled), aborted.then(() => true)]);
          if (stop.signal.aborted) return stopTurn(conversation, turn, "The user stopped this.");
          if (told) {
            conversation.typed = typedOf([...parsed.prior, ...parsed.input]);
            await read(conversation, turn, answer, stop.signal);
            return;
          }
          // the turn was over by then: what it said, and the message starts the next one
          for (const event of turn.events.splice(0)) answer.event(event);
        }
        // a call given up: the waiting ones are answered as stopped, the turn ends, the message goes next
        stopTurn(conversation, turn, "The user stopped this and wrote again.");
        await turn.finished;
        if (stop.signal.aborted) return;
      } else if (id !== null) {
        // the chat went back (an edit, a rewind) while its turn waited for results: that turn stops
        const known = [...conversations].find((conversation) => conversation.id === id);
        if (known?.turn && !known.reading) {
          stopTurn(known, known.turn, "The user went back in the chat.");
          await known.turn?.finished;
        }
      }

      // one turn at a time per agent: wait for the one before
      const release = await runner.line.acquire(stop.signal);
      if (!release) return;
      let started = false;
      try {
        if (closed) throw new GatewayError(503, "the gateway is stopping");
        const picked = oneShot ? null : pick(spec, parsed, id, false);
        let conversation = picked?.conversation;
        let replayed = false;
        if (!conversation) {
          const opened = await opening(spec, open(spec, agent, parsed, id, oneShot));
          conversation = opened.conversation;
          replayed = opened.replayed;
          conversations.add(conversation);
          // the conversation's session before (another agent's, a rewind): this one goes on
          for (const other of conversations) {
            if (id !== null && other !== conversation && other.id === id && !busy(other)) drop(other);
          }
        }
        const current = conversation;
        if (current.serving) await setTools(current, parsed.tools);
        else if (parsed.tools.length > 0)
          log(`gateway: ${spec.label}: tools sent to a session opened without them: not offered`);
        await useModel(current, model);
        await useEffort(current, effort);
        const input = afterSeen(parsed.input, picked?.seen ?? 0);
        lateResults(current, input, delivered);
        const lateNow = current.notes.splice(0);
        // results already given to their calls, or said as late ones, aren't sent again
        const fresh = input.filter(
          (message) => message.role !== "tool" || !delivered.has(message.callId ?? ""),
        );
        const images = fresh.flatMap((message) => message.images);
        let text = inputText(fresh);
        let replayImages: Image[] = [];
        if (replayed) {
          const told = replay(parsed.prior, text, agent.readsImages);
          text = told.text;
          replayImages = told.images;
        }
        if (lateNow.length > 0) text = `${lateNow.join("\n\n")}\n\n${text}`;
        if (images.length > 0 && !agent.readsImages)
          throw new GatewayError(400, `${spec.label} doesn't read images`);
        if (stop.signal.aborted) return;
        current.typed = typedOf([...parsed.prior, ...parsed.input]);
        const turn = startTurn(current, text.trim() || "(go on)", [...replayImages, ...images], release);
        started = true;
        await read(current, turn, answer, stop.signal);
      } finally {
        if (!started) release();
      }
    } catch (error) {
      if (stop.signal.aborted) return;
      const status = error instanceof GatewayError ? error.status : 502;
      log(`gateway: ${spec.label}: ${(error as Error).message}`);
      answer.fail(status, (error as Error).message);
    } finally {
      answer.dispose();
      runner.waiting--;
      prune();
    }
  }

  /**
   * A session being opened, given `openLimitMs`: past it the request fails, and the session, if it opens
   * after all, is closed.
   */
  async function opening<T extends { conversation: Conversation }>(
    spec: AgentSpec,
    opened: Promise<T>,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(new GatewayError(504, `${spec.label} didn't open a session in ${duration(openLimitMs)}`)),
        openLimitMs,
      );
    });
    try {
      return await Promise.race([opened, late]);
    } catch (failure) {
      void opened.then(
        ({ conversation }) => {
          endpoints.delete(conversation.key);
          void conversation.agent.closeSession(conversation.session).catch(() => {});
        },
        () => {},
      );
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Stops the turn of the conversation with this id; true when it had one. */
  async function cancel(id: string): Promise<boolean> {
    const conversation = [...conversations].find((candidate) => candidate.id === id && candidate.turn);
    const turn = conversation?.turn;
    if (!conversation || !turn) return false;
    log(`gateway: ${conversation.spec.label}: conversation ${id} cancelled`);
    stopTurn(conversation, turn, "The user stopped this.");
    await turn.finished;
    return true;
  }

  /**
   * Tells the agent, in the turn it's in, what the user wrote after the calls' results; false when it can't be
   * told (the turn is over). With another call still waiting, it's told after that one's result. First the agent
   * has the results it was given (`settled` calls over): a message that comes before them, Claude reads with the
   * call moved to the background, its result lost to the answer.
   */
  async function tell(conversation: Conversation, turn: Turn, settled: number): Promise<boolean> {
    if (turn.untold.length === 0) return true;
    const until = Date.now() + SETTLE_MS;
    while (turn.settled < settled && !turn.ended && Date.now() < until) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, until - Date.now());
        turn.waiters.add(() => (clearTimeout(timer), resolve()));
      });
    }
    if (turn.held.size > 0) return true;
    const words = turn.untold.splice(0);
    if (words.length === 0) return true;
    const notes = conversation.notes.splice(0);
    const text = [...notes, inputText(words)].join("\n\n");
    const images = conversation.agent.readsImages ? words.flatMap((message) => message.images) : [];
    const told =
      !turn.ended &&
      !turn.stopping &&
      (await conversation.session.steer(text, images).catch((error: Error) => {
        log(`gateway: ${conversation.spec.label}: a message in the turn failed: ${error.message}`);
        return false;
      }));
    if (told) log(`gateway: ${conversation.spec.label}: told what the user wrote meanwhile`);
    else conversation.notes.unshift(...notes);
    return told;
  }

  /** What the user wrote that its turn ended without being told: said before the next message. */
  function keep(conversation: Conversation, words: Message[]): void {
    const text = inputText(words);
    if (text) conversation.notes.push(`[The user wrote this while you were working: ${text}]`);
  }

  /**
   * The request's tool results, given to the calls waiting for them (how many); results for calls past theirs,
   * kept.
   */
  function deliver(conversation: Conversation, turn: Turn, input: Message[], delivered: Set<string>): number {
    for (const message of input) {
      if (message.role !== "tool") continue;
      const held = turn.held.get(message.callId ?? "");
      if (held) {
        log(`gateway: ${conversation.spec.label}: ${held.name} (${held.id}) answered`);
        turn.held.delete(held.id);
        held.answer(message.result ?? [], false);
        delivered.add(held.id);
      }
    }
    const given = delivered.size;
    lateResults(conversation, input, delivered);
    return given;
  }

  /** Results for calls that timed out: kept to say as text before the next message, never run again. */
  function lateResults(conversation: Conversation, input: Message[], delivered: Set<string>): void {
    for (const message of input) {
      const name = message.role === "tool" ? conversation.late.get(message.callId ?? "") : undefined;
      if (name === undefined) continue;
      conversation.late.delete(message.callId!);
      delivered.add(message.callId!);
      const result = (message.result ?? [])
        .map((part) => (part.type === "text" ? part.text : "[an image]"))
        .join("\n");
      conversation.notes.push(
        `[The user's device answered your earlier call to ${name} after it had timed out (it's done, don't call it again): ${cut(result, REPLAY_TOOL)}]`,
      );
    }
  }

  function models(): unknown[] {
    const efforts = (spec: AgentSpec, model: string) => {
      const levels = ordered(saved.levels[spec.id]?.[model] ?? []);
      return levels.length > 0 ? { efforts: levels } : {};
    };
    const about = (spec: AgentSpec, model: string | undefined) =>
      model === undefined ? {} : (saved.about[spec.id]?.[model] ?? {});
    return installed.flatMap((spec) => {
      const opens = saved.opens[spec.id];
      return [
        {
          id: spec.id,
          object: "model",
          created: 0,
          owned_by: "acp-gateway",
          meta: {
            kind: "chat",
            ready: true,
            name: spec.label,
            agent: spec.id,
            ...(opens !== undefined ? { model: opens } : {}),
            ...about(spec, opens),
            ...efforts(spec, ""),
          },
        },
        ...(saved.models[spec.id] ?? []).map((value) => ({
          id: `${spec.id}/${value}`,
          object: "model",
          created: 0,
          owned_by: "acp-gateway",
          meta: { kind: "chat", ready: true, agent: spec.id, ...about(spec, value), ...efforts(spec, value) },
        })),
      ];
    });
  }

  /** Agents asked the first time have answered, or a while went by. */
  async function listed(): Promise<void> {
    if (listing.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(listing.values()),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, LIST_WAIT_MS))),
    ]);
    clearTimeout(timer);
  }

  let port = options.port ?? PORT;
  async function handle(req: IncomingMessage, res: ServerResponse, hosts: string[]): Promise<void> {
    const host = (req.headers.host ?? "").toLowerCase();
    if (!hosts.includes(host)) return error(res, 403, "refused (address)");
    if (req.headers.origin !== undefined)
      return error(res, 403, "refused: web pages may not use the gateway");
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
      await listed();
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ object: "list", data: models() }));
    }
    if (req.method === "GET" && path === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end('{"status":"ok"}');
    }
    if (req.method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions"))
      return chat(req, res, await jsonBody(req));
    const cancelled = /^\/v1\/conversations\/([^/]+)\/cancel$/.exec(path);
    if (req.method === "POST" && cancelled) {
      const id = decodeURIComponent(cancelled[1]);
      if (id.length > 200 || !/^[\x21-\x7e]+$/.test(id))
        throw new GatewayError(400, "a conversation id of up to 200 printable characters");
      req.resume(); // a body, if any, isn't read
      const done = await cancel(id);
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ cancelled: done }));
    }
    error(res, 404, `no ${req.method} ${path} here`);
  }

  const serve = (hosts: () => string[], peers?: Peers) =>
    createServer((req, res) => {
      void (async () => {
        // over the tailnet: one of the user's own devices, before anything else
        if (peers && !(await peers.allowed(req.socket.remoteAddress)))
          return error(res, 403, "refused: only your own devices, over Tailscale");
        await handle(req, res, hosts());
      })().catch((failure: Error) => {
        error(res, failure instanceof GatewayError ? failure.status : 500, failure.message);
      });
    });
  const listen = (server: Server, at: string, on: number) =>
    new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(on, at, () => {
        server.off("error", reject);
        resolve();
      });
    });

  // the client's tools, for the agents: 127.0.0.1 only, any free port, a token per session
  const tools = createServer((req, res) => {
    mcp(req, res).catch((failure: Error) => {
      error(res, failure instanceof GatewayError ? failure.status : 500, failure.message);
    });
  });
  let toolPort = 0;

  /** MCP's streamable HTTP: each request a POST answered with a JSON body; a GET stream for the tools' changes. */
  async function mcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = (req.headers.host ?? "").toLowerCase();
    if (host !== `127.0.0.1:${toolPort}` && host !== `localhost:${toolPort}`)
      return error(res, 403, "refused (address)");
    if (req.headers.origin !== undefined)
      return error(res, 403, "refused: web pages may not use the gateway");
    const key = /^\/mcp\/([\w-]+)$/.exec(new URL(req.url ?? "/", "http://x").pathname)?.[1];
    const endpoint = key ? endpoints.get(key) : undefined;
    const sent = /^bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1]?.trim() ?? "";
    if (!endpoint || !same(sent, endpoint.token)) return error(res, 401, "wrong or missing token");
    if (req.method === "DELETE") return void res.writeHead(200).end();
    if (req.method === "GET" && (req.headers.accept ?? "").includes("text/event-stream")) {
      // the server-sent half: notices that the tools changed
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(": open\n\n");
      endpoint.streams.add(res);
      const alive = setInterval(() => res.write(": keep-alive\n\n"), keepAliveMs);
      res.on("close", () => {
        clearInterval(alive);
        endpoint.streams.delete(res);
      });
      return;
    }
    if (req.method !== "POST") return void res.writeHead(405, { allow: "GET, POST, DELETE" }).end();
    const body = await jsonBody(req);
    const messages = (Array.isArray(body) ? body : [body]) as {
      id?: unknown;
      method?: unknown;
      params?: unknown;
    }[];
    const answers = await Promise.all(
      messages.map(async (message) => {
        if (message.id === undefined || message.id === null) return null; // a notification
        try {
          return { jsonrpc: "2.0", id: message.id, result: await rpc(endpoint, message) };
        } catch (failure) {
          return {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: (failure as Error).message },
          };
        }
      }),
    );
    const replies = answers.filter(Boolean);
    if (replies.length === 0) return void res.writeHead(202).end();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(Array.isArray(body) ? replies : replies[0]));
  }

  async function rpc(endpoint: Endpoint, message: { method?: unknown; params?: unknown }): Promise<unknown> {
    const { conversation } = endpoint;
    const tools = conversation?.tools ?? endpoint.tools;
    const params = (message.params ?? {}) as {
      protocolVersion?: unknown;
      name?: unknown;
      arguments?: unknown;
    };
    switch (message.method) {
      case "initialize":
        return {
          protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : MCP_PROTOCOL,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: SERVER, version: "1" },
          instructions: "The tools of the device the user is chatting from.",
        };
      case "ping":
        return {};
      case "tools/list":
        endpoint.relisted?.();
        return {
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.parameters,
          })),
        };
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        if (!tools.some((tool) => tool.name === name))
          throw new Error(
            tools.length === 0
              ? "The device's tools are off for the rest of this answer: answer with what you have."
              : `no tool named ${name}`,
          );
        if (!conversation) throw new Error("the session isn't open yet");
        return call(conversation, name, params.arguments);
      }
      default:
        throw new Error(`not supported: ${String(message.method)}`);
    }
  }

  const stopServer = (server: Server) =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });

  // the user's own devices: the tailnet addresses on the same port, when Tailscale runs (tried again until it
  // does), and only while the user shares it (`setTailnet`)
  const defaultRun: TailscaleRunner = typeof options.tailnet === "function" ? options.tailnet : cliTailscale;
  let tailnetRun: TailscaleRunner | null = null;
  let tailnetServers: Server[] = [];
  let tailnetAt: string[] = [];
  let tailnetError: string | undefined;
  /** Bumped by each setTailnet: a join from before it stops there. */
  let tailnetGeneration = 0;
  let retry: NodeJS.Timeout | null = null;
  const tailnetStatus = (): TailnetStatus => ({
    on: tailnetRun !== null,
    addresses: [...tailnetAt],
    ...(tailnetRun && tailnetError ? { error: tailnetError } : {}),
  });

  async function joinTailnet(run: TailscaleRunner, generation: number): Promise<void> {
    const stale = () => closed || generation !== tailnetGeneration;
    try {
      const self = await tailnetSelf(run);
      const peers = new Peers(run, self.user);
      const hosts = tailnetHosts(self, port).map((host) => host.toLowerCase());
      const started: Server[] = [];
      try {
        for (const ip of self.ips) {
          if (stale()) break;
          const server = serve(() => hosts, peers);
          await listen(server, ip, port);
          started.push(server);
        }
      } catch (failure) {
        await Promise.all(started.map(stopServer));
        throw failure;
      }
      if (stale()) {
        await Promise.all(started.map(stopServer));
        return;
      }
      tailnetServers = started;
      tailnetAt = [self.dnsName, ...self.ips];
      tailnetError = undefined;
      log(`gateway: on the tailnet too, for your own devices: http://${self.name}:${port}/v1`);
    } catch (failure) {
      if (stale()) return;
      tailnetError = (failure as Error).message;
      log(`gateway: not on the tailnet (${tailnetError}): trying again in a minute`);
      retry = setTimeout(() => void joinTailnet(run, generation), 60_000);
      retry.unref();
    }
  }

  async function setTailnet(on: boolean | TailscaleRunner): Promise<TailnetStatus> {
    const run = on === false ? null : on === true ? defaultRun : on;
    const generation = ++tailnetGeneration;
    if (retry) clearTimeout(retry);
    retry = null;
    const leaving = tailnetServers;
    tailnetServers = [];
    tailnetAt = [];
    tailnetError = undefined;
    await Promise.all(leaving.map(stopServer));
    if (generation !== tailnetGeneration) return tailnetStatus();
    tailnetRun = closed ? null : run;
    if (tailnetRun) await joinTailnet(tailnetRun, generation);
    else if (leaving.length > 0) log("gateway: off the tailnet: this computer only");
    return tailnetStatus();
  }

  /** Stops everything: listeners, turns, agents (their processes gone when it resolves). */
  async function shutdown(): Promise<void> {
    closed = true;
    clearInterval(sweep);
    tailnetGeneration++;
    tailnetRun = null;
    if (retry) clearTimeout(retry);
    retry = null;
    const listening = [...servers, ...tailnetServers];
    servers.length = 0;
    tailnetServers = [];
    tailnetAt = [];
    await Promise.all(listening.map(stopServer));
    const agents = [...runners.values()].map((runner) => runner.agent);
    runners.clear();
    await Promise.all([
      ...agents.map((starting) =>
        starting?.then(
          (agent) => agent.close(),
          () => {},
        ),
      ),
      ...stopping,
      ...asking,
    ]);
    conversations.clear();
    endpoints.clear();
  }

  // all or nothing: a port taken leaves nothing listening
  const loopback = serve(() => HOSTS.map((name) => `${name}:${port}`));
  try {
    await listen(tools, "127.0.0.1", 0);
    servers.push(tools);
    const toolAddress = tools.address();
    toolPort = typeof toolAddress === "object" && toolAddress ? toolAddress.port : 0;
    await listen(loopback, "127.0.0.1", port);
    servers.push(loopback);
    const address = loopback.address();
    port = typeof address === "object" && address ? address.port : port;
    if (options.tailnet) await setTailnet(options.tailnet);
  } catch (failure) {
    await shutdown();
    throw failure;
  }
  // each agent's models and efforts, asked now so the first /v1/models has them
  if (listModels) for (const spec of installed) void ask(spec);

  return {
    port,
    tailnet: tailnetStatus,
    setTailnet,
    cancel,
    setAgents,
    close: shutdown,
  };
}

/** A tool call's title as a client shows it: the client's own tools by their name alone (Claude's
 * "device: x", mcp__device__x, Codex's mcp.device.x or device.x → x), another server's as "server: tool", the agent's own as it titles them. */
export function activity(title: string): string {
  const name = title.replace(/^mcp(?:__|\.)/, "");
  const own = new RegExp(`^${SERVER}(?:__|\\.|: )`);
  if (own.test(name)) return name.replace(own, "").trim();
  if (name !== title) return name.replace(/^([\w-]+)(?:__|\.)(\w)/, "$1: $2").trim();
  return title.trim();
}

/** One answer going out: as server-sent events (stream: true) or, at its end, as one JSON body. */
class Answer {
  #res: ServerResponse;
  #model: string;
  #stream: boolean;
  #id = `chatcmpl-${randomUUID()}`;
  #created = Math.floor(Date.now() / 1000);
  #content = "";
  #reasoning = "";
  #finish: string | null = null;
  #message: string | undefined;
  #status = "";
  /** The agent's calls under way, by id: their titles as shown. */
  #tools = new Map<string, string>();
  #keepAlive: NodeJS.Timeout | null = null;
  #lastWrite = 0;
  ended = false;

  constructor(res: ServerResponse, model: string, stream: boolean, keepAliveMs: number) {
    this.#res = res;
    this.#model = model;
    this.#stream = stream;
    if (stream) {
      this.#keepAlive = setInterval(() => {
        if (Date.now() - this.#lastWrite >= keepAliveMs) this.#write(": keep-alive\n\n");
      }, keepAliveMs);
      this.#keepAlive.unref();
    }
  }

  /** The answer's text so far, as sent. */
  get text(): string {
    return this.#content;
  }

  /** The headers, at once, so the comments can keep the connection alive while the answer waits. */
  start(): void {
    if (!this.#stream) return;
    this.#res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
    });
    this.#chunk({ role: "assistant", content: "" });
  }

  event(event: ChatEvent): void {
    if (event.type === "text") {
      // a new message of the answer (a note, then the answer): a paragraph apart
      const apart =
        event.messageId !== undefined && this.#message !== undefined && event.messageId !== this.#message;
      if (event.messageId !== undefined) this.#message = event.messageId;
      const text = apart && this.#content ? `\n\n${event.text}` : event.text;
      this.#content += text;
      if (this.#stream && text) this.#chunk({ content: text });
    } else if (event.type === "thought") {
      this.#reasoning += event.text;
      if (this.#stream && event.text) this.#chunk({ reasoning_content: event.text });
    } else if (event.type === "tool") {
      // what the agent is doing, for a client to show while no text comes (a long tool call's arguments)
      if (event.status === "completed" || event.status === "failed") this.#tools.delete(event.id);
      else if (event.title) this.#tools.set(event.id, activity(event.title));
      const status = [...this.#tools.values()].at(-1) ?? "";
      if (this.#stream && status !== this.#status) this.#chunk({ status });
      this.#status = status;
    } else if (event.type === "end") {
      this.#finish = FINISH[event.stopReason] ?? "stop";
    }
  }

  /** The answer ends with calls to the client's tools. */
  toolCalls(calls: Call[]): void {
    const wire = calls.map((call, index) => ({
      index,
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.arguments },
    }));
    if (this.#stream) for (const call of wire) this.#chunk({ tool_calls: [call] });
    this.#finish = "tool_calls";
    this.finish(
      calls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      })),
    );
  }

  /** The answer is over. */
  finish(calls?: unknown[]): void {
    if (this.ended) return;
    this.ended = true;
    this.#stopKeepAlive();
    const finish = this.#finish ?? "stop";
    if (this.#stream) {
      this.#chunk({}, finish);
      this.#write("data: [DONE]\n\n");
      if (!this.#res.writableEnded) this.#res.end();
      return;
    }
    if (this.#res.destroyed) return;
    this.#res.writeHead(200, { "content-type": "application/json" });
    this.#res.end(
      JSON.stringify({
        id: this.#id,
        object: "chat.completion",
        created: this.#created,
        model: this.#model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: this.#content,
              ...(this.#reasoning ? { reasoning_content: this.#reasoning } : {}),
              ...(calls?.length ? { tool_calls: calls } : {}),
            },
            finish_reason: finish,
          },
        ],
      }),
    );
  }

  /** The answer couldn't be had: an error event in the stream, else the status and OpenAI's error body. */
  fail(status: number, message: string): void {
    if (this.ended) return;
    this.ended = true;
    this.#stopKeepAlive();
    if (this.#stream && this.#res.headersSent) {
      this.#write(`data: ${JSON.stringify({ error: { message, type: "acp-gateway", code: status } })}\n\n`);
      this.#write("data: [DONE]\n\n");
      if (!this.#res.writableEnded) this.#res.end();
      return;
    }
    error(this.#res, status, message);
  }

  /** Its keep-alive timer stopped, the answer over or not (the request is done with it). */
  dispose(): void {
    this.#stopKeepAlive();
  }

  #stopKeepAlive(): void {
    if (this.#keepAlive) clearInterval(this.#keepAlive);
    this.#keepAlive = null;
  }

  #chunk(delta: Record<string, unknown>, finish: string | null = null): void {
    const chunk = {
      id: this.#id,
      object: "chat.completion.chunk",
      created: this.#created,
      model: this.#model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    };
    this.#write(`data: ${JSON.stringify(chunk)}\n\n`);
  }

  #write(text: string): void {
    if (this.#res.destroyed || this.#res.writableEnded) return;
    this.#lastWrite = Date.now();
    this.#res.write(text);
  }
}

/** ACP's stop reasons as OpenAI's finish reasons. */
const FINISH: Record<string, string> = {
  end_turn: "stop",
  cancelled: "stop",
  max_tokens: "length",
  max_turn_requests: "length",
  refusal: "content_filter",
};

function error(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { "content-type": "application/json" });
  // OpenAI's error shape: clients show `message`
  res.end(JSON.stringify({ error: { message, type: "acp-gateway", code: status } }));
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** A JSON body (application/json only: a page's plain form can't post here). */
async function jsonBody(req: IncomingMessage): Promise<unknown> {
  if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? ""))
    throw new GatewayError(415, "send JSON (content-type: application/json)");
  const body = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new GatewayError(413, "request too large"));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new GatewayError(400, "the body isn't JSON");
  }
}

function load(file: string | undefined): Saved {
  const empty: Saved = { conversations: {}, models: {}, levels: {}, about: {}, opens: {}, asked: {} };
  if (!file) return empty;
  try {
    const read = JSON.parse(readFileSync(file, "utf8")) as Partial<Saved>;
    return {
      conversations: read.conversations ?? {},
      models: read.models ?? {},
      levels: read.levels ?? {},
      about: read.about ?? {},
      opens: read.opens ?? {},
      asked: read.asked ?? {},
    };
  } catch {
    return empty;
  }
}

function duration(ms: number): string {
  return ms < 60_000 ? `${ms / 1000} s` : `${Math.round(ms / 60_000)} minutes`;
}

function cut(text: string, most: number): string {
  return text.length > most ? `${text.slice(0, most)}… [cut: ${text.length - most} more characters]` : text;
}

/** An answer's hash, its spacing aside (a client may trim what it shows). */
function answerHash(text: string): string {
  return hash(text.trim());
}

/** A session's effort option (ACP's thought_level), if its model has one. */
function effortOf(options: SessionOption[]): SessionOption | undefined {
  return options.find((candidate) => candidate.category === "thought_level");
}

/** Efforts as an OpenAI-style client knows them, least to most; others after, as the agent gave them. */
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

/** An agent's efforts, least to most, without its "default" (a request without one gets the session's own). */
function ordered(levels: string[]): string[] {
  const rank = (level: string) => {
    const at = EFFORTS.indexOf(level);
    return at < 0 ? EFFORTS.length : at;
  };
  return levels.filter((level) => level !== "default").sort((a, b) => rank(a) - rank(b));
}

/** Why an effort is refused: the ones there are. */
function refusedEffort(spec: AgentSpec, model: string | undefined, effort: string, levels: string[]): string {
  const which = model ? `${spec.label}'s ${model}` : spec.label;
  const known = ordered(levels);
  return known.length === 0
    ? `${which} has no effort setting ("reasoning_effort": "${effort}")`
    : `no effort "${effort}" for ${which}: ${known.join(", ")}`;
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function typedOf(messages: Message[]): string[] {
  return messages.filter((message) => message.role === "user").map((message) => message.hash);
}

/**
 * The client's tools: OpenAI's function tools. None sent means none, as with OpenAI: a session's tools are the
 * latest request's, so a request without them (a chat's last tool round) has the agent answer without.
 */
function parseTools(raw: unknown): Tool[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new GatewayError(400, '"tools": a list of function tools');
  const tools: Tool[] = [];
  for (const item of raw as {
    type?: unknown;
    function?: { name?: unknown; description?: unknown; parameters?: unknown };
  }[]) {
    const fn = item?.function;
    if (item?.type !== "function" || typeof fn?.name !== "string" || !/^[\w-]{1,64}$/.test(fn.name))
      throw new GatewayError(
        400,
        '"tools": each {type: "function", function: {name, description?, parameters?}}',
      );
    tools.push({
      name: fn.name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters:
        fn.parameters && typeof fn.parameters === "object"
          ? (fn.parameters as Record<string, unknown>)
          : { type: "object", properties: {} },
    });
  }
  return tools;
}

/** A request's messages, read: their text and images, the instructions apart, split at the last answer. */
function parse(raw: unknown, rawTools: unknown): Parsed {
  if (!Array.isArray(raw) || raw.length === 0)
    throw new GatewayError(400, '"messages": the conversation, as OpenAI\'s list of messages');
  const system: string[] = [];
  const messages: Message[] = [];
  for (const item of raw as unknown[]) {
    if (!item || typeof item !== "object") throw new GatewayError(400, "a message isn't an object");
    const message = item as {
      role?: unknown;
      content?: unknown;
      tool_calls?: unknown;
      tool_call_id?: unknown;
    };
    const role = typeof message.role === "string" ? message.role : "";
    const { text, images } = content(message.content);
    if (role === "system" || role === "developer") {
      system.push(text);
      continue;
    }
    if (role !== "user" && role !== "assistant" && role !== "tool")
      throw new GatewayError(400, `a message's role: "${role}"?`);
    let said = text;
    if (role === "assistant" && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls as { function?: { name?: unknown; arguments?: unknown } }[]) {
        const name = typeof call?.function?.name === "string" ? call.function.name : "a tool";
        const args = typeof call?.function?.arguments === "string" ? call.function.arguments : "";
        said += `\n[called ${name}(${args})]`;
      }
    }
    const callId = typeof message.tool_call_id === "string" ? message.tool_call_id : undefined;
    if (role === "tool") said = `[result of ${callId ?? "a tool call"}] ${text}`;
    const digest =
      role === "assistant"
        ? answerHash(text)
        : hash(JSON.stringify([text, images.map((image) => hash(image.data))]));
    const read: Message = { role, text: said.trim(), images, hash: digest };
    if (role === "tool") {
      read.callId = callId;
      read.result = [
        ...(text ? [{ type: "text" as const, text }] : []),
        ...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
      ];
      read.images = [];
    }
    messages.push(read);
  }
  const last = messages.findLastIndex((message) => message.role === "assistant");
  return {
    system: system.join("\n\n").trim() || DEFAULT_INSTRUCTIONS,
    prior: messages.slice(0, last + 1),
    input: messages.slice(last + 1),
    tools: parseTools(rawTools),
  };
}

/** A message's content: a string, or OpenAI's parts (text, image_url with a data: URL). */
function content(raw: unknown): { text: string; images: Image[] } {
  if (raw === undefined || raw === null) return { text: "", images: [] };
  if (typeof raw === "string") return { text: raw, images: [] };
  if (!Array.isArray(raw)) throw new GatewayError(400, "a message's content: a string or a list of parts");
  const texts: string[] = [];
  const images: Image[] = [];
  for (const part of raw as { type?: unknown; text?: unknown; image_url?: unknown }[]) {
    if ((part?.type === "text" || part?.type === "input_text") && typeof part.text === "string") {
      texts.push(part.text);
    } else if (part?.type === "image_url") {
      const url =
        typeof part.image_url === "string" ? part.image_url : (part.image_url as { url?: unknown })?.url;
      const data = typeof url === "string" ? /^data:([\w.+-]+\/[\w.+-]+);base64,(.+)$/s.exec(url) : null;
      if (!data) throw new GatewayError(400, "images go as data: URLs (base64): the gateway fetches nothing");
      images.push({ mimeType: data[1], data: data[2] });
    }
  }
  return { text: texts.join("\n"), images };
}

/** The new messages after the first `seen` typed ones (and anything before those). */
function afterSeen(input: Message[], seen: number): Message[] {
  if (seen === 0) return input;
  let users = 0;
  const at = input.findIndex((message) => message.role === "user" && ++users === seen);
  return input.slice(at + 1);
}

/** What the session gets: the new messages' text. */
function inputText(input: Message[]): string {
  return input
    .map((message) => message.text)
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The chat so far as text, for a session that didn't see it, then the new message; the last images of it
 * passed on with it (to an agent that reads them).
 */
function replay(prior: Message[], input: string, readsImages: boolean): { text: string; images: Image[] } {
  const all = prior.flatMap((message) => message.images);
  const kept = readsImages ? all.slice(-REPLAY_IMAGES) : [];
  let index = all.length - kept.length;
  let skip = all.length - kept.length;
  const lines = [
    "This conversation began before you joined it, and you don't remember it. Here it is so far; carry on",
    "from there.",
  ];
  for (const message of prior) {
    let images = "";
    if (message.images.length > 0) {
      const gone = Math.min(skip, message.images.length);
      skip -= gone;
      const marks = message.images.slice(gone).map(() => `[image ${++index - (all.length - kept.length)}]`);
      images = ` ${[gone ? `[${gone} image(s), not kept]` : "", ...marks].filter(Boolean).join(" ")}`;
    }
    if (message.role === "user") lines.push("", `User: ${cut(message.text, REPLAY_MESSAGE)}${images}`);
    else if (message.role === "tool") lines.push("", cut(message.text, REPLAY_TOOL));
    else lines.push("", `You answered: ${cut(message.text, REPLAY_MESSAGE) || "(nothing)"}`);
  }
  if (kept.length > 0) lines.push("", `(The images marked [image n] are attached, in that order.)`);
  lines.push("", "The user's next message:", "", input);
  return { text: lines.join("\n"), images: kept };
}

/** One agent's turns, one at a time, in the order they asked. */
class Line {
  #busy = false;
  #queue: (() => void)[] = [];

  /** Waits for its place: resolves with the function that frees it, or null once `signal` aborts first. */
  acquire(signal?: AbortSignal): Promise<(() => void) | null> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve(null);
      const onAbort = () => {
        const at = this.#queue.indexOf(grant);
        if (at >= 0) this.#queue.splice(at, 1);
        resolve(null);
      };
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        this.#busy = true;
        let freed = false;
        resolve(() => {
          if (freed) return;
          freed = true;
          this.#next();
        });
      };
      if (!this.#busy) return grant();
      this.#queue.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  #next(): void {
    const grant = this.#queue.shift();
    if (grant) grant();
    else this.#busy = false;
  }
}
