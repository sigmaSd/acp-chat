// Where each of the local agent's models goes in the panel's model list (src/panel/models.ts draws it), so
// hundreds of them stay readable: as Llama Chat's desktop app sorts them (its src/picker.ts).
//   - acp-chat's gateway (src/gateway.ts) makes a group per agent (Claude, Codex, opencode). Its model ids are
//     "<agent>" (a session as the agent opens one) or "<agent>/<model>". The first is the agent's default, named
//     with the model it resolves to ("Your default · Opus 5.5"); the agent's own "default" model, the same thing,
//     isn't listed again. Models go by the agent's name for them ("Opus 5.5"), else their id; Claude's full ids
//     ("claude-opus-4-8", the versions behind its aliases) go in the folder "Other versions", and opencode's
//     providers ("opencode/deepseek/…") in a folder each, those on the user's own computers (llamatop, llama.cpp,
//     LM Studio, Ollama) open and first.
//   - Another server's models make one group, under the server's name (and the computer it runs on). Among
//     many models, those whose ids name a provider (OpenRouter's "openai/…") go in a folder per provider.
// Each model also gets a short `label`, for the button that opens the list ("Opus 5.5", "Codex's default").
// Pure: tested in tests/model-groups.test.ts.

/** A model as the local agent has it (src/local-models.ts LocalModel), with what the gateway says of it. */
export type GroupedModel = {
  value: string;
  id: string;
  /** Its server's name in the list ("llamatop", "llamatop · pc"). */
  where: string;
  /** acp-chat's gateway's: the agent, its name for the model and line about it, and (the agent's own entry) the model a session opens with. */
  agent?: string;
  title?: string;
  about?: string;
  opens?: string;
};

/**
 * Where a model is listed. `hidden`: not at all (an agent's "default" model, listed as the agent's own entry).
 * `open`: its folder shown open from the start, before the others (a provider on the user's own computers).
 */
export type Place = {
  group: string;
  folder: string;
  name: string;
  label: string;
  hidden: boolean;
  open?: boolean;
};

/** Providers that run on the user's own computers (opencode's names for them): their models, open first. */
const OWN = new Set(["llamatop", "llamacpp", "llama.cpp", "llama-server", "lmstudio", "ollama"]);

/** The agents' names, by their ids. */
const AGENT_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", opencode: "opencode" };

/** The folder of an agent's full model ids. */
export const VERSIONS = "Other versions";

/** A server with more models than this puts those whose ids name a provider in folders. */
const FOLDER_ABOVE = 12;

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** A title that isn't a name ("Default (recommended)"). */
const vague = (title: string | undefined) => !title || /^default\b/i.test(title);

/** What a model is called: the agent's name for it, else a one-word alias capitalised ("opus" → "Opus"), else its id. */
function nameOf(model: GroupedModel, id: string): string {
  if (!vague(model.title)) return model.title!;
  return /^[a-z]+$/.test(id) ? capital(id) : id;
}

/** An opencode model's title without its provider ("deepseek/DeepSeek V4 Pro" → "DeepSeek V4 Pro"). */
function withoutProvider(title: string, id: string): string {
  const provider = id.includes("/") ? id.split("/")[0] : "";
  return provider && title.startsWith(`${provider}/`) ? title.slice(provider.length + 1) : title;
}

/**
 * The model an agent's default resolves to, as a name: the title of the model a session opens with, else that
 * model's name in the list, else what the agent's "default" model says of itself (Claude's description is the
 * model: "Opus 5.5"); "" when unknown.
 */
function resolved(entry: GroupedModel, models: GroupedModel[]): string {
  const agent = entry.agent!;
  const of = (id: string) => models.find((m) => m.where === entry.where && m.id === id);
  if (entry.opens && entry.opens !== "default") {
    if (!vague(entry.title)) return withoutProvider(entry.title!, entry.opens);
    const listed = of(`${agent}/${entry.opens}`);
    return listed ? nameOf(listed, entry.opens) : nameOf({ ...entry, title: "" }, entry.opens);
  }
  const said = of(`${agent}/default`)?.about || entry.about || "";
  const currently = /currently\s+([^)·,;]+?)\s*(?:[)·,;]|\.\s|\.$|$)/i.exec(said)?.[1]?.trim();
  if (currently) return currently;
  // a short description is the model's name ("Opus 5.5"); a sentence isn't
  return said && said.length <= 32 && !/[.!?]$/.test(said) ? said : "";
}

/** Where `model` goes among `models` (all the session's, for the agents' defaults and the folders). */
export function place(model: GroupedModel, models: GroupedModel[]): Place {
  if (model.agent) {
    const agent = model.agent;
    const group = AGENT_NAMES[agent] ?? capital(agent);
    const own = model.id.startsWith(`${agent}/`) ? model.id.slice(agent.length + 1) : "";
    if (!own) {
      const to = resolved(model, models);
      return {
        group,
        folder: "",
        name: to ? `Your default · ${to}` : "Your default",
        label: to || `${group}'s default`,
        hidden: false,
      };
    }
    const hidden = own === "default" && models.some((m) => m.where === model.where && m.id === agent);
    const parts = own.split("/");
    if (parts.length > 1) {
      // a provider's model (opencode's): the agent's name for it, else its id
      const name = vague(model.title) ? parts.slice(1).join("/") : withoutProvider(model.title!, own);
      const open = OWN.has(parts[0]!.toLowerCase());
      return { group, folder: parts[0]!, name, label: name, hidden, ...(open ? { open } : {}) };
    }
    const name = own === "default" ? "Your default" : nameOf(model, own);
    // the versions behind the aliases ("claude-opus-4-8" behind "opus")
    return { group, folder: own.startsWith(`${agent}-`) ? VERSIONS : "", name, label: name, hidden };
  }
  const parts = model.id.split("/");
  const many = models.filter((m) => m.where === model.where && !m.agent).length > FOLDER_ABOVE;
  const provider = parts.length > 1 ? parts[0]! : "";
  const shared =
    provider &&
    many &&
    models.some((m) => m !== model && m.where === model.where && m.id.startsWith(`${provider}/`));
  return {
    group: model.where,
    folder: shared ? provider : "",
    name: shared ? parts.slice(1).join("/") : model.id,
    label: model.id,
    hidden: false,
  };
}
