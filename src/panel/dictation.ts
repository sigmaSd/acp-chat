// Dictation in the panel (element.ts): a microphone beside Send, when chatServer can write speech down
// (`transcribe`). A press records (a ring follows the voice), a second press or Esc ends it, and what was said
// is put in the message box where the cursor is, not sent: the user reads it first.
//
// When the speech models aren't on the computer yet and the server can fetch them (speech's `sources`), the
// microphone sets dictation up instead: it says how big the download is, starts it when the user agrees,
// and shows it going; then the microphone works.

import type { ModelsState } from "../models.ts";
import { MIC_ICON, STOP_ICON } from "./icons.ts";
import { problem } from "./http.ts";
import type { Say } from "./types.ts";

/** A dictation's longest: a message, not a lecture (and the server takes 10 MB at most). */
const MAX_RECORDING_S = 120;

/** The dictation language last picked ("" for Auto). */
const DICTATION_KEY = "acp-chat-dictation-language";

/** What dictation needs from the panel. */
export type DictationHost = {
  root: ShadowRoot;
  /** The page's language, to name the dictation languages in it. */
  lang(): string | undefined;
  input: HTMLTextAreaElement;
  say: Say;
  note(text: string): void;
  url(path: string): string;
};

export class Dictation {
  #host: DictationHost;

  constructor(host: DictationHost) {
    this.#host = host;
  }

  /** The recording in progress: Esc or the button's second press ends it. */
  #recording: {
    recorder: MediaRecorder;
    stream: MediaStream;
    chunks: Blob[];
    started: number;
    tick: ReturnType<typeof setInterval>;
    audio: AudioContext | null;
    cancelled: boolean;
  } | null = null;

  /**
   * Shows the microphone (the server writes speech down) and listens to it; with `languages`, a choice of
   * them beside it, with Auto (the engine tells which).
   */
  offer(languages: string[] = [], models?: ModelsState): void {
    const mic = this.#host.root.querySelector<HTMLButtonElement>(".mic")!;
    mic.hidden = false;
    this.#models = models && (models.missing > 0 || models.downloading) ? models : null;
    if (languages.length > 0) {
      // Auto (detected), or a language to tell the engine: each named in the page's own language
      const choice = this.#host.root.querySelector<HTMLSelectElement>(".mic-language")!;
      const page = this.#host.lang() || navigator.language;
      let names: Intl.DisplayNames | null = null;
      try {
        names = new Intl.DisplayNames([page], { type: "language" });
      } catch {
        // no names for this locale: the codes then
      }
      const option = (label: string, value: string) => {
        const entry = document.createElement("option");
        entry.value = value;
        entry.textContent = label;
        return entry;
      };
      choice.append(
        option(this.#host.say("dictateAuto"), ""),
        ...languages.map((code) => option(names?.of(code) ?? code, code)),
      );
      try {
        const kept = localStorage.getItem(DICTATION_KEY) ?? "";
        if (languages.includes(kept)) choice.value = kept;
      } catch {
        // storage off: Auto
      }
      choice.title = this.#host.say("dictateLanguage");
      choice.setAttribute("aria-label", choice.title);
      choice.addEventListener("change", () => {
        try {
          localStorage.setItem(DICTATION_KEY, choice.value);
        } catch {
          // storage off: for this page only
        }
      });
      choice.parentElement!.hidden = false;
    }
    this.#drawMicrophone();
    mic.addEventListener("click", () => {
      if (this.#models) return this.#setUp();
      if (mic.classList.contains("working")) return;
      if (this.#recording) this.#endRecording(false);
      else void this.#record();
    });
    if (this.#models?.downloading) this.#setUp(); // started already (another window): show it going
    this.#host.root.addEventListener("keydown", (event) => {
      if ((event as KeyboardEvent).key === "Escape" && this.#recording) {
        event.preventDefault();
        this.#endRecording(true);
      }
    });
  }

  /** The models still to download, while they are: the microphone sets dictation up. */
  #models: ModelsState | null = null;
  #polling: ReturnType<typeof setInterval> | undefined;

  /** The setup box: the download offered, under way, failed. */
  #setUp(state: ModelsState | null = this.#models): void {
    const box = this.#host.root.querySelector<HTMLElement>(".mic-setup")!;
    const say = this.#host.say;
    const size = (bytes: number) => {
      const big = bytes >= 1e9;
      try {
        return new Intl.NumberFormat(this.#host.lang() || undefined, {
          style: "unit",
          unit: big ? "gigabyte" : "megabyte",
          maximumFractionDigits: big ? 2 : 0,
        }).format(bytes / (big ? 1e9 : 1e6));
      } catch {
        return `${Math.round(bytes / 1e6)} MB`;
      }
    };
    const button = (label: string, className: string, act: () => void) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = className;
      b.textContent = label;
      b.addEventListener("click", act);
      return b;
    };
    if (!state) return;
    const text = document.createElement("p");
    if (state.downloading) {
      const { done, total } = state.downloading;
      const percent = total ? Math.floor((done / total) * 100) : 0;
      text.textContent = say("downloadingModels", { percent, done: size(done), total: size(total) });
      const bar = document.createElement("progress");
      bar.max = total || 1;
      bar.value = done;
      box.replaceChildren(text, bar);
      this.#poll();
    } else if (state.error) {
      text.textContent = say("modelsFailed", { error: state.error });
      box.replaceChildren(
        text,
        button(say("tryAgain"), "primary", () => void this.#download()),
        button(say("notNow"), "quiet", () => (box.hidden = true)),
      );
    } else {
      text.textContent = say("modelsNeeded", { size: size(state.missing) });
      box.replaceChildren(
        text,
        button(say("downloadModels"), "primary", () => void this.#download()),
        button(say("notNow"), "quiet", () => (box.hidden = true)),
      );
    }
    box.hidden = false;
  }

  async #download(): Promise<void> {
    try {
      const response = await fetch(this.#host.url("transcribe/models"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      if (!response.ok) throw new Error(await problem(response));
      this.#models = (await response.json()) as ModelsState;
      this.#setUp();
    } catch (error) {
      this.#setUp({ missing: this.#models?.missing ?? 1, error: (error as Error).message });
    }
  }

  /** While it downloads: how it goes, each second, until the models are here or it stops. */
  #poll(): void {
    if (this.#polling) return;
    this.#polling = setInterval(() => {
      void fetch(this.#host.url("transcribe/models"))
        .then((response) => (response.ok ? (response.json() as Promise<ModelsState>) : null))
        .then((state) => {
          if (!state || state.downloading) return state && this.#setUp((this.#models = state));
          clearInterval(this.#polling);
          this.#polling = undefined;
          if (state.missing > 0) return this.#setUp((this.#models = state)); // stopped: say why
          this.#models = null;
          this.#host.root.querySelector<HTMLElement>(".mic-setup")!.hidden = true;
          this.#drawMicrophone();
          this.#host.note(this.#host.say("dictationReady"));
        })
        .catch(() => {});
    }, 1000);
  }

  #drawMicrophone(state: "idle" | "recording" | "working" = "idle", seconds = 0): void {
    const mic = this.#host.root.querySelector<HTMLButtonElement>(".mic")!;
    mic.classList.toggle("setup", this.#models !== null);
    mic.classList.toggle("recording", state === "recording");
    mic.classList.toggle("working", state === "working");
    mic.innerHTML = state === "recording" ? STOP_ICON : MIC_ICON;
    if (state === "recording") {
      const time = mic.appendChild(document.createElement("span"));
      time.className = "time";
      time.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    }
    mic.title = this.#host.say(
      this.#models
        ? "dictateSetup"
        : state === "recording"
          ? "dictateStop"
          : state === "working"
            ? "transcribing"
            : "dictate",
    );
    mic.setAttribute("aria-label", mic.title);
    mic.setAttribute("aria-pressed", String(state === "recording"));
  }

  /** Starts recording from the microphone (the browser asks the first time). */
  async #record(): Promise<void> {
    if (!isSecureContext) {
      this.#host.note(this.#host.say("needsSecurePage"));
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      this.#host.note(this.#host.say("noMicrophone", { error: (error as Error).message }));
      return;
    }
    const type = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/webm"].find((candidate) =>
      MediaRecorder.isTypeSupported(candidate),
    );
    const recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    const chunks: Blob[] = [];
    recorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    });
    // how loud: a ring around the button that follows the voice
    let audio: AudioContext | null = null;
    let level: AnalyserNode | null = null;
    try {
      audio = new AudioContext();
      level = audio.createAnalyser();
      level.fftSize = 256;
      audio.createMediaStreamSource(stream).connect(level);
    } catch {
      audio = null; // no meter, the recording still works
    }
    const mic = this.#host.root.querySelector<HTMLButtonElement>(".mic")!;
    const samples = new Uint8Array(128);
    const started = Date.now();
    const tick = setInterval(() => {
      const seconds = Math.floor((Date.now() - started) / 1000);
      if (seconds >= MAX_RECORDING_S) return this.#endRecording(false);
      if (level) {
        level.getByteTimeDomainData(samples);
        const peak = samples.reduce((top, sample) => Math.max(top, Math.abs(sample - 128)), 0) / 128;
        mic.style.setProperty("--level", peak.toFixed(2));
      }
      const time = mic.querySelector(".time");
      if (time) time.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    }, 100);
    this.#recording = { recorder, stream, chunks, started, tick, audio, cancelled: false };
    recorder.addEventListener(
      "stop",
      () => void this.#recorded(recorder.mimeType || type || "audio/webm", chunks),
    );
    recorder.start();
    this.#drawMicrophone("recording");
  }

  /** Stops recording: cancelled (Esc), nothing more; else the speech goes to be written down. */
  #endRecording(cancel: boolean): void {
    const recording = this.#recording;
    if (!recording) return;
    recording.cancelled = cancel;
    clearInterval(recording.tick);
    for (const track of recording.stream.getTracks()) track.stop();
    void recording.audio?.close().catch(() => {});
    if (recording.recorder.state !== "inactive") recording.recorder.stop();
    this.#host.root.querySelector<HTMLElement>(".mic")!.style.removeProperty("--level");
    if (cancel) {
      this.#recording = null;
      this.#drawMicrophone();
    }
  }

  /** The recording, written down by the server, put in the box where the cursor is (not sent). */
  async #recorded(type: string, chunks: Blob[]): Promise<void> {
    const recording = this.#recording;
    this.#recording = null;
    if (!recording || recording.cancelled || chunks.length === 0) {
      this.#drawMicrophone();
      return;
    }
    this.#drawMicrophone("working");
    try {
      const language = this.#host.root.querySelector<HTMLSelectElement>(".mic-language")!.value;
      const path = `transcribe${language ? `?language=${encodeURIComponent(language)}` : ""}`;
      const response = await fetch(this.#host.url(path), {
        method: "POST",
        headers: { "content-type": type },
        body: new Blob(chunks, { type }),
      });
      if (!response.ok) throw new Error(await problem(response));
      const { text, fellBack } = (await response.json()) as { text: string; fellBack?: string };
      if (text) this.#insert(text);
      // the other computer meant to write it down (the PC's speech model) didn't: this one did
      if (fellBack) this.#host.note(this.#host.say("dictatedHere", { device: fellBack }));
    } catch (error) {
      this.#host.note(this.#host.say("couldntTranscribe", { error: (error as Error).message }));
    } finally {
      this.#drawMicrophone();
    }
  }

  /** Text put in the message box at the cursor, spaced from what's around it. */
  #insert(text: string): void {
    const box = this.#host.input;
    const start = box.selectionStart ?? box.value.length;
    const end = box.selectionEnd ?? start;
    const before = box.value.slice(0, start);
    const after = box.value.slice(end);
    const piece = `${before && !/\s$/.test(before) ? " " : ""}${text}${after && !/^\s/.test(after) ? " " : ""}`;
    box.setRangeText(piece, start, end, "end");
    box.dispatchEvent(new Event("input", { bubbles: true }));
    box.focus();
  }
}
