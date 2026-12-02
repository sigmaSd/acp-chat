// The speech engine's own process (started by ./speech.ts): it loads transcribe.cpp models (GGUF) as they're
// first asked for and keeps them, and works through requests one at a time, so a long transcription never
// stalls the chat server. Messages over Node's IPC channel (advanced serialization, so the audio travels as a
// Float32Array of 16 kHz mono samples):
//
//   in   { id, op: "transcribe", model, pcm, language? }   → { id, text, language }
//        { id, op: "identify", model, pcm, allowed }        → { id, code, share } (share: how sure, within allowed)
//   out  { id, error } when it fails
//
// transcribe-cpp is an optional dependency of acp-chat (about 70 MB of native libraries): an app that offers
// dictation installs it. Without it, each request says so.

import type { TranscribeModel } from "transcribe-cpp";

type Request =
  | { id: number; op: "transcribe"; model: string; pcm: Float32Array; language?: string }
  | { id: number; op: "identify"; model: string; pcm: Float32Array; allowed: string[] };

const backend = (process.argv[2] ?? "auto") as "auto";
const models = new Map<string, Promise<TranscribeModel>>();
const send = (message: unknown) => process.send?.(message);

/** The engine, loaded on the first request. */
let engine: Promise<typeof import("transcribe-cpp")> | undefined;
const loadEngine = () =>
  (engine ??= import("transcribe-cpp").catch((error: NodeJS.ErrnoException) => {
    engine = undefined;
    throw error.code === "ERR_MODULE_NOT_FOUND" && /transcribe-cpp/.test(error.message)
      ? new Error(
          "dictation needs transcribe-cpp, which isn't installed with this app (npm install transcribe-cpp)",
        )
      : error;
  }));

function model(file: string): Promise<TranscribeModel> {
  let loading = models.get(file);
  if (!loading) {
    loading = loadEngine().then(({ TranscribeModel }) => TranscribeModel.load(file, { backend }));
    models.set(file, loading);
    loading.catch(() => models.delete(file)); // tried again next time
  }
  return loading;
}

let queue: Promise<unknown> = Promise.resolve();
process.on("message", (request: Request) => {
  queue = queue.then(async () => {
    try {
      const loaded = await model(request.model);
      if (request.op === "identify") {
        const session = loaded.createLangIdSession();
        try {
          const result = await session.run(request.pcm, { allowed: request.allowed });
          send({ id: request.id, code: result.code, share: result.allowedMass });
        } finally {
          session.dispose();
        }
      } else {
        const result = await loaded.transcribe(
          request.pcm,
          request.language ? { language: request.language } : {},
        );
        send({ id: request.id, text: result.text, language: result.language });
      }
    } catch (error) {
      send({ id: request.id, error: (error as Error).message });
    }
  });
});
send({ ready: true });
// the server went away: so does this
process.on("disconnect", () => {
  void Promise.all(models.values())
    .then((loaded) => loaded.forEach((m) => m.dispose()))
    .catch(() => {})
    .finally(() => process.exit(0));
});
