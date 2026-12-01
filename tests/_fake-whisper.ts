// A fake whisper.cpp server for the tests, run as its own process like the real one: it answers on
// --host/--port once "loaded", and /inference with what it was sent (to check the audio became wav, and the
// fields), as {text}.

import { createServer } from "node:http";

const args = process.argv.slice(2);
const value = (flag: string) => args[args.indexOf(flag) + 1];
const server = createServer((request, response) => {
  if (request.method === "GET" && request.url === "/") return void response.end("<html>whisper</html>");
  if (request.method === "POST" && request.url === "/inference") {
    const parts: Buffer[] = [];
    request.on("data", (chunk: Buffer) => parts.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(parts).toString("latin1");
      const field = (name: string) => new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`).exec(body)?.[1] ?? "";
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          text: `  wav=${body.includes("RIFF") && body.includes("WAVE")} model=${value("-m").split("/").pop()} language=${value("-l")} prompt=${field("prompt")}  `,
        }),
      );
    });
    return;
  }
  response.statusCode = 404;
  response.end();
});
server.listen(Number(value("--port")), value("--host"));
