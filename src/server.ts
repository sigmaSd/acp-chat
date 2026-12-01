// The chat over HTTP, for an app's own local server: the routes the page's <acp-chat> element (element.ts)
// talks to, as one handler on the web's Request / Response, so any server can call it (node:http through a
// small adapter, Vite's, Deno's, Electron's). Each agent is started when first asked for and kept for the
// conversations after.
//
//   GET    <prefix>agents                   the agents, and whether each is installed
//   GET    <prefix>element.js               the <acp-chat> element, for pages without a build step
//   POST   <prefix>sessions                 {agent, context?, settings?, about?} → {id, agent, settings}: a new
//                                            conversation, with the settings the page may change
//   POST   <prefix>sessions/<id>/open       → {id, agent, settings, resumed}: a saved one, ready to go on
//   POST   <prefix>sessions/<id>/settings   {id, value} → {settings}: change one (its model, its effort)
//   POST   <prefix>sessions/<id>/agent      {agent, settings?} → {id, agent, settings}: go on with another agent,
//                                            which gets the chat so far (same chat, same history)
//   POST   <prefix>sessions/<id>/messages   {text, context?} → the answer, one JSON event per line (WireEvent);
//                                            `context`: what the page shows now, for this message only
//   POST   <prefix>sessions/<id>/cancel     stops the answer
//   DELETE <prefix>sessions/<id>            forgets the conversation here (a saved one stays saved)
//   GET    <prefix>chats[?about=key]        the saved chats, the latest first (with a `store`)
//   GET    <prefix>chats/<id>               one, whole (and whether it's answering right now)
//   PATCH  <prefix>chats/<id>               {name?, pinned?}: rename it (null: its first question again), pin it
//   POST   <prefix>chats/order              {ids}: the pinned chats' order
//   DELETE <prefix>chats/<id>               deletes it
//
// With a `store` (a folder), every conversation is saved as it goes (src/store.ts), and one asked for after
// a restart (or dropped here) is opened again: resumed by its agent when it can (it remembers everything),
// else started afresh with the chat so far given as text.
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
import { AnswerRecord, ChatStore, replay, type About, type StoredChat } from "./store.ts";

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
  /** Conversations kept open at most; past it, the least recently used is closed (a saved one stays saved). */
  maxSessions?: number;
  /**
   * Which kinds of session setting the page may see and change (SessionOption.category): by default the
   * model and the effort. Never "mode": that's where an agent's permissions live.
   */
  settings?: string[];
  /** A folder to save the chats in; without it, a conversation lasts as long as the server. */
  store?: string;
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
  /** Goes before the next message: what the chat is about, or the chat so far when picked up afresh. */
  context: string;
  used: number;
  busy: boolean;
  /** Asked to stop: the agent confirms a moment later, and the answer ends then. */
  stopping: boolean;
  finished: Promise<void>;
  /** As saved (with a store). */
  chat: StoredChat;
};

/** How long a message waits for a stopped answer to end before it's refused as "still answering". */
const STOP_WAIT_MS = 15_000;

export function chatServer(options: ChatServerOptions): ChatServer {
  const prefix = options.prefix ?? "/chat/";
  const maxSessions = options.maxSessions ?? 50;
  const store = options.store ? new ChatStore(options.store) : null;
  const agents = new Map<string, Promise<Agent>>();
  const conversations = new Map<string, Conversation>();
  const opening = new Map<string, Promise<{ conversation: Conversation; resumed: boolean }>>();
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

  /** The saved choices, by kind ({model: "sonnet"}), applied where the agent offers them, the model first. */
  async function apply(session: Session, settings: Record<string, unknown>): Promise<void> {
    // the model first: what else there is can depend on it (opencode's efforts are per model)
    const ordered = Object.entries(settings).sort(
      ([a], [b]) => Number(b === "model") - Number(a === "model"),
    );
    for (const [kind, value] of ordered) {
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
  }

  function keep(id: string, conversation: Conversation): void {
    conversations.set(id, conversation);
    while (conversations.size > maxSessions) {
      let oldest: [string, number] | null = null;
      for (const [key, value] of conversations) {
        if (!value.busy && (!oldest || value.used < oldest[1])) oldest = [key, value.used];
      }
      if (!oldest) break;
      forget(oldest[0]);
    }
  }

  function forget(id: string): void {
    const conversation = conversations.get(id);
    if (!conversation) return;
    stop(conversation);
    conversation.session.agent.forget(conversation.session);
    conversations.delete(id);
  }

  /**
   * Changes a saved chat's name or pin: in the conversation open here too (its next save would put the old
   * one back otherwise), without moving it up the list as a new message would. `edit` says if it changed.
   */
  function change(id: string, edit: (chat: StoredChat) => boolean): boolean {
    if (!store) return false;
    const chat = conversations.get(id)?.chat ?? store.get(id);
    // a chat nothing was asked in has no file, and gets none
    if (!chat || chat.messages.length === 0 || !edit(chat)) return false;
    try {
      store.save(chat);
    } catch (error) {
      options.log?.(`chat ${chat.id} not saved: ${(error as Error).message}`);
    }
    return true;
  }

  function save(chat: StoredChat): void {
    // a chat nothing was asked in isn't worth a file
    if (!store || chat.messages.length === 0) return;
    chat.updated = Date.now();
    try {
      store.save(chat);
    } catch (error) {
      options.log?.(`chat ${chat.id} not saved: ${(error as Error).message}`);
    }
  }

  /** The conversation for an id: open here, or saved and opened again (resumed, else replayed). */
  async function conversationFor(
    id: string,
  ): Promise<{ conversation: Conversation; resumed: boolean } | null> {
    const open = conversations.get(id);
    // its agent stopped (crashed, or closed): the saved chat is opened again with a new one
    if (open && !open.busy && !open.session.agent.running) forget(id);
    else if (open) return { conversation: open, resumed: true };
    const chat = store?.get(id);
    if (!chat) return null;
    let reopening = opening.get(id);
    if (!reopening) {
      reopening = reopen(chat);
      opening.set(id, reopening);
      void reopening.catch(() => {}).finally(() => opening.delete(id));
    }
    return reopening;
  }

  async function reopen(chat: StoredChat): Promise<{ conversation: Conversation; resumed: boolean }> {
    const spec = options.agents.find((candidate) => candidate.id === chat.agent);
    if (!spec) throw new Error(`no agent "${chat.agent}" here any more`);
    const agent = await agentFor(spec);
    let session: Session;
    let context = "";
    let resumed = true;
    try {
      session = await agent.resumeSession(chat.session);
    } catch (error) {
      options.log?.(`${spec.label} couldn't resume chat ${chat.id}: ${(error as Error).message}`);
      session = await agent.newSession();
      context = replay(chat);
      resumed = false;
      chat.session = session.id;
    }
    await apply(session, chat.settings);
    const conversation: Conversation = {
      session,
      context,
      used: Date.now(),
      busy: false,
      stopping: false,
      finished: Promise.resolve(),
      chat,
    };
    keep(chat.id, conversation);
    return { conversation, resumed };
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

    if (path === "chats/order") {
      if (!store) return failure(404, "chats aren't saved here");
      if (method !== "POST") return failure(405, "POST");
      if (!(request.headers.get("content-type") ?? "").startsWith("application/json"))
        return failure(415, "send JSON");
      const body = await json<{ ids?: unknown }>(request);
      if (!Array.isArray(body?.ids)) return failure(400, "no ids");
      body.ids.forEach((id, place) => {
        if (typeof id === "string")
          change(id, (chat) => chat.pinned !== undefined && ((chat.pinned = place), true));
      });
      return new Response(null, { status: 204 });
    }
    const saved = /^chats(?:\/([0-9a-f-]{36}))?$/.exec(path);
    if (saved) {
      if (!store) return failure(404, "chats aren't saved here");
      const [, id] = saved;
      if (!id) {
        if (method !== "GET") return failure(405, "GET");
        const about = url.searchParams.get("about") ?? undefined;
        const chats = store
          .list(about)
          .map((chat) => ({ ...chat, answering: conversations.get(chat.id)?.busy ?? false }));
        return Response.json({ chats }, { headers: { "cache-control": "no-store" } });
      }
      if (method === "PATCH") {
        if (!(request.headers.get("content-type") ?? "").startsWith("application/json"))
          return failure(415, "send JSON");
        const body = await json<{ name?: unknown; pinned?: unknown }>(request);
        const changed = change(id, (chat) => {
          if (body && "name" in body) {
            const name = typeof body.name === "string" ? body.name.trim().slice(0, 200) : "";
            if (name) chat.name = name;
            else delete chat.name;
          }
          if (typeof body?.pinned === "boolean") {
            if (!body.pinned) delete chat.pinned;
            else if (chat.pinned === undefined) {
              // at the end of the pinned ones
              const places = store
                .list()
                .flatMap((other) => (other.pinned !== undefined ? [other.pinned] : []));
              chat.pinned = places.length > 0 ? Math.max(...places) + 1 : 0;
            }
          }
          return true;
        });
        return changed ? new Response(null, { status: 204 }) : failure(404, "no such chat");
      }
      if (method === "GET") {
        const chat = store.get(id);
        return chat
          ? Response.json(
              { chat, open: conversations.has(id), answering: conversations.get(id)?.busy ?? false },
              { headers: { "cache-control": "no-store" } },
            )
          : failure(404, "no such chat");
      }
      if (method === "DELETE") {
        forget(id);
        store.delete(id);
        return new Response(null, { status: 204 });
      }
      return failure(405, "GET, PATCH or DELETE");
    }

    const route = /^sessions(?:\/([0-9a-f-]{36})(?:\/(messages|cancel|settings|open|agent))?)?$/.exec(path);
    if (!route) return failure(404, "no such route");
    const [, id, action] = route;
    if (method === "POST" && !(request.headers.get("content-type") ?? "").startsWith("application/json")) {
      return failure(415, "send JSON");
    }

    if (!id) {
      if (method !== "POST") return failure(405, "POST to start a conversation");
      const body = await json<{
        agent?: string;
        context?: string;
        settings?: Record<string, unknown>;
        about?: { key?: unknown; label?: unknown };
      }>(request);
      const spec = options.agents.find((candidate) => candidate.id === body?.agent);
      if (!spec) return failure(400, `no agent "${String(body?.agent)}"`);
      try {
        const agent = await agentFor(spec);
        const session = await agent.newSession();
        await apply(session, body?.settings ?? {});
        const context = typeof body?.context === "string" ? body.context : "";
        const about: About | undefined =
          typeof body?.about?.key === "string"
            ? { key: body.about.key, label: typeof body.about.label === "string" ? body.about.label : "" }
            : undefined;
        const chatId = randomUUID();
        const now = Date.now();
        keep(chatId, {
          session,
          context,
          used: now,
          busy: false,
          stopping: false,
          finished: Promise.resolve(),
          chat: {
            id: chatId,
            agent: spec.id,
            session: session.id,
            ...(about ? { about } : {}),
            context,
            settings: settingsOf(session),
            created: now,
            updated: now,
            messages: [],
          },
        });
        return Response.json({ id: chatId, agent: agent.name, settings: visible(session) });
      } catch (error) {
        return failure(502, (error as Error).message);
      }
    }

    if (method === "DELETE" && !action) {
      forget(id);
      return new Response(null, { status: 204 });
    }
    if (method !== "POST") return failure(405, "POST");
    if (action === "cancel") {
      const open = conversations.get(id);
      if (open) stop(open);
      return new Response(null, { status: 204 });
    }

    let found: Awaited<ReturnType<typeof conversationFor>>;
    try {
      found = await conversationFor(id);
    } catch (error) {
      return failure(502, (error as Error).message);
    }
    if (!found) return failure(404, "no such conversation (the server may have restarted)");
    const { conversation } = found;
    conversation.used = Date.now();

    if (action === "open") {
      return Response.json({
        id,
        agent: conversation.session.agent.name,
        settings: visible(conversation.session),
        resumed: found.resumed,
      });
    }
    if (action === "agent") {
      const body = await json<{ agent?: unknown; settings?: Record<string, unknown> }>(request);
      const spec = options.agents.find((candidate) => candidate.id === body?.agent);
      if (!spec) return failure(400, `no agent "${String(body?.agent)}"`);
      if (conversation.busy) return failure(409, "still answering: switch after");
      if (spec.id !== conversation.chat.agent) {
        try {
          const agent = await agentFor(spec);
          const session = await agent.newSession();
          await apply(session, body?.settings ?? {});
          conversation.session.agent.forget(conversation.session);
          conversation.session = session;
          // the new agent knows nothing of it: the chat so far goes before the next message
          conversation.context =
            conversation.chat.messages.length > 0 ? replay(conversation.chat) : conversation.chat.context;
          conversation.chat.agent = spec.id;
          conversation.chat.session = session.id;
          conversation.chat.settings = settingsOf(session);
          save(conversation.chat);
        } catch (error) {
          return failure(502, (error as Error).message);
        }
      }
      return Response.json({
        id,
        agent: conversation.session.agent.name,
        settings: visible(conversation.session),
      });
    }
    if (action === "settings") {
      const body = await json<{ id?: unknown; value?: unknown }>(request);
      const option = visible(conversation.session).find((candidate) => candidate.id === body?.id);
      if (!option) return failure(400, `no setting "${String(body?.id)}" to change here`);
      if (typeof body?.value !== "string") return failure(400, "no value");
      if (conversation.busy) return failure(409, "still answering: change it after");
      try {
        await conversation.session.setOption(option.id, body.value);
        conversation.chat.settings = settingsOf(conversation.session);
        save(conversation.chat);
        return Response.json({ settings: visible(conversation.session) });
      } catch (error) {
        return failure(400, (error as Error).message);
      }
    }

    const body = await json<{ text?: unknown; context?: unknown }>(request);
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    // What the page shows as this is asked (a page, a selection): the agent reads it first, the chat keeps
    // only what was typed.
    const now = typeof body?.context === "string" ? body.context.trim() : "";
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
    // What the conversation is about (or the chat so far, picked up afresh) goes before the next message,
    // then what the page shows now.
    const message = [conversation.context, now, text].filter(Boolean).join("\n\n");
    conversation.context = "";
    conversation.chat.messages.push({ role: "user", text, at: Date.now() });
    save(conversation.chat);
    return new Response(answer(conversation, message, save, store !== null), {
      headers: {
        "content-type": "application/x-ndjson; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }

  /** The settings the page may change, as kind → value, to save with the chat. */
  function settingsOf(session: Session): Record<string, string> {
    return Object.fromEntries(visible(session).map((option) => [option.category, option.current]));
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

/**
 * The answer as a stream of JSON lines, saved with the chat when it ends. The page going away (closed,
 * reloaded, another page) stops it, unless chats are saved (`kept`): then it finishes, and the page finds it
 * in the chat when it comes back. Stop asks for itself (the cancel route).
 */
function answer(
  conversation: Conversation,
  message: string,
  save: (chat: StoredChat) => void,
  kept: boolean,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let gone = false;
  let finish = () => {};
  conversation.finished = new Promise((resolve) => (finish = resolve));
  const record = new AnswerRecord();
  let stopped: string | undefined;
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
        for await (const event of conversation.session.prompt(message)) {
          send(event);
          if (event.type === "text") record.text(event.text, event.messageId);
          else if (event.type === "tool") {
            record.tool(event.id, {
              title: event.title,
              status: event.status,
              input: event.input,
              output: event.output,
            });
          } else if (event.type === "refused") record.refused(event.title);
          else if (event.type === "end" && event.stopReason !== "end_turn") stopped = event.stopReason;
        }
      } catch (error) {
        stopped = (error as Error).message;
        send({ type: "error", message: stopped });
      } finally {
        conversation.chat.messages.push({
          role: "agent",
          text: record.answer,
          tools: record.tools,
          parts: record.parts,
          ...(stopped ? { stopped } : {}),
          at: Date.now(),
        });
        save(conversation.chat);
        conversation.busy = false;
        finish();
        if (!gone) controller.close();
      }
    },
    cancel() {
      gone = true;
      if (!kept) stop(conversation);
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
