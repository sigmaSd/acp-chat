// The speech models, fetched when the user asks (the panel's microphone offers it): an app gives speech() where
// each model file comes from (`sources`), and nothing is downloaded until the user says so. Each file goes
// to <file>.part as it comes, its sha256 computed on the way, and takes its name only when the whole of it is
// there with the expected checksum: a model is either there and right, or not there.

import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";

/** Where a model file comes from: an https URL, its sha256 (hex), and its size in bytes when known. */
export type ModelSource = { url: string; sha256: string; bytes?: number };

/** How the speech models stand, for the panel. */
export type ModelsState = {
  /** Bytes still to download: 0 when every model is here. */
  missing: number;
  /** A download under way: bytes done of total. */
  downloading?: { done: number; total: number };
  /** Why the last download stopped. */
  error?: string;
};

/** The models of `sources` (by file), fetched on demand, one download at a time. */
export function modelDownloads(sources: Record<string, ModelSource>, log?: (line: string) => void) {
  for (const [file, source] of Object.entries(sources)) {
    // https, or this computer (a test's own server)
    if (!/^(?:https:\/\/|http:\/\/(?:127\.0\.0\.1|localhost)[:/])/.test(source.url))
      throw new Error(`${file}: its source must be an https URL`);
    if (!/^[0-9a-f]{64}$/.test(source.sha256)) throw new Error(`${file}: sha256 must be 64 hex digits`);
  }
  let running: { done: number; total: number } | null = null;
  let error: string | undefined;

  const missing = () => Object.entries(sources).filter(([file]) => !existsSync(file));

  return {
    state(): ModelsState {
      const left = missing();
      const bytes = left.reduce((sum, [, source]) => sum + (source.bytes ?? 0), 0);
      return {
        missing: left.length === 0 ? 0 : Math.max(bytes, 1), // a size unknown still counts as missing
        ...(running ? { downloading: { ...running } } : {}),
        ...(error ? { error } : {}),
      };
    },
    /** Starts fetching what's missing (if not already): the state says how it goes. */
    start(): void {
      if (running) return;
      const todo = missing();
      if (todo.length === 0) return;
      error = undefined;
      running = { done: 0, total: todo.reduce((sum, [, source]) => sum + (source.bytes ?? 0), 0) };
      const progress = running;
      void (async () => {
        try {
          for (const [file, source] of todo) {
            log?.(`speech: downloading ${source.url}`);
            await fetchModel(file, source, (bytes) => (progress.done += bytes));
            log?.(`speech: ${file} downloaded, checksum right`);
          }
        } catch (failure) {
          error = (failure as Error).message;
          log?.(`speech: download stopped: ${error}`);
        } finally {
          running = null;
        }
      })();
    },
  };
}

/** One file: streamed to <file>.part, checked, renamed. */
async function fetchModel(file: string, source: ModelSource, got: (bytes: number) => void): Promise<void> {
  mkdirSync(dirname(file), { recursive: true });
  const part = `${file}.part`;
  const response = await fetch(source.url, { redirect: "follow" });
  if (!response.ok || !response.body)
    throw new Error(`${source.url}: ${response.status} ${response.statusText}`);
  const hash = createHash("sha256");
  const out = createWriteStream(part);
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      hash.update(chunk);
      if (!out.write(chunk)) await new Promise((resolve) => out.once("drain", resolve));
      got(chunk.length);
    }
    await new Promise<void>((resolve, reject) =>
      out.end((failure?: Error | null) => (failure ? reject(failure) : resolve())),
    );
  } catch (failure) {
    out.destroy();
    rmSync(part, { force: true });
    throw failure;
  }
  const sum = hash.digest("hex");
  if (sum !== source.sha256) {
    rmSync(part, { force: true });
    throw new Error(`${file}: checksum ${sum}, expected ${source.sha256}; not kept`);
  }
  renameSync(part, file);
}
