// The speech engine's own process (started by ./speech.ts): it loads one transcribe.cpp model (GGUF) and
// transcribes what it's sent, one at a time, so a long transcription never stalls the chat server. Messages
// over Node's IPC channel (advanced serialization, so the audio travels as a Float32Array):
//
//   in   { id, pcm: Float32Array (16 kHz mono), language?: string }
//   out  { ready: true, backend } once the model is loaded, or { failed: message }
//        { id, text, language } or { id, error }

import { TranscribeModel } from "transcribe-cpp";

type Request = { id: number; pcm: Float32Array; language?: string };

const send = (message: unknown) => process.send?.(message);
const [model, backend = "auto"] = process.argv.slice(2);

let loaded: TranscribeModel;
try {
  loaded = await TranscribeModel.load(model!, { backend: backend as "auto" });
  send({ ready: true, backend: (loaded as unknown as { device?: { name?: string } }).device?.name ?? backend });
} catch (error) {
  send({ failed: (error as Error).message });
  process.exit(1);
}

let queue: Promise<unknown> = Promise.resolve();
process.on("message", (message: Request) => {
  queue = queue.then(async () => {
    try {
      const result = await loaded.transcribe(message.pcm, message.language ? { language: message.language } : {});
      send({ id: message.id, text: result.text, language: result.language });
    } catch (error) {
      send({ id: message.id, error: (error as Error).message });
    }
  });
});
// the server went away: so does this
process.on("disconnect", () => {
  loaded.dispose();
  process.exit(0);
});
