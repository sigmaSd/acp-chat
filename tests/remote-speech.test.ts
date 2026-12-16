// Voice to another computer's speech model (src/remote-speech.ts): a fake `tailscale` and a fake llamatop gateway
// on 127.0.0.1, this computer's engine a fake too.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "vite-plus/test";
import { remote } from "../src/remote-speech.ts";
import { chatServer } from "../src/server.ts";

const ME = 7953;
const tailscale = (peers: Record<string, { online: boolean; os?: string; user?: number }>) => () =>
  Promise.resolve(
    JSON.stringify({
      BackendState: "Running",
      Self: { DNSName: "laptop.tail1.ts.net.", TailscaleIPs: ["100.64.0.1"], UserID: ME },
      Peer: Object.fromEntries(
        Object.entries(peers).map(([name, p]) => [
          name,
          {
            DNSName: `${name}.tail1.ts.net.`,
            TailscaleIPs: ["127.0.0.1"],
            UserID: p.user ?? ME,
            OS: p.os ?? "linux",
            Online: p.online,
          },
        ]),
      ),
    }),
  );

/** llamatop's gateway with a speech model: what it was sent, and how it answers. */
async function gateway(answer: { status?: number; text?: string; slow?: boolean } = {}) {
  const heard: { model: unknown; language: unknown; type: string; bytes: number; key?: string }[] = [];
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        if (req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(
            JSON.stringify({
              data: [
                { id: "Qwen4", meta: { kind: "chat" } },
                { id: "cohere-transcribe", meta: { kind: "transcribe", ready: true } },
              ],
            }),
          );
        }
        const form = await new Response(Buffer.concat(chunks), {
          headers: { "content-type": req.headers["content-type"] ?? "" },
        }).formData();
        const file = form.get("file") as Blob;
        heard.push({
          model: form.get("model"),
          language: form.get("language"),
          type: file.type,
          bytes: file.size,
          key: req.headers.authorization,
        });
        if (answer.slow) return; // never answers
        res.writeHead(answer.status ?? 200, { "content-type": "application/json" });
        res.end(
          answer.status
            ? JSON.stringify({ error: { message: "no ffmpeg on pc" } })
            : JSON.stringify({ text: answer.text ?? "  hello   from the pc " }),
        );
      })();
    });
  });
  await new Promise<void>((done) => srv.listen(0, "127.0.0.1", () => done()));
  return {
    port: (srv.address() as AddressInfo).port,
    heard,
    close: () => new Promise<void>((done) => srv.close(() => done())),
  };
}

const audio = new Uint8Array([1, 2, 3, 4]);
const here = Object.assign(() => Promise.resolve("hello from here"), { close: () => {} });

test("remote speech: the PC's speech model writes it down, sent as a recording with the language, no key", async () => {
  const pc = await gateway();
  try {
    const transcribe = remote(here, {
      port: pc.port,
      tailscale: tailscale({ pc: { online: true }, "redmi-14c": { online: true, os: "android" } }),
    });
    expect(await transcribe(audio, "audio/webm;codecs=opus", { language: "ar" })).toBe("hello from the pc");
    expect(pc.heard).toEqual([
      {
        model: "cohere-transcribe",
        language: "ar",
        type: "audio/webm;codecs=opus",
        bytes: 4,
        key: undefined,
      },
    ]);
    expect(await transcribe(audio, "audio/webm", { language: "auto" })).toBe("hello from the pc");
    expect(pc.heard[1]!.language).toBe(null); // Auto: the model detects it
  } finally {
    await pc.close();
  }
});

test("remote speech: a computer named by the app (a phone's: no tailscale command), none while it's not set", async () => {
  const pc = await gateway();
  try {
    const transcribe = remote(undefined, {
      port: pc.port,
      computer: () => "http://127.0.0.1/",
      tailscale: () => Promise.reject(new Error("no tailscale command here")),
    });
    expect(await transcribe(audio, "audio/webm", { language: "ar" })).toBe("hello from the pc");
    expect(pc.heard.map((h) => h.model)).toEqual(["cohere-transcribe"]);
  } finally {
    await pc.close();
  }
  const none = remote(undefined, { computer: () => null });
  await expect(none(audio, "audio/webm")).rejects.toThrow(/no speech model/);
});

test("remote speech: the PC failing, slow or gone, this computer writes it down and says which didn't", async () => {
  const failing = await gateway({ status: 422 });
  const slow = await gateway({ slow: true });
  try {
    const one = remote(here, { port: failing.port, tailscale: tailscale({ pc: { online: true } }) });
    expect(await one(audio, "audio/webm")).toEqual({ text: "hello from here", fellBack: "pc" });
    const two = remote(here, {
      port: slow.port,
      timeout: 200,
      tailscale: tailscale({ pc: { online: true } }),
    });
    expect(await two(audio, "audio/webm")).toEqual({ text: "hello from here", fellBack: "pc" });
    // without an engine here, the PC's error is the answer
    const three = remote(undefined, { port: failing.port, tailscale: tailscale({ pc: { online: true } }) });
    await expect(three(audio, "audio/webm")).rejects.toThrow("pc: no ffmpeg on pc");
  } finally {
    await Promise.all([failing.close(), slow.close()]);
  }
});

test("remote speech: no other computer with llamatop: this computer's, said only when one wrote it down before", async () => {
  const pc = await gateway();
  let online = true;
  const tailnet = () => tailscale({ pc: { online } })();
  const transcribe = remote(here, { port: pc.port, tailscale: tailnet });
  try {
    expect(await transcribe(audio, "audio/webm")).toBe("hello from the pc");
  } finally {
    await pc.close();
  }
  online = false;
  // the PC found a minute ago is asked once more, then forgotten
  expect(await transcribe(audio, "audio/webm")).toEqual({ text: "hello from here", fellBack: "pc" });
  expect(await transcribe(audio, "audio/webm")).toEqual({ text: "hello from here", fellBack: "pc" });
  // never any: nothing said
  const none = remote(here, { tailscale: () => Promise.reject(new Error("tailscale: not found")) });
  expect(await none(audio, "audio/webm")).toBe("hello from here");
});

test("the panel's route: the words, and which computer didn't write them down", async () => {
  const chat = chatServer({
    agents: [],
    cwd: new URL(".", import.meta.url).pathname,
    setup: { instructions: "", toolServers: [] },
    transcribe: () => Promise.resolve({ text: "hello", fellBack: "pc" }),
  });
  try {
    const response = await chat.handle(
      new Request("http://127.0.0.1/chat/transcribe", {
        method: "POST",
        headers: { "content-type": "audio/webm" },
        body: audio,
      }),
    );
    expect(await response!.json()).toEqual({ text: "hello", fellBack: "pc" });
  } finally {
    chat.close();
  }
});
