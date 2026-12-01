// Saved chats: one JSON file per conversation in a folder the app chooses (chatServer's `store`), written as
// it goes (each message, each answer), so a reload, a "New chat" or a restart loses nothing. Each file
// holds what the page shows (the messages, the answers with their tool calls) and what it takes to go on:
// the agent, its own session id (to resume it), what the conversation was about, the settings used.
//
// They hold what the user asked and what the tools answered, so the files are readable by the user only.
//
// An app that keeps its chats elsewhere (each with the record it's about, say) gives chatServer its own
// `Store` instead of a folder.

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type StoredTool = {
  title: string;
  status: string;
  input?: Record<string, unknown>;
  output?: string;
};

/**
 * An answer in the order it came: text, tool calls, more text. A text followed by a tool call is a step
 * (the agent saying what it's about to look up), not the answer.
 */
export type AnswerPart =
  | { text: string; step?: boolean }
  | { tool: StoredTool }
  /**
   * Something the app showed in the answer (chatServer's `show`: a proposal its tool made, as a card): its
   * data, drawn by the page; `said` says it in words, for an agent picking the chat up afresh.
   */
  | { app: unknown; id: string; said?: string };

export type StoredMessage =
  | {
      role: "user";
      text: string;
      /** Shown instead of the text (a ready-made question's name); the agent got the text. */
      label?: string;
      /** How many images went with it (they're not kept). */
      images?: number;
      at: number;
    }
  | {
      role: "agent";
      /** The answer itself: its text, without the steps. */
      text: string;
      tools: StoredTool[];
      /** Everything, in order (chats saved before had only `text` and `tools`). */
      parts?: AnswerPart[];
      /** How it ended when not normally: "cancelled", or the error. */
      stopped?: string;
      at: number;
    };

/** What a conversation is about, as the app says (a day, a card): to find it again and to show it. */
export type About = { key: string; label: string };

export type StoredChat = {
  id: string;
  /** The agent's id (claude, codex, opencode). */
  agent: string;
  /** The agent's own id for the conversation, to resume it. */
  session: string;
  about?: About;
  /** What the app gave the agent before the first message. */
  context: string;
  /** The model and effort used last, by kind ({model: "sonnet"}). */
  settings: Record<string, string>;
  /** A name the user gave it (else it goes by its first question). */
  name?: string;
  /** Pinned: its place among the pinned chats, which come first. */
  pinned?: number;
  created: number;
  updated: number;
  messages: StoredMessage[];
};

/** A saved chat in a list. */
export type ChatSummary = {
  id: string;
  agent: string;
  about?: About;
  /** Its name, else its first question. */
  title: string;
  /** Whether the user named it (the title is then its name). */
  named: boolean;
  pinned?: number;
  /** Still answering (the server says, when it lists them). */
  answering?: boolean;
  created: number;
  updated: number;
  messages: number;
};

/** Where chats are kept: a folder (ChatStore), or the app's own place for them. */
export interface Store {
  /** Writes the chat, whole. Throwing is reported in the server's log; the chat goes on. */
  save(chat: StoredChat): void;
  /** One chat by its id, or null. */
  get(id: string): StoredChat | null;
  /** The saved chats: the pinned ones first, in their order, then the latest first; only those about `about` when given. */
  list(about?: string): ChatSummary[];
  delete(id: string): void;
}

const ID = /^[0-9a-f-]{36}$/;

/** A chat in a list: its title, its first question (or its name). */
export function summary(chat: StoredChat): ChatSummary {
  const first = chat.messages.find((message) => message.role === "user");
  const asked = first ? (first.label ?? first.text) : "";
  return {
    id: chat.id,
    agent: chat.agent,
    ...(chat.about ? { about: chat.about } : {}),
    title: chat.name || (asked ? asked.replace(/\s+/g, " ").slice(0, 120) : "(nothing asked)"),
    named: Boolean(chat.name),
    ...(chat.pinned !== undefined ? { pinned: chat.pinned } : {}),
    created: chat.created,
    updated: chat.updated,
    messages: chat.messages.length,
  };
}

/** Chats in a list's order: the pinned ones first, in their order, then the latest first. */
export function inOrder(chats: ChatSummary[]): ChatSummary[] {
  return chats.sort((a, b) => {
    if (a.pinned !== undefined || b.pinned !== undefined) {
      if (a.pinned === undefined) return 1;
      if (b.pinned === undefined) return -1;
      return a.pinned - b.pinned;
    }
    return b.updated - a.updated;
  });
}

export class ChatStore implements Store {
  readonly folder: string;

  constructor(folder: string) {
    this.folder = folder;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  }

  /** Writes the chat (whole, then renamed into place: a crash never leaves half a file). */
  save(chat: StoredChat): void {
    if (!ID.test(chat.id)) throw new Error(`not a chat id: ${chat.id}`);
    const file = join(this.folder, `${chat.id}.json`);
    writeFileSync(`${file}.tmp`, `${JSON.stringify(chat)}\n`, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  get(id: string): StoredChat | null {
    if (!ID.test(id)) return null;
    try {
      return JSON.parse(readFileSync(join(this.folder, `${id}.json`), "utf8")) as StoredChat;
    } catch {
      return null; // none, or not readable
    }
  }

  /** The saved chats: the pinned ones first, in their order, then the latest first; only those about `about` when given. */
  list(about?: string): ChatSummary[] {
    let names: string[];
    try {
      names = readdirSync(this.folder).filter((name) => name.endsWith(".json"));
    } catch {
      return [];
    }
    const chats: ChatSummary[] = [];
    for (const name of names) {
      const chat = this.get(name.slice(0, -".json".length));
      if (!chat || (about !== undefined && chat.about?.key !== about)) continue;
      chats.push(summary(chat));
    }
    return inOrder(chats);
  }

  delete(id: string): void {
    if (ID.test(id)) rmSync(join(this.folder, `${id}.json`), { force: true });
  }
}

/**
 * An answer as it comes, put in order: a new message, or text after a tool call, starts a new text part;
 * a text part followed by a tool call becomes a step. The panel shows an answer by the same rule
 * (element.ts, AnswerView).
 */
export class AnswerRecord {
  readonly parts: AnswerPart[] = [];
  #message: string | undefined;
  #tools = new Map<string, StoredTool>();

  text(text: string, messageId?: string): void {
    const last = this.parts.at(-1);
    const sameMessage = messageId === undefined || this.#message === undefined || messageId === this.#message;
    if (last && "text" in last && sameMessage) last.text += text;
    else this.parts.push({ text });
    if (messageId !== undefined) this.#message = messageId;
  }

  /** A tool call or an update to one (only what changed is given). */
  tool(id: string, update: Partial<StoredTool>): void {
    const known = this.#tools.get(id);
    if (known) {
      for (const [key, value] of Object.entries(update)) {
        if (value !== undefined && value !== "") (known as Record<string, unknown>)[key] = value;
      }
      return;
    }
    this.#stepBefore();
    const tool: StoredTool = { title: update.title ?? "", status: update.status ?? "" };
    if (update.input) tool.input = update.input;
    if (update.output !== undefined) tool.output = update.output;
    this.#tools.set(id, tool);
    this.parts.push({ tool });
  }

  refused(title: string): void {
    this.#stepBefore();
    this.parts.push({ tool: { title, status: "refused" } });
  }

  /** Something the app showed (a card); the text before it stays the answer's. */
  app(id: string, data: unknown, said?: string): void {
    this.parts.push({ app: data, id, ...(said ? { said } : {}) });
  }

  /** The answer's own text: the text parts that aren't steps. */
  get answer(): string {
    return this.parts
      .flatMap((part) => ("text" in part && !part.step ? [part.text.trim()] : []))
      .filter(Boolean)
      .join("\n\n");
  }

  get tools(): StoredTool[] {
    return this.parts.flatMap((part) => ("tool" in part ? [part.tool] : []));
  }

  #stepBefore(): void {
    const last = this.parts.at(-1);
    if (last && "text" in last) last.step = true;
  }
}

/**
 * The chat so far as text, for an agent that doesn't remember it (it couldn't resume): what it was about,
 * then each exchange, the answers as they were (tool results only as the answers quote them).
 */
export function replay(chat: StoredChat): string {
  const lines = [
    "This conversation is being picked up again, by an agent that doesn't remember it. Here it is so far;",
    "carry on from there.",
  ];
  if (chat.context) lines.push("", "What it was about:", chat.context);
  for (const message of chat.messages) {
    if (message.role === "user") {
      const images = message.images ? ` [${message.images} image(s), not kept]` : "";
      lines.push("", `User: ${message.text}${images}`);
      continue;
    }
    // the answer, and what the app showed with it, in order
    const said = message.parts
      ? message.parts
          .flatMap((part) =>
            "text" in part && !part.step
              ? [part.text.trim()]
              : "app" in part && part.said
                ? [`[${part.said}]`]
                : [],
          )
          .filter(Boolean)
          .join("\n\n")
      : message.text;
    lines.push("", `You answered: ${said || "(nothing)"}${message.stopped ? ` [${message.stopped}]` : ""}`);
  }
  return lines.join("\n");
}
