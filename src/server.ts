// The chat over HTTP, for an app's own local server: the routes the page's <acp-chat> element (element.ts)
// talks to, as one handler on the web's Request / Response, so any server can call it (node:http through a
// small adapter, Vite's, Deno's, Electron's). Each agent is started when first asked for and kept for the
// conversations after.
//
//   GET    <prefix>agents                   the agents, and whether each is installed; whether speech to text is on
//   POST   <prefix>transcribe[?language=ar] audio (audio/*, 10 MB at most) → {text, fellBack?}: speech to text (with a
//                                            `transcribe` engine), in that language or the one detected; the
//                                            audio is never kept
//   GET    <prefix>transcribe/models        how the speech models stand: {missing (bytes), downloading?, error?}
//   POST   <prefix>transcribe/models        (JSON) start downloading the missing ones (speech's `sources`)
//   GET    <prefix>element.js               the <acp-chat> element, for pages without a build step (and the
//          <prefix>strings.ts, panel/*.ts   modules it imports: its words, its parts)
//   POST   <prefix>sessions                 {agent, context?, settings?, about?} → {id, agent, settings}: a new
//                                            conversation, with the settings the page may change
//   POST   <prefix>sessions/<id>/open       → {id, agent, settings, resumed}: a saved one, ready to go on
//   POST   <prefix>sessions/<id>/settings   {id, value} → {settings}: change one (its model, its effort)
//   POST   <prefix>sessions/<id>/agent      {agent, settings?} → {id, agent, settings}: go on with another agent,
//                                            which gets the chat so far (same chat, same history)
//   POST   <prefix>sessions/<id>/messages   {text, context?, label?, images?} → the answer, one JSON event per
//                                            line (WireEvent); `context`: what the page shows now (sent again
//                                            only when it changed); `label`: shown instead of the text;
//                                            `images`: [{mimeType, data (base64)}] to read with it
//   POST   <prefix>sessions/<id>/cancel     stops the answer
//   DELETE <prefix>sessions/<id>            forgets the conversation here (a saved one stays saved)
//   GET    <prefix>chats[?about=key]        the saved chats, the latest first (with a `store`)
//   GET    <prefix>chats/<id>               one, whole (and whether it's answering right now)
//   PATCH  <prefix>chats/<id>               {name?, pinned?}: rename it (null: its first question again), pin it
//   POST   <prefix>chats/order              {ids}: the pinned chats' order
//   DELETE <prefix>chats/<id>               deletes it
//   PATCH  <prefix>chats/<id>/apps/<part>   {data, text?}: what the app showed in an answer, changed (a card
//                                            applied)
//
// With a `store` (a folder), every conversation is saved as it goes (src/store.ts), and one asked for after
// a restart (or dropped here) is opened again: resumed by its agent when it can (it remembers everything),
// else started afresh with the chat so far given as text.
//
// The app's own tools can be served over HTTP by the app itself (a ToolServer with a `url`): each conversation
// calls them with an `x-acp-chat` header naming its chat, so a tool knows whose question it serves
// (`about(id)`) and can show something in the answer being written (`show(id, data)`: a proposal as a card,
// drawn by the page's `renderApp`).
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
  type Image,
  type SessionOption,
  type Setup,
} from "./agent.ts";
import { AnswerRecord, ChatStore, replay, type About, type Store, type StoredChat } from "./store.ts";
import type { SpeechModels, Transcribe } from "./speech.ts";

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
  /**
   * Where to save the chats: a folder, or the app's own Store; without it, a conversation lasts as long as
   * the server.
   */
  store?: string | Store;
  /**
   * Called when an answer starts; the function it returns, when the answer ends (stopped or failed too). For
   * work that must go on meanwhile: on Android, nodeapk's `busy` keeps the app running in the background.
   */
  answering?: () => (() => void) | void;
  /**
   * Speech to text for the panel's microphone (./speech.ts: transcribe.cpp, on this computer). Without it, no
   * microphone.
   * Stopped on close if it has a close().
   */
  transcribe?: Transcribe & { close?: () => void; models?: SpeechModels };
  /**
   * The languages the panel offers to pick for dictation (codes: "ar", "en"), beside "Auto" (detected). A
   * pick reaches the engine as its `language`; an engine may send those to a model of their own.
   */
  dictationLanguages?: string[];
};

/** Images sent with one message, at most, and the size of each (base64 characters: about 10 MB). */
const MAX_IMAGES = 8;
const MAX_IMAGE = 14_000_000;

/** One line of an answer: the agent's events, and an error when the answer couldn't finish. */
export type WireEvent =
  | ChatEvent
  | { type: "error"; message: string }
  /** Something the app shows in the answer (chatServer's `show`). */
  | { type: "app"; id: string; data: unknown };

/**
 * An agent as the panel lists it: `install`, where to get it, for one that isn't installed; `notRunning`: it is,
 * but what it needs isn't running (local: no model server).
 */
export type AgentInfo = {
  id: string;
  label: string;
  available: boolean;
  notRunning?: boolean;
  install?: string;
};

export type ChatServer = {
  /** The answer to a request under the prefix; null for any other request (not ours). */
  handle(request: Request): Promise<Response | null>;
  /**
   * Shows `data` in the answer the chat is writing (a tool's proposal, as a card the page draws); `text`
   * says it in words for an agent picking the chat up afresh. False when the chat isn't answering.
   */
  show(chatId: string, data: unknown, text?: string): boolean;
  /** What a chat is about (as the page said), for a tool serving it; undefined when unknown. */
  about(chatId: string): About | undefined;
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
  /** What the page showed with the last message, as sent: not sent again while it's the same. */
  shown: string;
  /** The answer being written: where `show` puts things. */
  writing: { send: (event: WireEvent) => void; record: AnswerRecord } | null;
};

/** How long a message waits for a stopped answer to end before it's refused as "still answering". */
const STOP_WAIT_MS = 15_000;

export function chatServer(options: ChatServerOptions): ChatServer {
  const prefix = options.prefix ?? "/chat/";
  const maxSessions = options.maxSessions ?? 50;
  const store: Store | null =
    typeof options.store === "string" ? new ChatStore(options.store) : (options.store ?? null);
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
    conversations.delete(id);
    conversation.session.agent.forget(conversation.session);
  }

  /** Which chat a session is for, for the app's HTTP tools. */
  const extras = (chatId: string) => ({ headers: { "x-acp-chat": chatId } });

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
      session = await agent.resumeSession(chat.session, extras(chat.id));
    } catch (error) {
      options.log?.(`${spec.label} couldn't resume chat ${chat.id}: ${(error as Error).message}`);
      session = await agent.newSession(extras(chat.id));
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
      shown: "",
      writing: null,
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
      const list: AgentInfo[] = await Promise.all(
        options.agents.map(async (spec) => {
          // findBin gives back the bare name when it found nothing
          const installed = isAbsolute(spec.command);
          const running = installed && spec.ready ? await spec.ready().catch(() => false) : true;
          return {
            id: spec.id,
            label: spec.label,
            available: installed && running,
            ...(installed && !running ? { notRunning: true } : {}),
            ...(spec.install ? { install: spec.install } : {}),
          };
        }),
      );
      return Response.json(
        {
          agents: list,
          transcribe: Boolean(options.transcribe),
          languages: options.transcribe ? (options.dictationLanguages ?? []) : [],
          // its models, when they can be downloaded: what's missing, a download under way
          ...(options.transcribe?.models ? { models: options.transcribe.models.state() } : {}),
        },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (path === "transcribe/models") {
      const models = options.transcribe?.models;
      if (!models) return failure(404, "no speech models to download here");
      if (method === "POST") {
        // JSON only: a form on another site can't start a 1.6 GB download
        if (!(request.headers.get("content-type") ?? "").startsWith("application/json"))
          return failure(415, "send JSON");
        models.start();
      } else if (method !== "GET") return failure(405, "GET or POST");
      return Response.json(models.state(), { headers: { "cache-control": "no-store" } });
    }
    if (path === "transcribe") {
      if (!options.transcribe) return failure(404, "no speech to text here");
      if (method !== "POST") return failure(405, "POST");
      // audio only: a page from another site can't send that without CORS, which this never grants
      const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (!/^audio\/[\w.+-]+$/.test(type))
        return failure(415, "send audio (audio/webm, audio/ogg, audio/wav…)");
      const audio = await bytes(request, MAX_AUDIO);
      if (audio === null) return failure(413, `${MAX_AUDIO / 1024 / 1024} MB of audio at most`);
      if (audio.length === 0) return failure(400, "no audio");
      try {
        const language = url.searchParams.get("language");
        const said = await options.transcribe(
          audio,
          type,
          language && /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(language) ? { language } : {},
        );
        return Response.json(typeof said === "string" ? { text: said } : said, {
          headers: { "cache-control": "no-store" },
        });
      } catch (error) {
        return failure(502, (error as Error).message);
      }
    }
    const module = path === "element.js" ? "element.ts" : PAGE_MODULE.test(path) ? path : null;
    if (method === "GET" && module) {
      const code = script(module);
      if (code === null) return failure(404, "no such module");
      return new Response(code, {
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
    const part = /^chats\/([0-9a-f-]{36})\/apps\/([0-9a-f-]{36})$/.exec(path);
    if (part) {
      if (!store) return failure(404, "chats aren't saved here");
      if (method !== "PATCH") return failure(405, "PATCH");
      if (!(request.headers.get("content-type") ?? "").startsWith("application/json"))
        return failure(415, "send JSON");
      const body = await json<{ data?: unknown; text?: unknown }>(request);
      if (!body || !("data" in body)) return failure(400, "no data");
      const [, chatId, partId] = part;
      // still being written: changed in the answer's record, saved with it when it ends
      const writing = conversations
        .get(chatId!)
        ?.writing?.record.parts.find((candidate) => "app" in candidate && candidate.id === partId);
      if (writing && "app" in writing) {
        writing.app = body.data;
        if (typeof body.text === "string") writing.said = body.text;
        return new Response(null, { status: 204 });
      }
      const changed = change(chatId!, (chat) => {
        for (const message of chat.messages) {
          const found =
            message.role === "agent" ? message.parts?.find((p) => "app" in p && p.id === partId) : undefined;
          if (!found || !("app" in found)) continue;
          found.app = body.data;
          if (typeof body.text === "string") found.said = body.text;
          return true;
        }
        return false;
      });
      return changed ? new Response(null, { status: 204 }) : failure(404, "no such part");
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
        const chatId = randomUUID();
        const agent = await agentFor(spec);
        const session = await agent.newSession(extras(chatId));
        await apply(session, body?.settings ?? {});
        const context = typeof body?.context === "string" ? body.context : "";
        const about: About | undefined =
          typeof body?.about?.key === "string"
            ? { key: body.about.key, label: typeof body.about.label === "string" ? body.about.label : "" }
            : undefined;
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
          shown: "",
          writing: null,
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
          const session = await agent.newSession(extras(id));
          await apply(session, body?.settings ?? {});
          conversation.session.agent.forget(conversation.session);
          conversation.session = session;
          conversation.shown = "";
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

    const body = await json<{ text?: unknown; context?: unknown; label?: unknown; images?: unknown }>(
      request,
    );
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    // What the page shows as this is asked (a page, a selection): the agent reads it first, the chat keeps
    // only what was typed.
    const now = typeof body?.context === "string" ? body.context.trim() : "";
    const label = typeof body?.label === "string" ? body.label.trim().slice(0, 200) : "";
    if (!text) return failure(400, "no text");
    const images = imagesOf(body?.images);
    if (typeof images === "string") return failure(400, images);
    if (images.length > 0) {
      const agent = conversation.session.agent;
      if (!agent.readsImages) return failure(400, `${agent.spec.label} doesn't read images`);
      const model = conversation.session.options.find((option) => option.category === "model");
      const current = model?.values.find((value) => value.value === model.current);
      if (current?.images === false)
        return failure(400, `${current.name} doesn't read images: choose a model that does`);
    }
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
    // then what the page shows now, unless the agent has it already.
    const shown = now === conversation.shown ? "" : now;
    const message = [conversation.context, shown, text].filter(Boolean).join("\n\n");
    conversation.context = "";
    conversation.shown = now;
    conversation.chat.messages.push({
      role: "user",
      text,
      ...(label ? { label } : {}),
      ...(images.length > 0 ? { images: images.length } : {}),
      at: Date.now(),
    });
    save(conversation.chat);
    const stream = answer(conversation, message, images, save, store !== null);
    const ended = options.answering?.();
    if (ended) void conversation.finished.then(ended);
    return new Response(stream, {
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
    show(chatId, data, text) {
      const writing = conversations.get(chatId)?.writing;
      if (!writing) return false;
      const id = randomUUID();
      writing.record.app(id, data, text);
      writing.send({ type: "app", id, data });
      return true;
    },
    about(chatId) {
      return conversations.get(chatId)?.chat.about;
    },
    close() {
      options.transcribe?.close?.();
      for (const starting of agents.values()) {
        starting.then((agent) => agent.close()).catch(() => {});
      }
      agents.clear();
      conversations.clear();
    },
  };
}

/** A recording's size limit: some minutes of opus, far more than a message needs. */
const MAX_AUDIO = 10 * 1024 * 1024;

/** A request's body, unless it's over `max` bytes (null then: read no further). */
async function bytes(request: Request, max: number): Promise<Uint8Array | null> {
  if (Number(request.headers.get("content-length") ?? 0) > max) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      void reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

/** The images of a message, checked: an error message when they aren't right. */
function imagesOf(raw: unknown): Image[] | string {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return "images: a list";
  if (raw.length > MAX_IMAGES) return `${MAX_IMAGES} images at most`;
  const images: Image[] = [];
  for (const item of raw as { mimeType?: unknown; data?: unknown }[]) {
    if (typeof item?.mimeType !== "string" || !/^image\/(png|jpeg|gif|webp)$/.test(item.mimeType))
      return "images: PNG, JPEG, GIF or WebP";
    if (typeof item.data !== "string" || !/^[A-Za-z0-9+/]+=*$/.test(item.data)) return "images: base64 data";
    if (item.data.length > MAX_IMAGE) return "an image is too big (10 MB at most)";
    images.push({ mimeType: item.mimeType, data: item.data });
  }
  return images;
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
  images: Image[],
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
      conversation.writing = { send, record };
      try {
        for await (const event of conversation.session.prompt(message, images)) {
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
        conversation.writing = null;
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

const scripts = new Map<string, string>();

/**
 * The element built into one file, put here by the package's build (tools/embed-element.ts, after vp pack), so
 * an app that bundles acp-chat serves the panel with nothing to copy. In the sources, only the marker the build
 * replaces (the panel is then built from element.ts as it's asked for).
 */
const BUILT_ELEMENT: string = "%%acp-chat: the element, embedded by tools/embed-element.ts%%";

/** The element's own modules, as it imports them (nothing else under src/ is served). */
const PAGE_MODULE = /^(?:strings|panel\/[a-z]+)\.ts$/;

/**
 * One of the page's files (element.ts and the modules it imports) as JavaScript: its types stripped by Node
 * itself, once. Null when there's no such file.
 */
function script(file: string): string | null {
  if (file === "element.ts" && !BUILT_ELEMENT.startsWith("%%acp-chat")) return BUILT_ELEMENT;
  let code = scripts.get(file);
  if (code === undefined) {
    let source: string;
    try {
      source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
    } catch {
      // the published package: the element built into one file beside this one (vp pack), served as it is
      if (file !== "element.ts") return null;
      try {
        code = readFileSync(new URL("./element.mjs", import.meta.url), "utf8");
      } catch {
        return null;
      }
      scripts.set(file, code);
      return code;
    }
    // stripTypeScriptTypes is still marked experimental (Node 24–26) and warns on first use; the warning
    // would only confuse the app's log, so it's silenced for this one call.
    const warn = process.emitWarning.bind(process);
    process.emitWarning = (() => {}) as typeof process.emitWarning;
    try {
      code = stripTypeScriptTypes(source);
    } finally {
      process.emitWarning = warn;
    }
    scripts.set(file, code);
  }
  return code;
}
