# Local models on another computer

The `local` agent finds model servers on 127.0.0.1 only, and reads llamatop's key from llamatop's settings
file on the same computer. hifz, digest and medstation should also reach the models llamatop runs on the
user's main PC, over Tailscale (medstation on an office PC, digest on a laptop without a GPU), with nothing to
type. Proposed on 2026-12-10, rewritten the same day: the first version (an address and key form, a settings
file, the key encrypted with safeStorage) is replaced by finding the PC through Tailscale. Built on 2026-12-16
(the model list, the notes, hifz, digest, medstation; the typed address "when finding fails" is not), with
voice below; not tried between two computers yet.

**Needs first:** `@sigmasd/tailnet` ([helix-top's plan](../../../helix-top/docs/plans/tailnet-package.md)) and
llamatop's "Your own devices don't need the key" ([llamatop's plan](../../../llamatop/docs/plans/own-devices.md)).

**The model list (`src/local-models.ts`).**

- An app turns it on: `local({ devices: true })`, off by default, because some apps promise that nothing leaves
  the computer (medstation: "Modèle local … nothing leaves the computer"), and an update mustn't quietly break
  that. hifz and digest turn it on; medstation too, with its words changed (below).
- Besides 127.0.0.1, the user's own online devices (`devices()` from `@sigmasd/tailnet`; phones and tablets
  skipped) are asked for `/v1/models` on llamatop's port (9931) without a key, in parallel, with the 1.5 s
  timeout. A gateway that answers is listed as a server named after the device (`pc`), its models'
  values `pc/<id>`, after the app's own server and the ones found here. No Tailscale: nothing changes.
- Models with `meta.kind === "transcribe"` (llamatop's speech model) are left out, for every server: the local
  llamatop's speech model shows as a chat model today.
- Why one isn't there, in the model list: a device that ran llamatop before and is offline now ("pc is off"),
  or a gateway that wants the key ("Turn on 'Your own devices don't need the key' in pc's llamatop"). The
  devices seen with a gateway are remembered in the `store` folder (names only), so "off" can be said.
- A model on another device is never picked by default (the first model of a new chat is one on this computer
  when there is one), and its label says where it runs (`Qwen4-35B-A3B · pc`), in the menu and under the
  answer.
- A chat open on a model of the PC that goes away (PC off) says so, and offers the models still listed.

**When finding fails** (no `tailscale` command, as with the macOS App Store build; another port; another
Tailscale account): later, an address-only field at the end of the Local model list, saved in the `store`
folder. No key, so nothing to encrypt. `LocalOptions.url` already takes one.

**Voice (after the above).** chatServer's `transcribe` is already an option: a second engine posts the recording
to the gateway's `/v1/audio/transcriptions` on the PC when one is listed with a `transcribe` model, and falls
back to transcribe.cpp here when the PC is off or slow. The app chooses (`transcribe: remote(local)`); the user
sees where it went only if it falls back. Built on 2026-12-16 (src/remote-speech.ts, tests/remote-speech.test.ts;
hifz uses it): tried in hifz with a fake `tailscale` and a fake gateway; not yet with the PC's real speech model.

**Tests** (`tests/local.test.ts`, fake `tailscale` and fake servers): a peer's gateway listed with the local ones,
no key sent; the speech model left out; an offline peer seen before → "off"; a 401 → the hint; no Tailscale →
as today; `devices` off → no device asked; a new chat starts on a model of this computer when there is one.
Then by hand from the laptop against the PC, and from the office PC with medstation.

**The apps.** hifz and digest: the next `@sigmasd/acp-chat` minor, and `devices: true`. medstation
(`link:../acp-chat`, on the office PC, which has no GPU): its next build, `devices: true`, and its words about
the local model changed from "on this PC, nothing leaves the computer" to "on this PC or one of your own
computers over Tailscale" (README, the assistant panel's note in app/ui/index.html), with what is sent unchanged
(no name, birth date or note; names and numbers taken out of free text). See medstation's TODO. Nothing for the
user to type in any of them.
