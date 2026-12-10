# Local models on another computer

The `local` agent finds model servers on 127.0.0.1 only, and reads llamatop's key from llamatop's settings
file on the same computer. hifz, digest and medstation should also reach the models llamatop runs on the
user's main PC, over Tailscale (medstation on an office PC, digest on a laptop without a GPU), as Llama Chat
does on the phone. The gateway speaks OpenAI's API with a bearer key, and refuses requests from web pages,
which is fine: acp-chat's Node server makes the calls. Proposed on 2026-12-10, not built yet.

**Where the setting lives.** acp-chat has no settings of its own (only each chat's model and effort), so
`chatServer` gets `settingsFile`: by default `settings.json` in the `store` folder (the chat list already skips
files whose name isn't a chat id). medstation gives its own `Store`, so it passes a path
(`DATA_DIR/acp-chat.json`). The file is readable by the user only, like the chats. Node has no keychain, so
the key is encrypted only when the app gives `secrets: { encrypt, decrypt }` (Electron's `safeStorage`, one
line in each app). The key never goes back to the page (only whether one is saved) and is never logged.

**The model list (`src/local-models.ts`).**

- `remote: {url, key}`: a server named `remote`, labelled with its host, its models' values `remote/<id>`,
  listed after the app's own server and before the ones found here; 5 s timeout instead of 1.5 s.
- Models with `meta.kind === "transcribe"` (llamatop's speech model) are left out, for every server: the local
  llamatop lists its speech model as a chat model today.
- `checkServer()` says why one isn't listed: wrong key (401, 403), can't reach (refused, timeout, no such
  name), not a model server (anything else); else how many models.
- `chatServer` hands the saved server to the local agent (it reads its servers when it starts); saving a
  change restarts that agent, and a chat open on it goes on with the chat so far given again.

**The panel.** The Local agent's model list ends with "Models on another computer…", which turns it into a
small form: address (`pc.tailnet.ts.net:9931`), key ("saved" when there is one), Save (checks first) and
Remove, and a line with the check's result ("3 models", "Wrong key", "Can't reach pc…:9931. Is Tailscale
on?", "Not a model server"). Where no server runs here (the office PC), Local is offered anyway, and picking it
opens the form. Strings in English, French and Arabic.

**Tests** (`tests/local.test.ts`, fake servers): the remote listed with the local ones, its key sent, the speech
model left out; a wrong key and a closed port each list nothing from it, the check names why, and the local
servers are still listed; the routes save the file readable by the user only (the key encrypted with
`secrets`), never return the key, and Remove deletes it. Then by hand against llamatop's gateway at its tailnet
name, ideally from the laptop.

**The apps.** hifz and digest: `@sigmasd/acp-chat` `^0.6.0` (they pass a folder `store`), and `safeStorage` as
`secrets` if wanted. medstation (`link:../acp-chat`): its next build, plus `settingsFile` and `secrets`.
