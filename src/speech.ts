// Speech to text on this computer: the engine for chatServer's `transcribe` option, so the panel's microphone
// works without sending anyone's voice anywhere. It runs transcribe.cpp (the engine of the Handy app: Whisper,
// Cohere Transcribe, Parakeet, Moonshine… as GGUF models, on the CPU or a GPU through Vulkan) from its npm
// package, which brings the native library prebuilt: nothing to compile, no server program to install.
//
//   const models = `${homedir()}/.local/share/acp-chat/models`;
//   const cohere = `${models}/cohere-transcribe-2.0-Q4_K_M.gguf`;
//   const transcribe = speech({
//     languageModels: { ar: cohere, en: cohere },
//     identify: `${models}/lang-id-voxlingua107-ecapa-Q8_0.gguf`,
//   });
//   chatServer({ …, transcribe, dictationLanguages: ["ar", "en"] });
//
// The model runs in a process of its own (./speech-worker.ts), started on the first dictation and kept with
// the model loaded, stopped after some idle minutes and on close. ffmpeg turns the browser's recording
// (webm/opus) into the 16 kHz mono samples the models read; the audio only ever lives in memory.
//
// Models: the GGUF files published under huggingface.co/handy-computer (each model's page has them by
// quantization; transcribe.cpp's release catalog lists their accuracy per language and speed). Some models
// detect the language themselves (Whisper: give it as `model`, for any language); others must be told it
// (Cohere Transcribe): give them as `languageModels`, with an `identify` model (VoxLingua107) to tell which of
// those languages a recording is in when the panel says Auto.

import { fork, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { modelDownloads, type ModelSource, type ModelsState } from "./models.ts";

/**
 * The engine's process: the TypeScript source here, or beside the built package (dist/, vp pack). An app that
 * bundles acp-chat gives `worker` instead: a copy of dist/speech-worker.mjs it ships, with transcribe-cpp
 * resolvable from that copy's folder (node_modules beside it, with koffi and the system's native packages).
 */
const WORKER =
  ["./speech-worker.ts", "./speech-worker.mjs"]
    .map((name) => new URL(name, import.meta.url))
    .find((url) => existsSync(url)) ?? new URL("./speech-worker.ts", import.meta.url);

/**
 * Speech to text: the audio as the browser recorded it, its type (audio/webm…), and a language if known. The
 * words, or the words and `fellBack`: the computer that should have written them down and didn't, so another
 * did (src/remote-speech.ts), which the panel says.
 */
export type Transcribe = (
  audio: Uint8Array,
  type: string,
  options?: { language?: string },
) => Promise<string | { text: string; fellBack?: string }>;

export type SpeechOptions = {
  /**
   * A transcribe.cpp model file (GGUF) for any language, which detects it itself (Whisper): for speech in a
   * language `languageModels` don't cover. Without it, Auto always picks one of theirs.
   */
  model?: string;
  /** Models for given languages ("ar", "en"…), used when the language is known: picked, or identified. */
  languageModels?: Record<string, string>;
  /**
   * A language identification model (GGUF): with Auto, it picks one of `languageModels`' languages (or, with
   * a `model`, none when it isn't sure enough: `model` then). Without it, Auto is the first language given.
   */
  identify?: string;
  /**
   * With a `model`: how sure the identification must be, as its share of the languages offered (0–1): 0.25.
   * Low on purpose:
   * the choice is only among those languages, and speech mixing them (Arabic with French words) scores lower;
   * speech plainly in another language still falls under it.
   */
  sureEnough?: number;
  /** "auto" (a GPU when there's one, else the CPU), "vulkan" or "cpu". */
  backend?: "auto" | "vulkan" | "cpu";
  /** The language to assume when the panel doesn't say ("en", "ar"…); else the model detects it. */
  language?: string;
  /** Minutes without dictation before the model is unloaded (freeing its memory): 10. */
  idleMinutes?: number;
  ffmpeg?: string;
  /**
   * The engine's script, when acp-chat is bundled into the app (so it isn't beside this code): a copy of the
   * package's dist/speech-worker.mjs, on disk (not inside an asar archive: its native libraries are loaded
   * from real paths). Forked with this process's Node (in Electron, its own executable, run as Node).
   */
  worker?: string;
  /**
   * Where each model file (by its path, as given above) can be downloaded from, with its sha256: the panel
   * then offers the download when a model isn't there, and nothing is fetched until the user asks.
   */
  sources?: Record<string, ModelSource>;
  log?: (line: string) => void;
};

/** The models' download, when `sources` are given: how it stands, and starting it. */
export type SpeechModels = { state(): ModelsState; start(): void };

/** The engine (the words: it never hands over to another), how to stop its process, and its models' download. */
export type Speech = ((
  audio: Uint8Array,
  type: string,
  options?: { language?: string },
) => Promise<string>) & { close(): void; models?: SpeechModels };

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

export function speech(options: SpeechOptions): Speech {
  const ffmpeg = options.ffmpeg ?? "ffmpeg";
  const byLanguage = options.languageModels ?? {};
  let worker: ChildProcess | null = null;
  const pending = new Map<number, Pending>();
  let next = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;

  const stop = () => {
    clearTimeout(idle);
    worker?.kill();
    worker = null;
  };

  function started(): ChildProcess {
    if (worker?.connected) return worker;
    const child = fork(options.worker ?? WORKER, [options.backend ?? "auto"], {
      serialization: "advanced",
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      // In Electron, fork starts Electron's executable: as a second app (Chromium's helper processes, a Dock
      // icon on macOS) unless told to run as Node
      ...(process.versions.electron ? { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } } : {}),
    });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => options.log?.(chunk.trimEnd()));
    child.on("message", (message: { id?: number; error?: string } & Record<string, unknown>) => {
      if (message.id === undefined) return;
      const waiting = pending.get(message.id);
      pending.delete(message.id);
      if (message.error !== undefined) waiting?.reject(new Error(message.error));
      else waiting?.resolve(message);
    });
    child.once("exit", (code, signal) => {
      const error = new Error(`the speech engine stopped (${signal ?? `exit ${code}`})`);
      for (const waiting of pending.values()) waiting.reject(error);
      pending.clear();
      if (worker === child) worker = null;
    });
    worker = child;
    return child;
  }

  function ask<T>(request: Record<string, unknown>): Promise<T> {
    const child = started();
    const id = next++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      child.send({ id, ...request });
    });
  }

  /**
   * The language to write it down in, and the model for it: picked, else identified among the languages with
   * a model of their own; unsure (or no identifier), the any-language model if there's one, else the first
   * language.
   */
  async function choose(
    pcm: Float32Array,
    picked: string | undefined,
  ): Promise<{ model: string; language?: string }> {
    const allowed = Object.keys(byLanguage);
    if (picked && picked !== "auto") {
      const model = byLanguage[picked] ?? options.model;
      if (!model) throw new Error(`no speech model for "${picked}"`);
      return { model, language: picked };
    }
    if (options.identify && allowed.length > 0) {
      const { code, share } = await ask<{ code: string | null; share: number }>({
        op: "identify",
        model: options.identify,
        pcm,
        allowed,
      });
      options.log?.(`speech: identified ${code} (${Math.round(share * 100)}% within ${allowed.join(", ")})`);
      if (code && byLanguage[code] && (!options.model || share >= (options.sureEnough ?? 0.25)))
        return { model: byLanguage[code], language: code };
    }
    if (options.model) return { model: options.model };
    const first = allowed[0];
    if (!first) throw new Error("no speech model given");
    return { model: byLanguage[first]!, language: first };
  }

  const transcribe = async (audio: Uint8Array, _type: string, request?: { language?: string }) => {
    clearTimeout(idle);
    try {
      const files = [options.model, ...Object.values(byLanguage), options.identify].filter(
        (file): file is string => !!file,
      );
      for (const file of files) if (!existsSync(file)) throw new Error(`no speech model at ${file}`);
      const pcm = await toPcm(ffmpeg, audio);
      const { model, language } = await choose(pcm, request?.language ?? options.language);
      const { text } = await ask<{ text: string }>({
        op: "transcribe",
        model,
        pcm,
        ...(language ? { language } : {}),
      });
      return (text ?? "").replace(/\s+/g, " ").trim();
    } finally {
      clearTimeout(idle);
      idle = setTimeout(stop, (options.idleMinutes ?? 10) * 60_000);
      idle.unref?.();
    }
  };
  const models = options.sources ? modelDownloads(options.sources, options.log) : undefined;
  return Object.assign(transcribe, { close: stop }, models ? { models } : {});
}

/** The recording as 16 kHz mono float samples, through ffmpeg (stdin to stdout: nothing on disk). */
function toPcm(ffmpeg: string, audio: Uint8Array): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpeg,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        "pipe:0",
        "-ar",
        "16000",
        "-ac",
        "1",
        "-f",
        "f32le",
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const out: Buffer[] = [];
    let problem = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => (problem += chunk));
    child.once("error", (error) =>
      reject(
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? new Error(`ffmpeg isn't installed ("${ffmpeg}")`)
          : error,
      ),
    );
    child.once("close", (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg: ${problem.trim() || `exit ${code}`}`));
      const bytes = Buffer.concat(out);
      // copied into a buffer of its own, aligned for floats
      const samples = new Float32Array(Math.floor(bytes.length / 4));
      new Uint8Array(samples.buffer).set(bytes.subarray(0, samples.length * 4));
      if (samples.length === 0) return reject(new Error("no sound in the recording"));
      resolve(samples);
    });
    child.stdin.on("error", () => {}); // ffmpeg may close its input early on a bad file: its exit says why
    child.stdin.end(audio);
  });
}
