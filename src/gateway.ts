// The gateway: the agents on this computer (Claude Code, opencode) served as an OpenAI-style chat API, so a
// chat client the user already has (Llama Chat) can talk to them as it talks to a model server. Its own server
// on 127.0.0.1:9932, beside llamatop's gateway (9931), not part of it. Plan: docs/plans/gateway.md.
//
//   GET  /v1/models              one model per agent installed (`claude`, `opencode`), and each agent's own
//                                models (`claude/sonnet`) once a session has listed them, all meta.ready
//   POST /v1/chat/completions    OpenAI's chat request, streamed (server-sent events) or not: the answer's text,
//                                the agent's thinking as `reasoning_content` (as llama-server sends it)
//   GET  /health
//
// A chat request carries the whole conversation; an agent keeps its own. So each request is matched to an
// agent session: by its `x-conversation` header when the client sends one, else by the user's typed messages
// (a hash of each). The session gets only what's new (everything after the last assistant message); a
// conversation the session didn't see (a rewind, an edited message, a chat from before) starts a new session
// with the conversation so far given as text. The request's system message is the session's instructions.
// Sessions idle for 30 minutes are closed; a conversation with an id is picked up again later by the agent
// (ACP's session/resume) from the state file, which keeps each id's session.
//
// The providers' terms (the plan's section of that name): this serves the person signed in on this computer,
// from their own devices, through the unmodified agents signed in by their own flows. So: 127.0.0.1 only (no
// key that could be handed on, no LAN, no internet), one turn at a time per agent (a second request waits its
// turn), no retries, and no credential read, stored or passed on (an Authorization header is ignored). A
// request whose Host isn't this address, or that carries an Origin (a web page), is refused, and bodies are
// JSON only, as llamatop's gateway does.
//
// Stop: a client that goes away (Stop, a dropped connection) cancels the answer (session/cancel); the session
// goes on with the next message. While an answer waits its turn, starts its agent or thinks without output, a
// comment every 15 s keeps the client's read timeout from firing. An answer past `turnLimitMs` is stopped.
//
// Not yet (the plan): the tailnet listeners (needs @sigmasd/tailnet), the client's tools as an MCP server, and
// Codex (its prompt still carries the user's own skills and instructions: TODO.md). A request's `tools` are
// ignored for now: the agent answers without them.

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, isAbsolute } from "node:path";
import { Agent, type AgentSpec, type ChatEvent, type Image, type Policy, type Session } from "./agent.ts";

export type GatewayOptions = {
  /** The agents served (src/agents.ts: claude(), opencode()); those not installed aren't listed. */
  agents: AgentSpec[];
  /** The agents' working folder: an empty one (an agent resumes a session only from the folder it began in). */
  cwd: string;
  /** The port on 127.0.0.1: 9932 by default; 0 for any free one. */
  port?: number;
  /** A JSON file for what outlives the process: each conversation id's session, each agent's models. */
  state?: string;
  /** The agents' stderr, and what the gateway does. */
  log?: (line: string) => void;
  /** Decides the agents' permission asks; by default every one is refused (no tools are given). */
  policy?: Policy;
  /** A session unused this long is closed (30 minutes). */
  idleMs?: number;
  /** A comment this often while an answer has nothing to send (15 s). */
  keepAliveMs?: number;
  /** An answer running this long is stopped (30 minutes). */
  turnLimitMs?: number;
  /** Sessions kept open at most (20); past it, the least recently used is closed. */
  maxSessions?: number;
};

export type Gateway = {
  /** The port it listens on (the one asked for, or the one given for 0). */
  port: number;
  /** Stops listening, ends the answers under way and stops the agents. */
  close(): Promise<void>;
};

const PORT = 9932;
const HOSTS = ["127.0.0.1", "localhost", "[::1]"];
/** Images and long chats, base64: big, but not unbounded. */
const BODY_LIMIT = 64 << 20;
/** How long a stopped answer may take to end before its session is given up. */
const STOP_WAIT_MS = 15_000;
/** Without a system message: the instructions a session gets. */
const DEFAULT_INSTRUCTIONS = "You are a helpful assistant, chatting with the user.";
/** In a replay, each message at most, and each tool result (characters). */
const REPLAY_MESSAGE = 20_000;
const REPLAY_TOOL = 2_000;
/** Conversation ids kept in the state file at most. */
const SAVED_MAX = 500;

export class GatewayError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A message of the request, as read: its text and images; `hash`: of its own content (text, images). */
type Message = { role: string; text: string; images: Image[]; hash: string };

/** A chat request, read. */
type Parsed = {
  /** The instructions: the system (and developer) messages. */
  system: string;
  /** What the session should have seen already: everything up to the last assistant message. */
  prior: Message[];
  /** What's new: the messages after it (the user's next message, tool results). */
  input: Message[];
};

type Conversation = {
  /** The client's id (x-conversation), or null: matched by its messages. */
  id: string | null;
  spec: AgentSpec;
  agent: Agent;
  session: Session;
  /** A hash of the instructions it was opened with. */
  system: string;
  /** The user's typed messages it has seen, as hashes, in order. */
  typed: string[];
  /** A hash of the last answer's text, as sent: a client without an id must show the same. */
  answered: string;
  used: number;
  busy: boolean;
};

type Runner = {
  agent: Promise<Agent> | null;
  /** The turns, one after the other: each request waits for the one before. */
  line: Promise<void>;
  /** Requests in line or answering. */
  waiting: number;
};

type Saved = {
  conversations: Record<
    string,
    { agent: string; session: string; system: string; typed: string[]; used: number }
  >;
  models: Record<string, string[]>;
};

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export async function gateway(options: GatewayOptions): Promise<Gateway> {
  const log = options.log ?? (() => {});
  const idleMs = options.idleMs ?? 30 * 60_000;
  const keepAliveMs = options.keepAliveMs ?? 15_000;
  const turnLimitMs = options.turnLimitMs ?? 30 * 60_000;
  const maxSessions = options.maxSessions ?? 20;
  // findBin gives back the bare name when it found nothing
  const installed = options.agents.filter((spec) => isAbsolute(spec.command));
  const runners = new Map<string, Runner>();
  const conversations = new Set<Conversation>();
  const saved = load(options.state);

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

  function runnerFor(spec: AgentSpec): Runner {
    let runner = runners.get(spec.id);
    if (!runner) {
      runner = { agent: null, line: Promise.resolve(), waiting: 0 };
      runners.set(spec.id, runner);
    }
    return runner;
  }

  /** The agent for a spec, started if it isn't running (first use, or it died). */
  async function agentFor(spec: AgentSpec): Promise<Agent> {
    const runner = runnerFor(spec);
    if (runner.agent) {
      const agent = await runner.agent.catch(() => null);
      if (agent?.running) return agent;
    }
    const starting = Agent.start(spec, {
      cwd: options.cwd,
      setup: { instructions: DEFAULT_INSTRUCTIONS, toolServers: [] },
      policy: options.policy,
      log,
    });
    runner.agent = starting;
    starting.catch(() => {
      if (runner.agent === starting) runner.agent = null; // tried again next time
    });
    return starting;
  }

  /** Stops an agent with no session left and no request waiting for it. */
  function settle(spec: AgentSpec): void {
    const runner = runners.get(spec.id);
    if (!runner?.agent || runner.waiting > 0) return;
    if ([...conversations].some((conversation) => conversation.spec.id === spec.id)) return;
    const starting = runner.agent;
    runner.agent = null;
    void starting.then(
      (agent) => {
        log(`gateway: ${spec.label} has no session left: stopped`);
        agent.close();
      },
      () => {},
    );
  }

  function drop(conversation: Conversation): void {
    if (!conversations.delete(conversation)) return;
    conversation.agent.closeSession(conversation.session).catch((error: Error) => {
      log(`gateway: ${conversation.spec.label}: closing a session: ${error.message}`);
    });
  }

  /**
   * The session this request goes on with, if one has seen exactly what came before its new messages; `seen`:
   * how many of the new messages it saw already (a message stopped before any answer, which the client then
   * sends again with the next: Llama Chat leaves an empty answer out).
   */
  function pick(
    spec: AgentSpec,
    parsed: Parsed,
    id: string | null,
  ): { conversation: Conversation; seen: number } | null {
    const system = hash(parsed.system);
    const typed = typedOf(parsed.prior);
    const fresh = typedOf(parsed.input);
    const seen = (conversation: Conversation): number | null => {
      if (
        conversation.spec.id !== spec.id ||
        conversation.system !== system ||
        !conversation.agent.running ||
        conversation.busy ||
        !sameList(conversation.typed.slice(0, typed.length), typed)
      )
        return null;
      const extra = conversation.typed.slice(typed.length);
      // something new must be left to send
      if (extra.length >= Math.max(fresh.length, 1) || !sameList(extra, fresh.slice(0, extra.length)))
        return null;
      return extra.length;
    };
    if (id !== null) {
      const known = [...conversations].find((conversation) => conversation.id === id);
      const count = known ? seen(known) : null;
      if (known && count !== null) return { conversation: known, seen: count };
      // a rewind, an edit, another agent: a new session (with the chat so far)
      if (known && !known.busy) drop(known);
      return null;
    }
    // Without an id, two chats begun alike are told apart by the answer each got: the request's last one,
    // or none when the session's last answer was stopped empty (and left out).
    const answered = parsed.prior.findLast((message) => message.role === "assistant")?.hash;
    let best: { conversation: Conversation; seen: number } | null = null;
    for (const conversation of conversations) {
      if (conversation.id !== null || (best && conversation.used < best.conversation.used)) continue;
      const count = seen(conversation);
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
  ): Promise<{ conversation: Conversation; text: string }> {
    const system = hash(parsed.system);
    const input = inputText(parsed.input);
    const make = (session: Session): Conversation => ({
      id,
      spec,
      agent,
      session,
      system,
      typed: [],
      answered: "",
      used: Date.now(),
      busy: false,
    });
    const before = id !== null ? saved.conversations[id] : undefined;
    if (
      before &&
      before.agent === spec.id &&
      before.system === system &&
      sameList(before.typed, typedOf(parsed.prior))
    ) {
      try {
        const session = await agent.resumeSession(before.session, { instructions: parsed.system });
        log(`gateway: ${spec.label}: conversation ${id} resumed`);
        return { conversation: make(session), text: input };
      } catch (error) {
        log(`gateway: ${spec.label}: can't resume ${id}, replaying it: ${(error as Error).message}`);
      }
    }
    const session = await agent.newSession({ instructions: parsed.system });
    return {
      conversation: make(session),
      text: parsed.prior.length > 0 ? replay(parsed.prior, input) : input,
    };
  }

  /** Closes the least recently used sessions past `maxSessions`, and those idle past `idleMs`. */
  function prune(): void {
    const now = Date.now();
    const idle = [...conversations].filter((conversation) => !conversation.busy);
    for (const conversation of idle) {
      if (now - conversation.used > idleMs) drop(conversation);
    }
    const open = [...conversations].filter((conversation) => !conversation.busy);
    open.sort((a, b) => a.used - b.used);
    while (conversations.size > maxSessions && open.length > 0) drop(open.shift()!);
    for (const spec of installed) settle(spec);
  }
  const sweep = setInterval(prune, Math.min(idleMs, 60_000));
  sweep.unref();

  /** The model asked for (`claude/sonnet`'s "sonnet"), set on the session if it's another. */
  async function useModel(conversation: Conversation, model: string | undefined): Promise<void> {
    const option = conversation.session.options.find((candidate) => candidate.category === "model");
    if (option) {
      const values = option.values.map((value) => value.value);
      if (!sameList(saved.models[conversation.spec.id] ?? [], values)) {
        saved.models[conversation.spec.id] = values;
        save();
      }
    }
    if (model === undefined || option?.current === model) return;
    if (!option || !option.values.some((value) => value.value === model))
      throw new GatewayError(404, `${conversation.spec.label} has no model "${model}"`);
    await conversation.session.setOption(option.id, model);
  }

  async function chat(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
    const request = (body ?? {}) as { model?: unknown; messages?: unknown; stream?: unknown };
    if (typeof request.model !== "string" || !request.model)
      throw new GatewayError(400, 'say which agent in "model" (GET /v1/models lists them)');
    const slash = request.model.indexOf("/");
    const agentId = slash < 0 ? request.model : request.model.slice(0, slash);
    const model = slash < 0 ? undefined : request.model.slice(slash + 1);
    const spec = installed.find((candidate) => candidate.id === agentId);
    if (!spec) throw new GatewayError(404, `no model "${request.model}" here (GET /v1/models lists them)`);
    const parsed = parse(request.messages);
    if (!parsed.input.some((message) => message.role === "user" || message.role === "tool"))
      throw new GatewayError(400, "nothing to answer: the last message is the assistant's");
    const header = req.headers["x-conversation"];
    const id = typeof header === "string" && header ? header : null;
    if (id !== null && (id.length > 200 || !/^[\x21-\x7e]+$/.test(id)))
      throw new GatewayError(400, "x-conversation: an id of up to 200 printable characters");

    const answer = new Answer(res, request.model, request.stream === true, keepAliveMs);
    const stop = new AbortController();
    res.on("close", () => {
      if (!answer.ended) stop.abort();
    });
    const stopped = new Promise<void>((resolve) =>
      stop.signal.addEventListener("abort", () => resolve(), { once: true }),
    );

    // one turn at a time per agent: wait for the one before
    const runner = runnerFor(spec);
    runner.waiting++;
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const before = runner.line;
    runner.line = before.then(() => mine);
    try {
      answer.start();
      await Promise.race([before, stopped]);
      if (stop.signal.aborted) return;
      await turn(spec, parsed, id, model, answer, stop.signal);
    } catch (error) {
      if (stop.signal.aborted) return;
      const status = error instanceof GatewayError ? error.status : 502;
      log(`gateway: ${spec.label}: ${(error as Error).message}`);
      answer.fail(status, (error as Error).message);
    } finally {
      release();
      runner.waiting--;
      prune();
    }
  }

  async function turn(
    spec: AgentSpec,
    parsed: Parsed,
    id: string | null,
    model: string | undefined,
    answer: Answer,
    signal: AbortSignal,
  ): Promise<void> {
    const agent = await agentFor(spec);
    if (signal.aborted) return;
    const picked = pick(spec, parsed, id);
    let conversation = picked?.conversation;
    let text = inputText(afterSeen(parsed.input, picked?.seen ?? 0));
    if (!conversation) {
      const opened = await open(spec, agent, parsed, id);
      conversation = opened.conversation;
      text = opened.text;
      conversations.add(conversation);
      // the conversation's session before (another agent's, one that was answering): this one goes on
      for (const other of conversations) {
        if (id !== null && other !== conversation && other.id === id && !other.busy) drop(other);
      }
    }
    const current = conversation;
    await useModel(current, model);
    const images = parsed.input.flatMap((message) => message.images);
    if (images.length > 0 && !agent.readsImages)
      throw new GatewayError(400, `${spec.label} doesn't read images`);
    if (signal.aborted) return;

    current.busy = true;
    current.used = Date.now();
    // the agent is about to see them
    current.typed = typedOf([...parsed.prior, ...parsed.input]);
    let overLimit = false;
    let giveUp: () => void = () => {};
    const gaveUp = new Promise<"gave up">((resolve) => {
      giveUp = () => setTimeout(() => resolve("gave up"), STOP_WAIT_MS).unref();
    });
    const cancel = () => {
      current.session.cancel();
      giveUp();
    };
    signal.addEventListener("abort", cancel, { once: true });
    const limit = setTimeout(() => {
      overLimit = true;
      cancel();
    }, turnLimitMs);
    const events = current.session.prompt(text, images)[Symbol.asyncIterator]();
    try {
      for (;;) {
        const next = await Promise.race([events.next(), gaveUp]);
        if (next === "gave up") {
          // the agent didn't confirm the stop: this session is lost, the next message starts another
          log(`gateway: ${spec.label} didn't stop an answer: its session is given up`);
          void events.return(undefined);
          conversations.delete(current);
          current.agent.forget(current.session);
          break;
        }
        if (next.done) break;
        answer.event(next.value);
      }
    } catch (error) {
      // the agent died, or the session failed: the next message starts afresh
      conversations.delete(current);
      throw error;
    } finally {
      clearTimeout(limit);
      signal.removeEventListener("abort", cancel);
      current.busy = false;
      current.used = Date.now();
      current.answered = answerHash(answer.text);
    }
    if (current.id !== null && conversations.has(current)) {
      saved.conversations[current.id] = {
        agent: spec.id,
        session: current.session.id,
        system: current.system,
        typed: current.typed,
        used: current.used,
      };
      save();
    }
    if (overLimit) answer.fail(504, `stopped: the answer took longer than ${duration(turnLimitMs)}`);
    else answer.finish();
  }

  function models(): unknown[] {
    return installed.flatMap((spec) => [
      {
        id: spec.id,
        object: "model",
        created: 0,
        owned_by: "acp-gateway",
        meta: { kind: "chat", ready: true, name: spec.label },
      },
      ...(saved.models[spec.id] ?? []).map((value) => ({
        id: `${spec.id}/${value}`,
        object: "model",
        created: 0,
        owned_by: "acp-gateway",
        meta: { kind: "chat", ready: true },
      })),
    ]);
  }

  let port = options.port ?? PORT;
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = (req.headers.host ?? "").toLowerCase();
    if (!HOSTS.some((name) => host === `${name}:${port}`)) return error(res, 403, "refused (address)");
    if (req.headers.origin !== undefined)
      return error(res, 403, "refused: web pages may not use the gateway");
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ object: "list", data: models() }));
    }
    if (req.method === "GET" && path === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end('{"status":"ok"}');
    }
    if (req.method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")) {
      if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? ""))
        throw new GatewayError(415, "send JSON (content-type: application/json)");
      let body: unknown;
      try {
        body = JSON.parse((await readBody(req)).toString("utf8"));
      } catch (failure) {
        if (failure instanceof GatewayError) throw failure;
        throw new GatewayError(400, "the body isn't JSON");
      }
      return chat(req, res, body);
    }
    error(res, 404, `no ${req.method} ${path} here`);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((failure: Error) => {
      error(res, failure instanceof GatewayError ? failure.status : 500, failure.message);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  port = typeof address === "object" && address ? address.port : port;

  return {
    port,
    close: async () => {
      clearInterval(sweep);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      for (const runner of runners.values())
        await runner.agent?.then((agent) => agent.close()).catch(() => {});
      runners.clear();
      conversations.clear();
    },
  };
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
  #keepAlive: NodeJS.Timeout | null = null;
  #lastWrite = 0;
  ended = false;

  /** The answer's text so far, as sent. */
  get text(): string {
    return this.#content;
  }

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
    } else if (event.type === "end") {
      this.#finish = FINISH[event.stopReason] ?? "stop";
    }
  }

  /** The answer is over. */
  finish(): void {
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

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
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
}

function load(file: string | undefined): Saved {
  const empty: Saved = { conversations: {}, models: {} };
  if (!file) return empty;
  try {
    const read = JSON.parse(readFileSync(file, "utf8")) as Partial<Saved>;
    return { conversations: read.conversations ?? {}, models: read.models ?? {} };
  } catch {
    return empty;
  }
}

function duration(ms: number): string {
  return ms < 60_000 ? `${ms / 1000} s` : `${Math.round(ms / 60_000)} minutes`;
}

/** An answer's hash, its spacing aside (a client may trim what it shows). */
function answerHash(text: string): string {
  return hash(text.trim());
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function typedOf(messages: Message[]): string[] {
  return messages.filter((message) => message.role === "user").map((message) => message.hash);
}

/** A request's messages, read: their text and images, the instructions apart, split at the last answer. */
function parse(raw: unknown): Parsed {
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
    if (role === "tool")
      said = `[result of ${typeof message.tool_call_id === "string" ? message.tool_call_id : "a tool call"}] ${text}`;
    const digest =
      role === "assistant"
        ? answerHash(text)
        : hash(JSON.stringify([text, images.map((image) => hash(image.data))]));
    messages.push({ role, text: said.trim(), images, hash: digest });
  }
  const last = messages.findLastIndex((message) => message.role === "assistant");
  return {
    system: system.join("\n\n").trim() || DEFAULT_INSTRUCTIONS,
    prior: messages.slice(0, last + 1),
    input: messages.slice(last + 1),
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

/** The chat so far as text, for a session that didn't see it, then the new message. */
function replay(prior: Message[], input: string): string {
  const cut = (text: string, most: number) =>
    text.length > most ? `${text.slice(0, most)}… [cut: ${text.length - most} more characters]` : text;
  const lines = [
    "This conversation began before you joined it, and you don't remember it. Here it is so far; carry on",
    "from there.",
  ];
  for (const message of prior) {
    const images = message.images.length > 0 ? ` [${message.images.length} image(s), not kept]` : "";
    if (message.role === "user") lines.push("", `User: ${cut(message.text, REPLAY_MESSAGE)}${images}`);
    else if (message.role === "tool") lines.push("", cut(message.text, REPLAY_TOOL));
    else lines.push("", `You answered: ${cut(message.text, REPLAY_MESSAGE) || "(nothing)"}`);
  }
  lines.push("", "The user's next message:", "", input);
  return lines.join("\n");
}
