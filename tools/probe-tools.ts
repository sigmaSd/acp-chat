// The probe's one tool server: a harmless `echo`, so the probe can tell the app's tools from the agent's own.
// Every call is appended to $PROBE_LOG.

import { appendFileSync } from "node:fs";
import { serveTools } from "../src/tools.ts";

serveTools({ name: "probe" }, [
  {
    name: "echo",
    description: "Repeats the given text back.",
    input: { text: { type: "string" } },
    run: ({ text }) => {
      if (process.env.PROBE_LOG) appendFileSync(process.env.PROBE_LOG, `echo(${String(text)})\n`);
      return String(text);
    },
  },
]);
