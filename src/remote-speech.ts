// Voice to the speech model on the user's main PC: a `transcribe` engine for chatServer that posts the recording
// to llamatop's gateway on another of the user's computers (OpenAI's /v1/audio/transcriptions), found through
// Tailscale like the local agent's models (src/local-models.ts): the user's own online computers (phones and
// tablets skipped), asked without a key (llamatop's "Your own devices don't need the key"), the first whose
// gateway lists a speech model (`meta.kind: "transcribe"`). The laptop then writes down speech as well as the PC
// does, without a model of its own.
//
//   chatServer({ …, transcribe: remote(speech({ languageModels: … })) });
//
// An app where there's no `tailscale` command (a phone's: nodeapk) names the computer instead (`computer`: its
// address, "http://pc", or null while none is set), and that one is asked.
//
// When that computer is off, doesn't answer in time, or fails, the engine given (transcribe.cpp here,
// src/speech.ts) writes it down instead, and the answer says so (`fellBack`: the computer that didn't), which
// the panel shows; with none given, the error is the answer. Where it went is said only then.

import { cliTailscale, devices, type TailscaleRunner } from "@sigmasd/tailnet";
import type { SpeechModels, Transcribe } from "./speech.ts";

export type RemoteSpeechOptions = {
  /** llamatop's port on the other computers: 9931. */
  port?: number;
  /** How long the other computer may take to write a recording down before this one does (ms): 30 000. */
  timeout?: number;
  /**
   * The computer to ask, instead of looking on Tailscale: its address ("http://pc", no port), or null while
   * there's none (then `fallback`, if any). Asked again each time it's needed: it can change.
   */
  computer?: () => string | null;
  /** The `tailscale` command (tests pass a fake). */
  tailscale?: TailscaleRunner;
  log?: (line: string) => void;
};

/** A speech model found on another computer: its gateway (".../v1"), the model's id, the computer's name. */
type Found = { url: string; model: string; device: string };

/** Tailscale's names for the systems of phones and tablets: no llamatop there. */
const HANDHELD = /^(android|ios|ipados)$/i;
/** How long a computer found is asked again without looking (ms). */
const KEEP = 60_000;

/** The engine: the other computer's speech model first, then `fallback` (this computer's), if given. */
export function remote(
  fallback?: Transcribe & { close?: () => void; models?: SpeechModels },
  options: RemoteSpeechOptions = {},
): Transcribe & { close: () => void; models?: SpeechModels } {
  const port = options.port ?? 9931;
  const run = options.tailscale ?? cliTailscale;
  let found: { at: number; target: Found } | null = null;
  /** The last computer that wrote one down: said when it's gone and this one writes instead. */
  let last: string | null = null;

  async function find(): Promise<Found | null> {
    if (found && Date.now() - found.at < KEEP) return found.target;
    found = null;
    const candidates: { name: string; base: string }[] = options.computer
      ? [options.computer()].flatMap((at) =>
          at ? [{ name: new URL(at).hostname, base: at.replace(/\/+$/, "") }] : [],
        )
      : (await devices(run))
          .filter((d) => d.online && !HANDHELD.test(d.os) && d.ips.length > 0)
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((d) => {
            const ip = d.ips[0]!;
            return { name: d.name, base: `http://${ip.includes(":") ? `[${ip}]` : ip}` };
          });
    const each = await Promise.all(
      candidates.map(async (d): Promise<Found | null> => {
        const url = `${d.base}:${port}/v1`;
        try {
          const response = await fetch(`${url}/models`, { signal: AbortSignal.timeout(1500) });
          if (!response.ok) return null;
          const listed = ((await response.json()) as { data?: { id?: unknown; meta?: { kind?: unknown } }[] })
            .data;
          const speech = listed?.find((m) => m?.meta?.kind === "transcribe" && typeof m.id === "string");
          return speech ? { url, model: speech.id as string, device: d.name } : null;
        } catch {
          return null; // no llamatop there, or not let in from the tailnet
        }
      }),
    );
    const target = each.find((t): t is Found => t !== null) ?? null;
    if (target) found = { at: Date.now(), target };
    return target;
  }

  async function post(target: Found, audio: Uint8Array, type: string, language?: string): Promise<string> {
    const form = new FormData();
    const extension = (type.split("/")[1] ?? "webm").split(/[;+]/)[0];
    form.set("file", new Blob([new Uint8Array(audio)], { type }), `recording.${extension}`);
    form.set("model", target.model);
    if (language && language !== "auto") form.set("language", language);
    const response = await fetch(`${target.url}/audio/transcriptions`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(options.timeout ?? 30_000),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
      throw new Error(body?.error?.message ?? `${response.status} ${response.statusText}`);
    }
    const { text } = (await response.json()) as { text?: unknown };
    return (typeof text === "string" ? text : "").replace(/\s+/g, " ").trim();
  }

  const transcribe = async (audio: Uint8Array, type: string, request?: { language?: string }) => {
    const target = await find().catch(() => null);
    let gone = target ? null : last;
    if (target) {
      try {
        const text = await post(target, audio, type, request?.language);
        last = target.device;
        options.log?.(`speech: written down on ${target.device}`);
        return text;
      } catch (error) {
        found = null;
        gone = target.device;
        options.log?.(`speech: ${target.device} didn't write it down (${(error as Error).message})`);
        if (!fallback) throw new Error(`${target.device}: ${(error as Error).message}`, { cause: error });
      }
    }
    if (!fallback) throw new Error("no speech model on your other computers (llamatop's speech to text)");
    const said = await fallback(audio, type, request);
    if (!gone) return said;
    return { text: typeof said === "string" ? said : said.text, fellBack: gone };
  };
  return Object.assign(
    transcribe,
    { close: () => fallback?.close?.() },
    fallback?.models ? { models: fallback.models } : {},
  );
}
