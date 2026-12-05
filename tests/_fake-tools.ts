// The local agent's tests' tool server (MCP over stdio): `echo` repeats its text, `fail` throws.

import { serveTools } from "../src/tools.ts";

serveTools({ name: "kit" }, [
  {
    name: "echo",
    description: "Repeats the given text back.",
    input: { text: { type: "string" } },
    run: ({ text }) => String(text),
  },
  {
    name: "fail",
    description: "Always fails.",
    input: {},
    run: () => {
      throw new Error("it broke");
    },
  },
]);
