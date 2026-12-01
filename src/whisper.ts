// Speech to text with a local Whisper: the engine for chatServer's `transcribe` option, so the panel's
// microphone works without sending anyone's voice anywhere. It runs whisper.cpp's own server (whisper-server)
// on 127.0.0.1, started the first time someone dictates and kept with its model loaded (loading takes a few
// seconds; a short message then takes about as long to transcribe), stopped after some idle minutes and on
// close. The browser records webm/opus; ffmpeg turns it into the 16 kHz mono wav whisper.cpp reads. The
// audio only ever lives in memory.
//
//   const transcribe = whisper({ model: `${homedir()}/.local/share/acp-chat/whisper/ggml-large-v3-turbo-q5_0.bin` });
//   chatServer({ …, transcribe });
//
// whisper.cpp: Fedora's whisper-cpp package, or a build of github.com/ggml-org/whisper.cpp. Models: the
// ggml-*.bin files of huggingface.co/ggerganov/whisper.cpp (large-v3-turbo handles English and Arabic well).

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { findBin } from "./agents.ts";

/** Speech to text: the audio as the browser recorded it, and its type (audio/webm…), to text. */
export type Transcribe = (audio: Uint8Array, type: string) => Promise<string>;

export type WhisperOptions = {
  /** A whisper.cpp model file (ggml-*.bin). */
  model: string;
  /** whisper.cpp's server: else the first of whisper-server, whisper-cpp-server found on PATH. */
  command?: string;
  ffmpeg?: string;
  /** The language spoken ("en", "ar"…), or "auto" to let Whisper tell (the default). */
  language?: string;
  /** Words to expect (names, terms): Whisper spells them better when it's been shown them. */
  prompt?: string;
  /** CPU threads for whisper.cpp; by default its own choice. */
  threads?: number;
  /** Minutes without dictation before the server stops (freeing the model's memory): 10. */
  idleMinutes?: number;
  log?: (line: string) => void;
};

/** The engine, and how to stop its server (chatServer's close does it when given the engine). */
export type Whisper = Transcribe & { close(): void };

/** How long the model may take to load before the first dictation gives up. */
const START_MS = 120_000;

export function whisper(options: WhisperOptions): Whisper {
  const command = options.command ?? findCommand();
  const ffmpeg = options.ffmpeg ?? "ffmpeg";
  let server: { process: ChildProcess; port: number; ready: Promise<void> } | null = null;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  const stop = () => {
    clearTimeout(idle);
    server?.process.kill();
    server = null;
  };

  async function start(): Promise<{ port: number }> {
    if (server && server.process.exitCode === null && server.process.signalCode === null) {
      await server.ready;
      return server;
    }
    if (!existsSync(options.model)) throw new Error(`no Whisper model at ${options.model}`);
    const port = await freePort();
    const child = spawn(
      command,
      [
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "-m",
        options.model,
        "-l",
        options.language ?? "auto",
        ...(options.threads ? ["-t", String(options.threads)] : []),
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    child.stderr!.setEncoding("utf8");
    let lastLines = "";
    child.stderr!.on("data", (chunk: string) => {
      lastLines = (lastLines + chunk).slice(-2000);
      options.log?.(chunk.trimEnd());
    });
    const failed = new Promise<never>((_, reject) => {
      child.once("error", (error) =>
        reject(
          new Error(
            (error as NodeJS.ErrnoException).code === "ENOENT"
              ? `whisper.cpp's server isn't installed ("${command}"; on Fedora: sudo dnf install whisper-cpp)`
              : `can't start ${command}: ${error.message}`,
          ),
        ),
      );
      child.once("exit", (code, signal) =>
        reject(
          new Error(
            `${command} stopped (${signal ?? `exit ${code}`}): ${lastLines.trim().split("\n").at(-1) ?? ""}`,
          ),
        ),
      );
    });
    const ready = Promise.race([waitFor(port), failed]);
    server = { process: child, port, ready };
    try {
      await ready;
    } catch (error) {
      stop();
      throw error;
    }
    return server;
  }

  async function run(audio: Uint8Array): Promise<string> {
    const { port } = await start();
    const wav = await toWav(ffmpeg, audio);
    const form = new FormData();
    form.append("file", new Blob([wav], { type: "audio/wav" }), "speech.wav");
    form.append("response_format", "json");
    form.append("temperature", "0");
    if (options.language && options.language !== "auto") form.append("language", options.language);
    if (options.prompt) form.append("prompt", options.prompt);
    const response = await fetch(`http://127.0.0.1:${port}/inference`, { method: "POST", body: form });
    if (!response.ok) throw new Error(`whisper-server: ${response.status} ${await response.text()}`);
    const { text } = (await response.json()) as { text?: string };
    return (text ?? "").replace(/\s+/g, " ").trim();
  }

  const transcribe = (audio: Uint8Array) => {
    clearTimeout(idle);
    // one at a time: whisper.cpp works through them in turn anyway
    const done = queue.then(() => run(audio));
    queue = done.catch(() => {});
    void queue.then(() => {
      clearTimeout(idle);
      idle = setTimeout(stop, (options.idleMinutes ?? 10) * 60_000);
      idle.unref?.();
    });
    return done;
  };
  return Object.assign(transcribe, { close: stop });
}

/** whisper.cpp's server under the names it's installed as. */
function findCommand(): string {
  for (const name of ["whisper-server", "whisper-cpp-server"]) {
    const found = findBin(name);
    if (found !== name) return found;
  }
  return "whisper-server";
}

/** A port nothing listens on, from the system. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

/** Until the server answers (it does once its model is loaded). */
async function waitFor(port: number): Promise<void> {
  const until = Date.now() + START_MS;
  while (Date.now() < until) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`whisper-server didn't start within ${START_MS / 1000}s`);
}

/** The recording as 16 kHz mono 16-bit wav, through ffmpeg (stdin to stdout: nothing on disk). */
function toWav(ffmpeg: string, audio: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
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
        "-c:a",
        "pcm_s16le",
        "-f",
        "wav",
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
    child.once("close", (code) =>
      code === 0
        ? resolve(copy(Buffer.concat(out)))
        : reject(new Error(`ffmpeg: ${problem.trim() || `exit ${code}`}`)),
    );
    child.stdin.on("error", () => {}); // ffmpeg may close its input early on a bad file: its exit says why
    child.stdin.end(audio);
  });
}

/** The bytes in an ArrayBuffer of their own (what Blob wants; a Buffer may share a bigger one). */
function copy(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes.length);
  out.set(bytes);
  return out;
}
