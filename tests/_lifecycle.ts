// For tests/gateway.test.ts, in a process of its own: the gateway started and closed, then this process must
// end by itself (a listener, a timer or an agent left behind would keep it running until the test kills it).
//   cycles   three rounds on one port, each with an agent started (its process gone after close)
//   taken    the port taken: the start fails, nothing of it left listening

import { createServer } from "node:net";
import { gateway } from "../src/gateway.ts";

const [mode, fakeAgent] = process.argv.slice(2);
const agents = [
  {
    id: "fake",
    label: "Fake",
    command: process.execPath,
    args: [fakeAgent],
    prepare: () => ({ instructionsInPrompt: false }),
  },
];
const cwd = new URL(".", import.meta.url).pathname;

async function ask(port: number, text: string): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fake", messages: [{ role: "user", content: text }] }),
  });
  const body = (await response.json()) as { choices: { message: { content: string } }[] };
  return body.choices[0].message.content;
}

const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

if (mode === "cycles") {
  const first = await gateway({ agents, cwd, port: 0 });
  const port = first.port;
  await first.close();
  for (let round = 0; round < 3; round++) {
    const served = await gateway({ agents, cwd, port });
    const pid = Number((await ask(port, "pid")).slice(4));
    if (!running(pid)) throw new Error("the agent isn't running");
    await served.close();
    if (running(pid)) throw new Error(`round ${round}: the agent is still running after close`);
  }
  console.log("3 rounds, each agent gone after close");
} else if (mode === "taken") {
  const taken = createServer();
  await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
  const address = taken.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await gateway({ agents, cwd, port });
    throw new Error("started on a port taken");
  } catch (error) {
    console.log((error as Error).message);
  }
  taken.close();
}
