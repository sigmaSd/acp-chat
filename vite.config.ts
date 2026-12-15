// The toolchain, through Vite+ (`vp`):
//   vp check   format (Oxfmt), lint (Oxlint) and type-check (TypeScript 7) — at commit (.vite-hooks/pre-commit)
//   vp lint    lint and type-check, no formatting: while editing
//   vp test    the tests (Vitest), tests/*.test.ts
//   vp pack    what npm ships: dist/index.js, tools.js, element.js, local-agent.js, gateway-cli.js (acp-gateway) and their types (Node won't strip types
//              inside node_modules). The element is one file, so chatServer serves it as it is.
//
// Apps linked to this folder (pnpm `link:`) use the TypeScript sources: package.json's exports point at
// src/, and publishConfig's at dist/ for the published package.

import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {
    printWidth: 110,
    ignorePatterns: ["dist/**", "pnpm-lock.yaml", "*.md"],
  },
  lint: {
    ignorePatterns: ["dist/**"],
    options: { typeAware: true, typeCheck: true },
  },
  staged: { "*": "vp check --fix" },
  pack: {
    // speech-worker: the speech engine's own process (speech.ts forks it from beside itself); local-agent: the
    // local agent's (agents.ts runs it from beside itself); gateway-cli: the acp-gateway command
    entry: {
      index: "src/index.ts",
      tools: "src/tools.ts",
      element: "src/element.ts",
      "speech-worker": "src/speech-worker.ts",
      "local-agent": "src/local-agent.ts",
      "gateway-cli": "src/gateway-cli.ts",
    },
    outDir: "dist",
    format: "esm",
    platform: "node",
    target: "node24",
    clean: true,
    dts: true,
  },
  test: {
    root: new URL(".", import.meta.url).pathname,
    include: ["tests/*.test.ts"],
  },
});
