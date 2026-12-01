// The chat over HTTP, for an app's own local server: the routes the page's <acp-chat> element (element.ts)
// talks to, as one handler on the web's Request / Response, so any server can call it (node:http through a
// small adapter, Vite's, Deno's, Electron's). Each agent is started when first asked for and kept for the
// conversations after; a conversation lives here until the page drops it.
//
//   GET    <prefix>agents                   the agents, and whether each is installed
//   GET    <prefix>element.js               the <acp-chat> element, for pages without a build step
//   POST   <prefix>sessions                 {agent, context?, settings?} → {id, agent, settings}: a new
//                                            conversation, with the settings the page may change
//   POST   <prefix>sessions/<id>/settings   {id, value} → {settings}: change one (its model, its effort)
//   POST   <prefix>sessions/<id>/messages   {text} → the answer, one JSON event per line (WireEvent)
//   POST   <prefix>sessions/<id>/cancel     stops the answer
//   DELETE <prefix>sessions/<id>            forgets the conversation
//
// It doesn't check who's asking: the app's server must (a local address, a token), since a chat drives the
// user's own agents on their subscriptions. It does insist on JSON bodies, so a page from another site can't
// post here with a plain form (and a cross-site JSON request needs CORS, which this never grants).

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { isAbsolute } from "node:path";
import {
  Agent,
  type AgentSpec,
  type ChatEvent,
  type Policy,
  type Session,
  type SessionOption,
  type Setup,
} from "./agent.ts";

export type ChatServerOptions = {
  /** The agents offered, in the order shown (src/agents.ts: claude(), codex(), opencode()). */
  agents: AgentSpec[];
  /** The agents' working folder: an empty one. */
  cwd: string;
  setup: Setup;
  policy?: Policy;
  /** Where the routes live; the page's element gets the same as its `endpoint`. */
  prefix?: string;
  /** The agents' stderr. */
  log?: (line: string) => void;
  /** Conversations kept at most; past it, the least recently used is dropped. */
  maxSessions?: number;
  /**
   * Which kinds of session setting the page may see and change (SessionOption.category): by default the
   * model and the effort. Never "mode": that's where an agent's permissions live.
   */
  settings?: string[];
};

/** One line of an answer: the agent's events, and an error when the answer couldn't finish. */
export type WireEvent = ChatEvent | { type: "error"; message: string };

/** An agent as the page sees it. */
export type AgentInfo = { id: string; label: string; available: boolean };

export type ChatServer = {
  /** The answer to a request under the prefix; null for any other request (not ours). */
  handle(request: Request): Promise<Response | null>;
  /** Stops every agent started. */
  close(): void;
};

type Conversation = {
  session: Session;
  context: string;
  used: number;
  busy: boolean;
  /** Asked to stop: the agent confirms a moment later, and the answer ends then. */
  stopping: boolean;
  finished: Promise<void>;
};

/** How long a message waits for a stopped answer to end before it's refused as "still answering". */
const STOP_WAIT_MS = 15_000;

export function chatServer(options: ChatServerOptions): ChatServer {
  const prefix = options.prefix ?? "/chat/";
  const maxSessions = options.maxSessions ?? 50;
  const agents = new Map<string, Promise<Agent>>();
  const conversations = new Map<string, Conversation>();
  const categories = new Set(
    (options.settings ?? ["model", "thought_level"]).filter((kind) => kind !== "mode"),
  );
  const visible = (session: Session): SessionOption[] =>
    session.options.filter((option) => categories.has(option.category));

  /** The agent for a spec, started if it isn't running (first use, or it died). */
  async function agentFor(spec: AgentSpec): Promise<Agent> {
    const known = agents.get(spec.id);
    if (known) {
      const agent = await known.catch(() => null);
      if (agent?.running) return agent;
    }
    const starting = Agent.start(spec, {
      cwd: options.cwd,
      setup: options.setup,
      policy: options.policy,
      log: options.log,
    });
    agents.set(spec.id, starting);
    starting.catch(() => {
      if (agents.get(spec.id) === starting) agents.delete(spec.id); // try again next time
    });
    return starting;
  }

  function remember(conversation: Conversation): string {
    const id = randomUUID();
    conversations.set(id, conversation);
    while (conversations.size > maxSessions) {
      let oldest: [string, number] | null = null;
      for (const [key, value] of conversations) {
        if (!value.busy && (!oldest || value.used < oldest[1])) oldest = [key, value.used];
      }
      if (!oldest) break;
      forget(oldest[0]);
    }
    return id;
  }

  function forget(id: string): void {
    const conversation = conversations.get(id);
    if (!conversation) return;
    stop(conversation);
    conversation.session.agent.forget(conversation.session);
    conversations.delete(id);
  }

  async function handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(prefix)) return null;
    const path = url.pathname.slice(prefix.length);
    const method = request.method;

    if (method === "GET" && path === "agents") {
      const list: AgentInfo[] = options.agents.map((spec) => ({
        id: spec.id,
        label: spec.label,
        // findBin gives back the bare name when it found nothing
        available: isAbsolute(spec.command),
      }));
      return Response.json({ agents: list }, { headers: { "cache-control": "no-store" } });
    }
    if (method === "GET" && path === "element.js") {
      return new Response(elementScript(), {
        headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" },
      });
    }

    const route = /^sessions(?:\/([0-9a-f-]{36})(?:\/(messages|cancel|settings))?)?$/.exec(path);
    if (!route) return failure(404, "no such route");
    const [, id, action] = route;
    if (method === "POST" && !(request.headers.get("content-type") ?? "").startsWith("application/json")) {
      return failure(415, "send JSON");
    }

    if (!id) {
      if (method !== "POST") return failure(405, "POST to start a conversation");
      const body = await json<{ agent?: string; context?: string; settings?: Record<string, unknown> }>(
        request,
      );
      const spec = options.agents.find((candidate) => candidate.id === body?.agent);
      if (!spec) return failure(400, `no agent "${String(body?.agent)}"`);
      try {
        const agent = await agentFor(spec);
        const session = await agent.newSession();
        // The page's saved choices, by kind ({model: "sonnet"}): applied where this agent still offers them,
        // the model first, since what else there is can depend on it (opencode's efforts are per model).
        const saved = Object.entries(body?.settings ?? {}).sort(
          ([a], [b]) => Number(b === "model") - Number(a === "model"),
        );
        for (const [kind, value] of saved) {
          const option = visible(session).find((candidate) => candidate.category === kind);
          if (
            option &&
            typeof value === "string" &&
            value !== option.current &&
            option.values.some((candidate) => candidate.value === value)
          ) {
            await session.setOption(option.id, value);
          }
        }
        const context = typeof body?.context === "string" ? body.context : "";
        const key = remember({
          session,
          context,
          used: Date.now(),
          busy: false,
          stopping: false,
          finished: Promise.resolve(),
        });
        return Response.json({ id: key, agent: agent.name, settings: visible(session) });
      } catch (error) {
        return failure(502, (error as Error).message);
      }
    }

    const conversation = conversations.get(id);
    if (!conversation) return failure(404, "no such conversation (the server may have restarted)");
    conversation.used = Date.now();

    if (!action) {
      if (method !== "DELETE") return failure(405, "DELETE to forget a conversation");
      forget(id);
      return new Response(null, { status: 204 });
    }
    if (method !== "POST") return failure(405, "POST");
    if (action === "cancel") {
      stop(conversation);
      return new Response(null, { status: 204 });
    }
    if (action === "settings") {
      const body = await json<{ id?: unknown; value?: unknown }>(request);
      const option = visible(conversation.session).find((candidate) => candidate.id === body?.id);
      if (!option) return failure(400, `no setting "${String(body?.id)}" to change here`);
      if (typeof body?.value !== "string") return failure(400, "no value");
      if (conversation.busy) return failure(409, "still answering: change it after");
      try {
        await conversation.session.setOption(option.id, body.value);
        return Response.json({ settings: visible(conversation.session) });
      } catch (error) {
        return failure(400, (error as Error).message);
      }
    }

    const body = await json<{ text?: unknown }>(request);
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    if (!text) return failure(400, "no text");
    if (conversation.busy && conversation.stopping) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        conversation.finished,
        new Promise((resolve) => (timer = setTimeout(resolve, STOP_WAIT_MS))),
      ]);
      clearTimeout(timer);
    }
    if (conversation.busy) return failure(409, "still answering the last message");
    conversation.busy = true;
    conversation.stopping = false;
    // What the conversation is about goes before its first message.
    const message = conversation.context ? `${conversation.context}\n\n${text}` : text;
    conversation.context = "";
    return new Response(answer(conversation, message), {
      headers: {
        "content-type": "application/x-ndjson; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }

  return {
    handle,
    close() {
      for (const starting of agents.values()) {
        starting.then((agent) => agent.close()).catch(() => {});
      }
      agents.clear();
      conversations.clear();
    },
  };
}

function stop(conversation: Conversation): void {
  if (!conversation.busy) return;
  conversation.stopping = true;
  conversation.session.cancel();
}

/** The answer as a stream of JSON lines; the page going away cancels it. */
function answer(conversation: Conversation, message: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let gone = false;
  let finish = () => {};
  conversation.finished = new Promise((resolve) => (finish = resolve));
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: WireEvent) => {
        if (gone) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          gone = true; // the reader went away meanwhile
        }
      };
      try {
        for await (const event of conversation.session.prompt(message)) send(event);
      } catch (error) {
        send({ type: "error", message: (error as Error).message });
      } finally {
        conversation.busy = false;
        finish();
        if (!gone) controller.close();
      }
    },
    cancel() {
      gone = true;
      stop(conversation);
    },
  });
}

async function json<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

function failure(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

let element: string | null = null;

/** element.ts as JavaScript: its types stripped by Node itself, once. */
function elementScript(): string {
  if (element === null) {
    const source = readFileSync(new URL("./element.ts", import.meta.url), "utf8");
    // stripTypeScriptTypes is still marked experimental (Node 24–26) and warns on first use; the warning
    // would only confuse the app's log, so it's silenced for this one call.
    const warn = process.emitWarning.bind(process);
    process.emitWarning = (() => {}) as typeof process.emitWarning;
    try {
      element = stripTypeScriptTypes(source);
    } finally {
      process.emitWarning = warn;
    }
  }
  return element;
}
