// Speech to text on this computer: the engine for chatServer's `transcribe` option, so the panel's microphone
// works without sending anyone's voice anywhere. It runs transcribe.cpp (the engine of the Handy app: Whisper,
// Cohere Transcribe, Parakeet, Moonshine… as GGUF models, on the CPU or a GPU through Vulkan) from its npm
// package, which brings the native library prebuilt: nothing to compile, no server program to install.
//
//   const transcribe = speech({ model: `${homedir()}/.local/share/acp-chat/models/whisper-large-v3-turbo-Q4_K_M.gguf` });
//   chatServer({ …, transcribe });
//
// The model runs in a process of its own (./speech-worker.ts), started on the first dictation and kept with
// the model loaded, stopped after some idle minutes and on close. ffmpeg turns the browser's recording
// (webm/opus) into the 16 kHz mono samples the models read; the audio only ever lives in memory.
//
// Models: the GGUF files published under huggingface.co/handy-computer (each model's page has them by
// quantization; transcribe.cpp's release catalog lists their accuracy per language and speed). Whisper
// detects the language itself; some (Cohere Transcribe) need it given: the panel's choice, or `language`.

import { fork, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";

/** Speech to text: the audio as the browser recorded it, its type (audio/webm…), and a language if known. */
export type Transcribe = (audio: Uint8Array, type: string, options?: { language?: string }) => Promise<string>;

export type SpeechOptions = {
  /** A transcribe.cpp model file (GGUF). */
  model: string;
  /** "auto" (a GPU when there's one, else the CPU), "vulkan" or "cpu". */
  backend?: "auto" | "vulkan" | "cpu";
  /** The language to assume when the panel doesn't say ("en", "ar"…); else the model detects it. */
  language?: string;
  /** Minutes without dictation before the model is unloaded (freeing its memory): 10. */
  idleMinutes?: number;
  ffmpeg?: string;
  log?: (line: string) => void;
};

/** The engine, and how to stop its process (chatServer's close does it). */
export type Speech = Transcribe & { close(): void };

/** How long a model may take to load before the first dictation gives up. */
const LOAD_MS = 120_000;

type Pending = { resolve: (text: string) => void; reject: (error: Error) => void };

export function speech(options: SpeechOptions): Speech {
  const ffmpeg = options.ffmpeg ?? "ffmpeg";
  let worker: { process: ChildProcess; ready: Promise<void> } | null = null;
  const pending = new Map<number, Pending>();
  let next = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;

  const stop = () => {
    clearTimeout(idle);
    worker?.process.kill();
    worker = null;
  };

  function start(): Promise<void> {
    if (worker && worker.process.connected) return worker.ready;
    if (!existsSync(options.model)) return Promise.reject(new Error(`no speech model at ${options.model}`));
    const child = fork(new URL("./speech-worker.ts", import.meta.url), [options.model, options.backend ?? "auto"], {
      serialization: "advanced",
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => options.log?.(chunk.trimEnd()));
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the speech model didn't load within ${LOAD_MS / 1000}s`)), LOAD_MS);
      child.on("message", (message: { ready?: boolean; backend?: string; failed?: string; id?: number; text?: string; error?: string }) => {
        if (message.ready) {
          clearTimeout(timer);
          options.log?.(`speech model loaded (${message.backend})`);
          resolve();
        } else if (message.failed !== undefined) {
          clearTimeout(timer);
          reject(new Error(`the speech model couldn't load: ${message.failed}`));
        } else if (message.id !== undefined) {
          const waiting = pending.get(message.id);
          pending.delete(message.id);
          if (message.error !== undefined) waiting?.reject(new Error(message.error));
          else waiting?.resolve((message.text ?? "").replace(/\s+/g, " ").trim());
        }
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        const error = new Error(`the speech engine stopped (${signal ?? `exit ${code}`})`);
        reject(error);
        for (const waiting of pending.values()) waiting.reject(error);
        pending.clear();
        if (worker?.process === child) worker = null;
      });
    });
    worker = { process: child, ready };
    ready.catch(() => stop());
    return ready;
  }

  const transcribe = async (audio: Uint8Array, _type: string, request?: { language?: string }) => {
    clearTimeout(idle);
    try {
      const [pcm] = await Promise.all([toPcm(ffmpeg, audio), start()]);
      const id = next++;
      const language = request?.language ?? options.language;
      return await new Promise<string>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker!.process.send({ id, pcm, ...(language && language !== "auto" ? { language } : {}) });
      });
    } finally {
      clearTimeout(idle);
      idle = setTimeout(stop, (options.idleMinutes ?? 10) * 60_000);
      idle.unref?.();
    }
  };
  return Object.assign(transcribe, { close: stop });
}

/** The recording as 16 kHz mono float samples, through ffmpeg (stdin to stdout: nothing on disk). */
function toPcm(ffmpeg: string, audio: Uint8Array): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpeg,
      ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-ar", "16000", "-ac", "1", "-f", "f32le", "pipe:1"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const out: Buffer[] = [];
    let problem = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => (problem += chunk));
    child.once("error", (error) =>
      reject(
        (error as NodeJS.ErrnoException).code === "ENOENT" ? new Error(`ffmpeg isn't installed ("${ffmpeg}")`) : error,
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
