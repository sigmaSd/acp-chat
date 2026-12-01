// Saved chats: one JSON file per conversation in a folder the app chooses (chatServer's `store`), written as
// it goes (each message, each answer), so a reload, a "New chat" or a restart loses nothing. Each file
// holds what the page shows (the messages, the answers with their tool calls) and what it takes to go on:
// the agent, its own session id (to resume it), what the conversation was about, the settings used.
//
// They hold what the user asked and what the tools answered, so the files are readable by the user only.

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type StoredTool = {
  title: string;
  status: string;
  input?: Record<string, unknown>;
  output?: string;
};

export type StoredMessage =
  | { role: "user"; text: string; at: number }
  | {
      role: "agent";
      text: string;
      tools: StoredTool[];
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
  created: number;
  updated: number;
  messages: StoredMessage[];
};

/** A saved chat in a list. */
export type ChatSummary = {
  id: string;
  agent: string;
  about?: About;
  /** Its first question. */
  title: string;
  created: number;
  updated: number;
  messages: number;
};

const ID = /^[0-9a-f-]{36}$/;

export class ChatStore {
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

  /** The saved chats, the latest first; only those about `about` when given. */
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
      const first = chat.messages.find((message) => message.role === "user");
      chats.push({
        id: chat.id,
        agent: chat.agent,
        ...(chat.about ? { about: chat.about } : {}),
        title: first ? first.text.replace(/\s+/g, " ").slice(0, 120) : "(nothing asked)",
        created: chat.created,
        updated: chat.updated,
        messages: chat.messages.length,
      });
    }
    return chats.sort((a, b) => b.updated - a.updated);
  }

  delete(id: string): void {
    if (ID.test(id)) rmSync(join(this.folder, `${id}.json`), { force: true });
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
    if (message.role === "user") lines.push("", `User: ${message.text}`);
    else
      lines.push(
        "",
        `You answered: ${message.text || "(nothing)"}${message.stopped ? ` [${message.stopped}]` : ""}`,
      );
  }
  return lines.join("\n");
}
