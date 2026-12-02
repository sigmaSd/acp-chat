// transcribe-cpp is optional: the speech engine's process, where it can't be found, answers each request by
// saying it isn't installed (rather than dying at its first line).

import { fork } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, test } from "vite-plus/test";

// outside the repository: no node_modules above it to find transcribe-cpp in
const folder = mkdtempSync(join(tmpdir(), "acp-chat-speech-worker-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

test("speech worker: without transcribe-cpp, each request says it isn't installed", async () => {
  const worker = join(folder, "speech-worker.ts");
  copyFileSync(fileURLToPath(new URL("../src/speech-worker.ts", import.meta.url)), worker);
  const child = fork(worker, ["cpu"], {
    serialization: "advanced",
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  try {
    const answer = await new Promise<{ id?: number; error?: string }>((resolve, reject) => {
      child.on("message", (message: { ready?: boolean; id?: number; error?: string }) => {
        if (message.ready)
          child.send({
            id: 1,
            op: "transcribe",
            model: join(folder, "none.gguf"),
            pcm: new Float32Array(16),
          });
        else resolve(message);
      });
      child.once("exit", (code) => reject(new Error(`the worker stopped (${code})`)));
    });
    expect(answer).toEqual({ id: 1, error: expect.stringContaining("needs transcribe-cpp") });
  } finally {
    child.kill();
  }
});
