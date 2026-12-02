// The speech models, downloaded when the user asks: kept only whole and with the expected checksum, the state
// saying how it goes, and the server's routes for the panel.

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { modelDownloads } from "../src/models.ts";
import { chatServer } from "../src/server.ts";
import type { Speech } from "../src/speech.ts";

const folder = mkdtempSync(join(tmpdir(), "acp-chat-models-"));
const model = Buffer.from("a speech model, as far as this test cares ".repeat(2000));
const sha256 = createHash("sha256").update(model).digest("hex");
let server: Server;
let base = "";

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === "/model.gguf") {
      response.writeHead(200, { "content-length": model.length });
      response.end(model);
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(() => {
  server.close();
  rmSync(folder, { recursive: true, force: true });
});

async function settled(downloads: ReturnType<typeof modelDownloads>) {
  for (let n = 0; n < 200 && downloads.state().downloading; n++) await new Promise((r) => setTimeout(r, 10));
  return downloads.state();
}

test("models: nothing fetched until asked; then kept whole, with its checksum", async () => {
  const file = join(folder, "models", "a.gguf");
  const downloads = modelDownloads({ [file]: { url: `${base}/model.gguf`, sha256, bytes: model.length } });
  expect(downloads.state()).toEqual({ missing: model.length });
  expect(existsSync(file)).toBe(false);
  downloads.start();
  expect(downloads.state().downloading?.total).toBe(model.length);
  expect(await settled(downloads)).toEqual({ missing: 0 });
  expect(readFileSync(file).equals(model)).toBe(true);
  expect(existsSync(`${file}.part`)).toBe(false);
});

test("models: a file that isn't what was expected isn't kept, and the state says why", async () => {
  const file = join(folder, "b.gguf");
  const downloads = modelDownloads({ [file]: { url: `${base}/model.gguf`, sha256: "0".repeat(64) } });
  downloads.start();
  const state = await settled(downloads);
  expect(state.missing).toBeGreaterThan(0);
  expect(state.error).toMatch(/checksum/);
  expect(existsSync(file)).toBe(false);
  expect(existsSync(`${file}.part`)).toBe(false);
  const gone = modelDownloads({ [join(folder, "c.gguf")]: { url: `${base}/nothing`, sha256 } });
  gone.start();
  expect((await settled(gone)).error).toMatch(/404/);
});

test("models: only from https (or this computer), with a real sha256", () => {
  expect(() => modelDownloads({ x: { url: "http://example.com/m.gguf", sha256 } })).toThrow(/https/);
  expect(() => modelDownloads({ x: { url: "https://example.com/m.gguf", sha256: "abc" } })).toThrow(/sha256/);
});

test("server: the models' state with the agents; a download started only by a JSON post", async () => {
  let started = 0;
  const transcribe = Object.assign(async () => "", {
    close() {},
    models: { state: () => ({ missing: started ? 0 : 42 }), start: () => void started++ },
  }) as Speech;
  const chat = chatServer({
    agents: [],
    cwd: folder,
    setup: { instructions: "", toolServers: [] },
    transcribe,
  });
  const call = (path: string, init?: RequestInit) => chat.handle(new Request(`http://x/chat/${path}`, init));
  try {
    expect(await (await call("agents"))!.json()).toMatchObject({ transcribe: true, models: { missing: 42 } });
    expect(await (await call("transcribe/models"))!.json()).toEqual({ missing: 42 });
    const form = await call("transcribe/models", {
      method: "POST",
      body: "a=1",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(form!.status).toBe(415);
    expect(started).toBe(0);
    const posted = await call("transcribe/models", {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json" },
    });
    expect(await posted!.json()).toEqual({ missing: 0 });
    expect(started).toBe(1);
  } finally {
    chat.close();
  }
  const plain = chatServer({ agents: [], cwd: folder, setup: { instructions: "", toolServers: [] } });
  expect((await plain.handle(new Request("http://x/chat/transcribe/models")))!.status).toBe(404);
  plain.close();
});
