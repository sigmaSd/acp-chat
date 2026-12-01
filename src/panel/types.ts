// What a page gives the <acp-chat> panel and gets from it (element.ts re-exports them), and the panel's own
// helper for its words.

import type { Strings } from "../strings.ts";

/** Fills in one of the panel's words. */
export type Say = (key: keyof Strings, values?: Record<string, string | number>) => string;

/** A ref the page knows, as a link. */
export type Cite = (ref: string) => { href: string; title?: string } | null;

/**
 * Words the page links where they're written: every match of `pattern` (in the answer's text, escaped as
 * HTML) whose `link` isn't null.
 */
export type Refs = { pattern: RegExp; link: (match: string) => { href: string; title?: string } | null };

/** What the page says of a passage: found (ok) or not, in a few words, maybe with a link (http(s) or #…). */
export type Verdict = { ok: boolean; note: string; href?: string; title?: string };
// (an empty note shows the mark alone: ✓, its title saying more)

/**
 * Checks a right-to-left passage of a finished answer against `sources`, what the answer's tools returned
 * (as text). Null: nothing to say (not a quote).
 */
export type Check = (passage: string, sources: string[]) => Verdict | null;

/** A tool call as known so far: each update adds to what came before. */
export type ToolEvent = {
  id: string;
  title: string;
  status: string;
  input?: Record<string, unknown>;
  output?: string;
};

/**
 * The page's own words for a tool call ("💊 Drugs: amoxicillin"): a string to show instead of the call's name
 * and arguments, "" to hide it (a card shows it already), null to leave it as it is.
 */
export type DescribeTool = (tool: ToolEvent) => string | null | undefined;

/** Where something the app showed is drawn, and what the page can do with it. */
export type AppContext = {
  /** Shown as it comes (true), or from the history (false: what it proposed may no longer apply). */
  live: boolean;
  /** When it was shown (ms), as saved: a page can treat an old one differently. */
  at: number;
  /**
   * Saves a change to it with the chat (a card applied: what was done), and `said`, what it is now in
   * words for an agent picking the chat up afresh. Fails when the chat isn't saved.
   */
  update(data: unknown, said?: string): Promise<void>;
};

/** Draws what the app showed in an answer (chatServer's `show`: a tool's proposal, as a card). */
export type RenderApp = (data: unknown, context: AppContext) => Node | null;

/** A message sent by the page: shown as `label` if given; `images` go with it, for the agent to read. */
export type SendOptions = { label?: string; images?: Blob[] };
