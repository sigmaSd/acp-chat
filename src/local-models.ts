// The model servers running on this computer, for the `local` agent (src/local-agent.ts) and the panel's model
// list (src/agents.ts `local`). Every one speaks OpenAI's API (/v1/models, /v1/chat/completions):
//
//   llamatop       https://github.com/sigmaSd/llamatop: runs llama.cpp the way the user set each run up and
//                  serves them all at one address, its gateway (127.0.0.1:9931 unless changed, with a key). Its
//                  port and key are read from llamatop's own settings, as Inktyset reads them. Its /v1/models
//                  says each run's context (`meta.n_ctx`) and whether it's loaded (`meta.ready`).
//   Ollama         127.0.0.1:11434; /api/show says which models read images, /api/ps the context of those loaded.
//   LM Studio      127.0.0.1:1234; /api/v0/models says which read images and the context each was loaded with.
//   llama-server   127.0.0.1:8080; /props says its context, whether it reads images, and its chat template (how
//                  its thinking is set: `thinking`).
//   the app's own  a `url` given to `local()`, before the others. acp-gateway (src/gateway.ts) is one: its
//                  /v1/models says each model's efforts (`meta.efforts`), which it reads as `reasoning_effort`.
//   your devices   with `devices: true` (off by default: some apps promise nothing leaves the computer), llamatop's
//                  gateway on the user's other computers over Tailscale (@sigmasd/tailnet's `devices`: same
//                  Tailscale user, not tagged; phones and tablets skipped), asked without a key: llamatop lets
//                  the user's own devices in with "Your own devices don't need the key". Listed after the ones
//                  here, as a server named after the device ("pc/Qwen4-35B-A3B").
//
// Each is asked with a short timeout, on this computer only (but a `url` given, and the devices): a server that
// isn't running costs a refused connection, a few milliseconds. Asking about a model never loads it: llamatop's
// and llama-server's /props only for a run already loaded (`details` asks when the chat is about to use it).
// Speech models (llamatop's, `meta.kind: "transcribe"`) aren't chat models: left out.
//
// Why a device's models aren't there is said in `notes` ("pc is off", the setting to turn on in its llamatop):
// the devices whose gateway answered once are remembered by name in the `seen` file, so an offline one can be
// told from a laptop that never ran llamatop.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { cliTailscale, devices as tailnetDevices, type TailscaleRunner } from "@sigmasd/tailnet";

/** A server found: its API (".../v1"), its key if it needs one. */
export type LocalServer = {
  /** Short and fixed: the first part of its models' values ("llamatop/Qwen4-35B-A3B"). */
  name: string;
  /** As the model list shows it. */
  label: string;
  url: string;
  key?: string;
  kind: "openai" | "ollama" | "lmstudio";
  /** On another of the user's computers, over Tailscale: its name ("pc"). */
  device?: string;
};

/** One of a server's models. */
export type LocalModel = {
  /** "<server>/<id>": the model setting's value. */
  value: string;
  /** As the server names it. */
  id: string;
  server: LocalServer;
  /** Its context in tokens, when the server says. */
  ctx?: number;
  /** Whether it reads images, when known. */
  images?: boolean;
  /** Loaded now (llamatop's runs, LM Studio's), when the server says. */
  ready?: boolean;
  /**
   * How its thinking is set, from its chat template (llama-server's, llamatop's runs) or as acp-gateway lists it:
   * the efforts it takes and the one that turns it off; null when it has no such setting, undefined when not
   * known yet.
   */
  thinking?: Thinking | null;
  /**
   * acp-chat's gateway's: the agent it's one of ("claude"), the agent's name for it ("Opus 5.5") and line about
   * it, and on the agent's own entry ("claude") the model a session opens with ("opus"). The model list groups by
   * them (src/model-groups.ts).
   */
  agent?: string;
  title?: string;
  about?: string;
  opens?: string;
};

/**
 * A model's thinking settings: its efforts ("low", "high"…), in order; `off`, the effort that turns it off (null:
 * it can't be); and how a request says it: in the chat template's kwargs (llama-server), or as the request's own
 * `reasoning_effort` (`request`: acp-gateway's agents).
 */
export type Thinking = { levels: string[]; off: string | null; request?: true };

/**
 * What `local()` is given: a server of the app's own and its key; `discover: false` for that server only (no
 * looking for others on this computer); how long to wait for each server, in milliseconds; `devices: true` to
 * also ask llamatop on the user's other computers over Tailscale.
 */
export type LocalOptions = {
  url?: string;
  key?: string;
  discover?: boolean;
  timeout?: number;
  /** Also llamatop's gateway on the user's other computers (Tailscale); off by default. */
  devices?: boolean;
  /** The file where the devices whose gateway answered are remembered (names only), to say "pc is off". */
  seen?: string;
  /** llamatop's port on the other computers: 9931. */
  devicePort?: number;
  /** The `tailscale` command (tests pass a fake). */
  tailscale?: TailscaleRunner;
};

/** The models found, and why some a device would have aren't there ("pc is off"). */
export type Found = { models: LocalModel[]; notes: string[] };

/**
 * llamatop's settings file: Electron's userData for an app named llamatop (LLAMATOP_USERDATA when set, as
 * llamatop takes it), then state/settings.json.
 */
export function llamatopSettingsFile(env: NodeJS.ProcessEnv = process.env): string {
  if (env.LLAMATOP_USERDATA) return join(env.LLAMATOP_USERDATA, "state", "settings.json");
  const home = homedir();
  const base =
    process.platform === "win32"
      ? (env.APPDATA ?? join(home, "AppData", "Roaming"))
      : process.platform === "darwin"
        ? join(home, "Library", "Application Support")
        : (env.XDG_CONFIG_HOME ?? join(home, ".config"));
  return join(base, "llamatop", "state", "settings.json");
}

/** llamatop's gateway, as its settings say (port 9931 and no key when they can't be read). */
async function llamatop(): Promise<LocalServer> {
  let port = 9931;
  let key = "";
  try {
    const settings = JSON.parse(await readFile(llamatopSettingsFile(), "utf8")) as {
      gatewayPort?: unknown;
      gatewayKey?: unknown;
    };
    if (typeof settings.gatewayPort === "number" && settings.gatewayPort > 0) port = settings.gatewayPort;
    if (typeof settings.gatewayKey === "string") key = settings.gatewayKey;
  } catch {
    // not installed, never started, or out of a sandbox's sight
  }
  return {
    name: "llamatop",
    label: "llamatop",
    url: `http://127.0.0.1:${port}/v1`,
    ...(key ? { key } : {}),
    kind: "openai",
  };
}

/** An address as ".../v1". */
export function apiUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1";
}

/** The servers to ask, the app's own first; one address once. */
export async function servers(options: LocalOptions = {}): Promise<LocalServer[]> {
  const list: LocalServer[] = [];
  if (options.url) {
    const url = apiUrl(options.url);
    list.push({
      name: "server",
      label: new URL(url).host,
      url,
      ...(options.key ? { key: options.key } : {}),
      kind: "openai",
    });
  }
  if (options.discover === false) return list;
  const gateway = await llamatop();
  // a key given without a url is llamatop's (one its settings don't have)
  if (!gateway.key && options.key && !options.url) gateway.key = options.key;
  list.push(
    gateway,
    { name: "ollama", label: "Ollama", url: "http://127.0.0.1:11434/v1", kind: "ollama" },
    { name: "lmstudio", label: "LM Studio", url: "http://127.0.0.1:1234/v1", kind: "lmstudio" },
    { name: "llama-server", label: "llama-server", url: "http://127.0.0.1:8080/v1", kind: "openai" },
  );
  const seen = new Set<string>();
  return list.filter((server) => !seen.has(server.url) && seen.add(server.url));
}

/** Every model of every server running (of `among`: `servers(options)`), the app's own server's first. */
export async function findModels(options: LocalOptions = {}, among?: LocalServer[]): Promise<LocalModel[]> {
  return (await findLocal(options, among)).models;
}

/** As `findModels`, with the notes on the devices whose models aren't there. */
export async function findLocal(options: LocalOptions = {}, among?: LocalServer[]): Promise<Found> {
  const timeout = options.timeout ?? 1500;
  const [found, away] = await Promise.all([
    Promise.all(
      (among ?? (await servers(options))).map((server) => modelsOf(server, timeout).catch(() => [])),
    ),
    options.devices ? onDevices(options, timeout) : { models: [], notes: [] },
  ]);
  return { models: [...found.flat(), ...away.models], notes: away.notes };
}

/** Tailscale's names for the systems of phones and tablets: no llamatop there. */
const HANDHELD = /^(android|ios|ipados)$/i;

/** The devices remembered as having run llamatop. */
function readSeen(file: string | undefined): Set<string> {
  if (!file) return new Set();
  try {
    const names = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return new Set(
      Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [],
    );
  } catch {
    return new Set(); // none yet
  }
}

function writeSeen(file: string | undefined, names: Set<string>): void {
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify([...names].sort())}\n`);
  } catch {
    // not worth failing a model list for: "off" is said only from the next time it's seen
  }
}

/** llamatop's gateway on each of the user's other computers: their models, and why some aren't there. */
async function onDevices(options: LocalOptions, timeout: number): Promise<Found> {
  const all = (await tailnetDevices(options.tailscale ?? cliTailscale))
    .filter((device) => !HANDHELD.test(device.os) && device.ips.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
  if (all.length === 0) return { models: [], notes: [] };
  const seen = readSeen(options.seen);
  const before = seen.size;
  const port = options.devicePort ?? 9931;
  const each = await Promise.all(
    all.map(async (device): Promise<Found> => {
      if (!device.online)
        return { models: [], notes: seen.has(device.name) ? [`${device.name} is off`] : [] };
      const ip = device.ips[0];
      const server: LocalServer = {
        name: device.name,
        label: device.name,
        url: `http://${ip.includes(":") ? `[${ip}]` : ip}:${port}/v1`,
        kind: "openai",
        device: device.name,
      };
      try {
        const models = await modelsOf(server, timeout);
        seen.add(device.name);
        return { models, notes: [] };
      } catch (failure) {
        if ((failure as HttpError).status === 401) {
          seen.add(device.name);
          return {
            models: [],
            notes: [`Turn on "Your own devices don't need the key" in ${device.name}'s llamatop`],
          };
        }
        return {
          models: [],
          notes: seen.has(device.name) ? [`llamatop isn't answering on ${device.name}`] : [],
        };
      }
    }),
  );
  if (seen.size !== before) writeSeen(options.seen, seen);
  return { models: each.flatMap((found) => found.models), notes: each.flatMap((found) => found.notes) };
}

function headers(server: LocalServer): Record<string, string> {
  return server.key ? { authorization: `Bearer ${server.key}` } : {};
}

async function getJson(url: string, server: LocalServer, timeout: number, body?: unknown): Promise<unknown> {
  const response = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...headers(server), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new HttpError(response.status, `${url}: ${response.status} ${response.statusText}`);
  return response.json();
}

/** A server's answer that isn't OK, with its status (a gateway wanting its key: 401). */
class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type ListedModel = {
  id?: unknown;
  meta?: {
    n_ctx?: unknown;
    ready?: unknown;
    kind?: unknown;
    efforts?: unknown;
    agent?: unknown;
    title?: unknown;
    description?: unknown;
    model?: unknown;
  };
  status?: { value?: unknown };
};

async function modelsOf(server: LocalServer, timeout: number): Promise<LocalModel[]> {
  const listed = ((await getJson(`${server.url}/models`, server, timeout)) as { data?: ListedModel[] }).data;
  if (!Array.isArray(listed)) return [];
  const base = server.url.replace(/\/v1$/, "");
  const models = await Promise.all(
    listed.map(async (entry): Promise<LocalModel | null> => {
      if (typeof entry?.id !== "string") return null;
      // llamatop's speech model: it writes down recordings, it doesn't chat
      if (entry.meta?.kind === "transcribe") return null;
      const model: LocalModel = { value: `${server.name}/${entry.id}`, id: entry.id, server };
      if (typeof entry.meta?.n_ctx === "number" && entry.meta.n_ctx > 0) model.ctx = entry.meta.n_ctx;
      if (typeof entry.meta?.ready === "boolean") model.ready = entry.meta.ready;
      else if (typeof entry.status?.value === "string") model.ready = entry.status.value === "loaded";
      const efforts = gatewayEfforts(entry.meta?.efforts);
      if (typeof entry.meta?.agent === "string" && entry.meta.agent) {
        // acp-gateway's: an agent's model, its efforts listed; there's no /props to ask
        const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
        model.agent = entry.meta.agent;
        const named = {
          title: text(entry.meta.title),
          about: text(entry.meta.description),
          opens: text(entry.meta.model),
        };
        for (const [key, value] of Object.entries(named)) if (value) Object.assign(model, { [key]: value });
        model.thinking = efforts;
        return model;
      }
      if (efforts) {
        model.thinking = efforts;
        return model;
      }
      if (server.kind === "ollama") {
        const shown = (await getJson(`${base}/api/show`, server, timeout, { model: entry.id }).catch(
          () => null,
        )) as { capabilities?: unknown } | null;
        if (Array.isArray(shown?.capabilities)) {
          // an embedding model answers no chat
          if (!shown.capabilities.includes("completion")) return null;
          model.images = shown.capabilities.includes("vision");
        }
      } else if (server.kind === "openai" && model.ready !== false) {
        // llama-server, or a run llamatop has loaded: asking doesn't start anything
        Object.assign(model, await props(server, entry.id, timeout).catch(() => ({})));
      }
      return model;
    }),
  );
  const kept = models.filter((model): model is LocalModel => model !== null);
  if (server.kind === "ollama") await ollamaContexts(server, kept, timeout).catch(() => {});
  if (server.kind === "lmstudio") return lmstudio(server, kept, timeout).catch(() => kept);
  return kept;
}

/** The efforts acp-gateway lists for a model (`meta.efforts`), as its thinking: none to turn it off. */
function gatewayEfforts(listed: unknown): Thinking | null {
  if (!Array.isArray(listed)) return null;
  const levels = listed.filter((level): level is string => typeof level === "string" && level !== "");
  return levels.length > 0 ? { levels, off: null, request: true } : null;
}

/** What llama-server's /props says (the parts read here). */
export type Props = {
  default_generation_settings?: { n_ctx?: unknown };
  modalities?: { vision?: unknown };
  chat_template?: unknown;
  chat_template_caps?: { reasoning_effort_levels?: unknown };
};

/**
 * llama-server's /props (through llamatop's gateway: the run's): its context, whether it reads images, how its
 * thinking is set.
 */
async function props(
  server: LocalServer,
  id: string,
  timeout: number,
): Promise<Pick<LocalModel, "ctx" | "images" | "thinking">> {
  const base = server.url.replace(/\/v1$/, "");
  const found = (await getJson(`${base}/props?model=${encodeURIComponent(id)}`, server, timeout)) as Props;
  const ctx = found.default_generation_settings?.n_ctx;
  const vision = found.modalities?.vision;
  return {
    ...(typeof ctx === "number" && ctx > 0 ? { ctx } : {}),
    ...(typeof vision === "boolean" ? { images: vision } : {}),
    ...(typeof found.chat_template === "string" ? { thinking: thinking(found) } : {}),
  };
}

/**
 * How a model's thinking is set, from its chat template: through `reasoning_effort` (its levels as llama-server
 * read them, else as the template lists them) or `enable_thinking`. Off is "off" when the template lists it among
 * its efforts (Qwen4's: xhigh, high, low or off, anything else refused), else "none" (Inkling 2's: it thinks
 * unless told "none"); `enable_thinking: false` goes with it, for the templates that read that instead (Qwen3).
 * A template that reads neither has no setting.
 */
export function thinking(found: Props): Thinking | null {
  const template = typeof found.chat_template === "string" ? found.chat_template : "";
  const effort = /\breasoning_effort\b/.test(template);
  if (!effort && !/\benable_thinking\b/.test(template)) return null;
  // "reasoning_effort not in ('xhigh', 'high', 'low', 'off')"
  const list = /\breasoning_effort\b[^\n]*?not in\s*\(([^)]*)\)/.exec(template)?.[1] ?? "";
  const listed = [...list.matchAll(/'([^']+)'/g)].map((match) => match[1]!);
  const off = listed.includes("off") || !effort ? "off" : "none";
  const read = found.chat_template_caps?.reasoning_effort_levels;
  const levels = Array.isArray(read)
    ? read.filter((level): level is string => typeof level === "string")
    : listed;
  const rank = (level: string) => (ORDER.indexOf(level) + ORDER.length + 1) % (ORDER.length + 1);
  return {
    levels: effort
      ? levels.filter((level) => level !== "off" && level !== "none").sort((a, b) => rank(a) - rank(b))
      : [],
    off,
  };
}

/** Efforts from the least to the most (others after them, as they come). */
const ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** Ollama's loaded models' contexts (/api/ps); the others' it decides when it loads them. */
async function ollamaContexts(server: LocalServer, models: LocalModel[], timeout: number): Promise<void> {
  const base = server.url.replace(/\/v1$/, "");
  const loaded = (
    (await getJson(`${base}/api/ps`, server, timeout)) as {
      models?: { name?: unknown; model?: unknown; context_length?: unknown }[];
    }
  ).models;
  for (const running of loaded ?? []) {
    const model = models.find((candidate) => candidate.id === running.name || candidate.id === running.model);
    if (!model) continue;
    model.ready = true;
    if (typeof running.context_length === "number" && running.context_length > 0)
      model.ctx = running.context_length;
  }
}

/** LM Studio's own list: which models read images (type "vlm"), which are loaded and with what context. */
async function lmstudio(server: LocalServer, models: LocalModel[], timeout: number): Promise<LocalModel[]> {
  const base = server.url.replace(/\/v1$/, "");
  const listed = (
    (await getJson(`${base}/api/v0/models`, server, timeout)) as {
      data?: { id?: unknown; type?: unknown; state?: unknown; loaded_context_length?: unknown }[];
    }
  ).data;
  const byId = new Map((listed ?? []).map((entry) => [entry.id, entry]));
  return models.filter((model) => {
    const entry = byId.get(model.id);
    if (!entry) return true;
    if (entry.type === "embeddings") return false;
    if (typeof entry.type === "string") model.images = entry.type === "vlm";
    if (typeof entry.state === "string") model.ready = entry.state === "loaded";
    if (typeof entry.loaded_context_length === "number" && entry.loaded_context_length > 0)
      model.ctx = entry.loaded_context_length;
    return true;
  });
}

/**
 * What wasn't known of a model when it was listed (its context, whether it reads images), asked when a chat
 * is about to use it: llamatop's gateway and llama-server start the run for it, which the chat's request
 * would do anyway.
 */
export async function details(model: LocalModel, timeout = 120_000): Promise<void> {
  if (
    model.server.kind !== "openai" ||
    (model.ctx !== undefined && model.images !== undefined && model.thinking !== undefined)
  )
    return;
  const found: Pick<LocalModel, "ctx" | "images" | "thinking"> = await props(
    model.server,
    model.id,
    timeout,
  ).catch(() => ({}));
  model.ctx ??= found.ctx;
  // not said: taken as no (or none), and not asked again
  model.images ??= found.images ?? false;
  if (model.thinking === undefined) model.thinking = found.thinking ?? null;
}
