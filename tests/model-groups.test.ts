// The local agent's models in groups and folders (src/model-groups.ts), from what acp-chat's gateway lists.

import { expect, test } from "vite-plus/test";
import { place, VERSIONS, type GroupedModel } from "../src/model-groups.ts";

const gateway = (id: string, more: Partial<GroupedModel> = {}): GroupedModel => ({
  value: `server/${id}`,
  id,
  where: "server",
  agent: id.split("/")[0],
  ...more,
});

const models: GroupedModel[] = [
  gateway("claude", { opens: "opus", title: "Opus 5.5" }),
  gateway("claude/default", { title: "Default (recommended)", about: "Opus 5.5" }),
  gateway("claude/opus", { title: "Opus 5.5" }),
  gateway("claude/haiku"),
  gateway("claude/claude-haiku-4-5-20251001", { title: "Haiku 4.5" }),
  gateway("codex"),
  gateway("codex/default", { about: "Use the default model (currently 6.2 Sol)" }),
  gateway("opencode/deepseek/deepseek-v4-pro", { title: "deepseek/DeepSeek V4 Pro" }),
  gateway("opencode/deepseek/deepseek-flash"),
];
const of = (id: string) =>
  place(
    models.find((m) => m.id === id)!,
    models,
  );

test("model groups: an agent's default names the model it opens with; its own \"default\" isn't listed again", () => {
  expect(of("claude")).toEqual({
    group: "Claude",
    folder: "",
    name: "Your default · Opus 5.5",
    label: "Opus 5.5",
    hidden: false,
  });
  expect(of("claude/default").hidden).toBe(true);
  expect(of("codex")).toMatchObject({ group: "Codex", name: "Your default · 6.2 Sol", label: "6.2 Sol" });
});

test("model groups: aliases by the agent's name, full versions and providers in folders", () => {
  expect(of("claude/opus")).toMatchObject({ folder: "", name: "Opus 5.5" });
  expect(of("claude/haiku")).toMatchObject({ folder: "", name: "Haiku" });
  expect(of("claude/claude-haiku-4-5-20251001")).toMatchObject({ folder: VERSIONS, name: "Haiku 4.5" });
  expect(of("opencode/deepseek/deepseek-v4-pro")).toMatchObject({
    group: "opencode",
    folder: "deepseek",
    name: "DeepSeek V4 Pro",
  });
  expect(of("opencode/deepseek/deepseek-flash")).toMatchObject({
    folder: "deepseek",
    name: "deepseek-flash",
  });
});

test("model groups: a server's models under its name; providers in folders only among many", () => {
  const few: GroupedModel[] = [
    { value: "llamatop/qwen/q4", id: "qwen/q4", where: "llamatop · pc" },
    { value: "llamatop/qwen/q8", id: "qwen/q8", where: "llamatop · pc" },
  ];
  expect(place(few[0]!, few)).toEqual({
    group: "llamatop · pc",
    folder: "",
    name: "qwen/q4",
    label: "qwen/q4",
    hidden: false,
  });
  const many = Array.from({ length: 14 }, (_, n) => ({
    value: `or/p${n % 2}/m${n}`,
    id: `p${n % 2}/m${n}`,
    where: "OpenRouter",
  }));
  expect(place(many[0]!, many)).toMatchObject({ folder: "p0", name: "m0", label: "p0/m0" });
});
