// The panel's own CSS, inside its shadow DOM (element.ts). The page colours it through CSS variables
// (--chat-bg, --chat-text, --chat-accent…), which default to the system's light or dark colours.

export const STYLE = `
:host { display: flex; flex-direction: column; min-height: 0; font: inherit; color: var(--chat-text, CanvasText);
  background: var(--chat-bg, Canvas);
  --_muted: var(--chat-muted, color-mix(in srgb, currentColor 60%, transparent));
  --_line: var(--chat-line, color-mix(in srgb, currentColor 16%, transparent));
  --_surface: var(--chat-surface, color-mix(in srgb, currentColor 4%, var(--chat-bg, Canvas)));
  --_accent: var(--chat-accent, LinkText);
  --_accent-soft: var(--chat-accent-soft, color-mix(in srgb, var(--_accent) 14%, var(--chat-bg, Canvas)));
  --_error: var(--chat-error, #b3261e); }
[hidden] { display: none !important; }
.log { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 1rem;
  display: flex; flex-direction: column; gap: 1rem; }
.hint { margin: auto; max-width: 22rem; text-align: center; color: var(--_muted); font-size: .9rem; }
.hint .install { display: inline-block; margin-top: .5em; font-weight: 600; }
.hint .install a { color: var(--_accent); }
.check { display: inline-block; margin-inline: .3em; padding: 0 .4rem; border: 1px solid currentColor; border-radius: 999px;
  font: 600 .7rem/1.35 system-ui, sans-serif; vertical-align: middle; white-space: nowrap; text-decoration: none;
  color: var(--_accent); }
.check.warn { color: var(--_error); }
a.check:hover { background: var(--_accent-soft); }
.rtl { font-family: var(--chat-rtl-font, inherit); font-size: var(--chat-rtl-size, 1em); line-height: 1; }
/* Lines with right-to-left words get room for them, all alike (the words themselves don't push lines apart) */
.agent p:has(.rtl), .agent li:has(.rtl) { line-height: 2.1; }
/* A quoted line (vocalized right-to-left text): a line of its own, right to left, in the page's quote size */
.agent .quote { display: block; margin: .35em 0; font-size: var(--chat-quote-size, 1.25em); line-height: 2;
  font-family: var(--chat-rtl-font, inherit); }
.agent .quote .rtl { font-size: 1em; }
/* Emphasis on right-to-left words: in the accent colour (fonts for them often have no bold, and a faked one
   smears their marks) */
strong .rtl { font-synthesis: none; color: var(--_accent); }
.user { align-self: flex-end; max-width: 85%; padding: .5rem .8rem; border-radius: 14px 14px 4px 14px;
  background: var(--_accent-soft); white-space: pre-wrap; overflow-wrap: anywhere; }
.agent { line-height: 1.55; overflow-wrap: anywhere; }
.mic { gap: .25rem; }
/* a narrow panel: the settings pill gives way (its text ends in …), the buttons keep their size */
.card > .row .pill { min-width: 0; }
.card > .row .mic, .card > .row .mic-choice, .card > .row .send { flex-shrink: 0; }
/* the language choice: a pill like the settings one, its ▾ drawn at the end of the text whichever way the page
   runs (a native select puts its arrow on the right even in Arabic) */
.mic-choice { position: relative; display: inline-flex; flex-shrink: 0; }
.mic-choice::after { content: "▾"; position: absolute; inset-inline-end: .55rem; top: 50%; transform: translateY(-50%);
  font-size: .7rem; color: var(--_muted); pointer-events: none; }
.mic-language { appearance: none; -webkit-appearance: none; max-width: 7.5rem; padding-block: .22rem;
  padding-inline: .65rem 1.4rem; font-size: .78rem; color: var(--_muted); background: var(--chat-bg, Canvas);
  border: 1px solid var(--_line); border-radius: 999px; cursor: pointer; }
.mic-language:hover, .mic-language:focus-visible { color: var(--chat-text, CanvasText); border-color: var(--_muted); outline: none; }
.mic.recording { color: var(--_error);
  box-shadow: 0 0 0 calc(var(--level, 0) * 7px) color-mix(in srgb, var(--_error) 30%, transparent); }
.mic .time { font-size: .75rem; font-variant-numeric: tabular-nums; }
.mic.working { cursor: progress; animation: pulse 1.2s ease-in-out infinite; }
.mic.setup { opacity: .6; }
.mic.setup:hover { opacity: 1; }
.mic-setup { margin: 0 0 .5rem; padding: .6rem .75rem; border: 1px solid var(--_line, rgba(127,127,127,.3)); border-radius: .6rem; font-size: .85rem; display: flex; flex-wrap: wrap; gap: .4rem .6rem; align-items: center; }
.mic-setup p { margin: 0; flex-basis: 100%; }
.mic-setup progress { flex: 1; accent-color: var(--_accent); }
.mic-setup button { font: inherit; border-radius: .5rem; padding: .25rem .8rem; cursor: pointer; border: 1px solid transparent; }
.mic-setup .primary { background: var(--_accent); color: var(--chat-on-accent, #fff); }
.mic-setup .quiet { background: none; color: var(--_muted); }
.copy { display: inline-flex; align-items: center; justify-content: center; color: var(--_muted); background: none;
  border: 0; padding: .25rem; border-radius: 6px; cursor: pointer; }
.copy svg { width: 15px; height: 15px; }
.copy.failed { color: var(--_error); }
.copy:hover { color: var(--chat-text, CanvasText); background: var(--_surface); }
.copy.mine { align-self: flex-end; margin-top: -.85rem; }
.agent > .copy { margin: .25rem 0 0 -.3rem; }
/* with a mouse: shown on the message it copies; on a touch screen, always */
@media (hover: hover) {
  .copy { opacity: 0; transition: opacity .15s; }
  .user:hover + .copy, .agent:hover > .copy, .copy:hover, .copy:focus-visible, .copy.done { opacity: 1; }
}
.agent > .text > :first-child { margin-top: 0; }
.agent > .text > :last-child { margin-bottom: 0; }
.agent > .step { font-size: .84rem; color: var(--_muted); margin-bottom: .25rem; }
.agent > .tools + .text { margin-top: .35rem; }
/* what the app shows (a card): its own markup, given room */
.agent > .app { margin: .5rem 0; }
.user .images { color: var(--_muted); font-size: .85em; }
.agent p, .agent ul, .agent ol, .agent pre { margin: .55em 0; }
.agent ul, .agent ol { padding-inline-start: 1.3em; }
.agent li { margin: .15em 0; }
.agent a { color: var(--_accent); }
.agent code { font-size: .88em; background: var(--_surface); border: 1px solid var(--_line); border-radius: 4px;
  padding: 0 .25em; }
.agent pre { overflow-x: auto; padding: .55rem .7rem; background: var(--_surface); border: 1px solid var(--_line);
  border-radius: 8px; font-size: .85em; }
.agent pre code { background: none; border: 0; padding: 0; }
.agent .table { overflow-x: auto; margin: .55em 0; }
.agent table { border-collapse: collapse; font-size: .92em; }
.agent th, .agent td { border: 1px solid var(--_line); padding: .3rem .55rem; vertical-align: top; text-align: start; }
.agent th { background: var(--_surface); font-weight: 600; }
.cites { font-size: .68em; line-height: 0; margin-left: .1em; }
.cite { font-weight: 600; text-decoration: none; }
.cite + .cite::before { content: ","; margin-right: .1em; color: var(--_muted); }
.tools { list-style: none; margin: 0 0 .45rem; padding: 0; font-size: .78rem; color: var(--_muted); }
.tools li { margin: .1rem 0; }
.tools .refused { color: var(--_error); }
.tools summary { cursor: pointer; list-style: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tools summary::-webkit-details-marker { display: none; }
.tools summary:hover { color: var(--chat-text, CanvasText); }
.tools .arg { opacity: .75; }
.tools .call { margin: .3rem 0 .5rem 1rem; padding: .45rem .6rem; border: 1px solid var(--_line); border-radius: 8px;
  background: var(--_surface); color: var(--chat-text, CanvasText); }
.tools .call b { display: block; font-size: .72rem; font-weight: 600; color: var(--_muted); margin: .25rem 0 .15rem; }
.tools .call b:first-child { margin-top: 0; }
.tools .call pre { margin: 0; max-height: 14rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere;
  font-size: .75rem; }
.thinking { color: var(--_muted); font-size: .85rem; }
.thinking::after { content: "…"; display: inline-block; animation: pulse 1.2s ease-in-out infinite; }
@keyframes pulse { 50% { opacity: .2; } }
.note { margin: .4rem 0 0; font-size: .78rem; color: var(--_muted); }
.error { margin: .4rem 0 0; font-size: .85rem; color: var(--_error); }
.head { display: flex; align-items: center; gap: .15rem; padding: .45rem .6rem .45rem .9rem;
  border-bottom: 1px solid var(--_line); }
.head .title { flex: 1; font-weight: 600; font-size: .95rem; }
form { position: relative; display: flex; flex-direction: column; padding: .2rem .6rem .6rem; }
/* the composer: the message, then the settings pill, the microphone and Send, in one card */
.card { display: flex; flex-direction: column; gap: .25rem; padding: .35rem .4rem .4rem; border: 1px solid var(--_line);
  border-radius: 16px; background: var(--_surface); }
/* images pasted into the message, until it goes: thumbnails, each with ✕ */
.pasted { display: flex; flex-wrap: wrap; gap: .35rem; padding: .1rem .15rem 0; }
.queued { display: flex; flex-direction: column; gap: .35rem; margin-bottom: .4rem; }
.queued-item { display: flex; align-items: center; gap: .25rem; border-radius: 1rem; background: var(--_surface); border: 1px solid color-mix(in srgb, currentColor 12%, transparent); }
.queued-body { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: stretch; gap: .1rem; text-align: start; font: inherit; color: inherit; background: none; border: 0; padding: .4rem .2rem .4rem .9rem; cursor: pointer; }
.queued-state { font-size: .75rem; opacity: .65; }
.queued-text { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; white-space: pre-wrap; }
.unqueue { background: none; border: 0; color: inherit; opacity: .6; cursor: pointer; padding: .4rem .7rem; font: inherit; }
.unqueue:hover { opacity: 1; }
.thumb { position: relative; display: block; }
.thumb img { display: block; height: 3.5rem; max-width: 7rem; object-fit: cover; border: 1px solid var(--_line);
  border-radius: 8px; }
.unpaste { position: absolute; top: -.35rem; inset-inline-end: -.35rem; width: 1.25rem; height: 1.25rem; padding: 0;
  font-size: .7rem; line-height: 1; color: var(--chat-text, CanvasText); background: var(--chat-bg, Canvas);
  border: 1px solid var(--_line); border-radius: 50%; cursor: pointer; }
.unpaste:hover { border-color: var(--_muted); }
.card:focus-within { border-color: color-mix(in srgb, var(--_accent) 55%, var(--_line)); }
.grow { flex: 1; }
.pill { display: inline-flex; align-items: center; gap: .3rem; max-width: 70%; padding: .22rem .65rem; font-size: .78rem;
  color: var(--_muted); background: var(--chat-bg, Canvas); border: 1px solid var(--_line); border-radius: 999px;
  cursor: pointer; }
.pill::after { content: "▾"; font-size: .7rem; }
.pill:hover, .pill[aria-expanded="true"] { color: var(--chat-text, CanvasText); border-color: var(--_muted); }
.pill-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* the agent's menus, opened from the pill: above the composer */
.choices { position: absolute; inset-inline: .6rem; bottom: calc(100% - .1rem); z-index: 1; display: flex; flex-wrap: wrap;
  align-items: center; gap: .5rem .9rem; padding: .6rem .7rem; background: var(--chat-bg, Canvas);
  border: 1px solid var(--_line); border-radius: 12px; box-shadow: 0 -8px 28px rgb(0 0 0 / .18); }
.model { max-width: 12rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left;
  background: var(--chat-bg, Canvas); border: 1px solid var(--_line); border-radius: 8px; padding: .28rem .55rem;
  cursor: pointer; }
.model::after { content: " ▾"; color: var(--_muted); }
.model:disabled { cursor: default; opacity: .6; }
.models { position: absolute; left: .6rem; right: .6rem; bottom: calc(100% - .2rem); z-index: 2; display: flex;
  flex-direction: column; gap: .4rem; max-height: min(26rem, 60vh); padding: .5rem; background: var(--chat-bg, Canvas);
  border: 1px solid var(--_line); border-radius: 12px; box-shadow: 0 -8px 28px rgb(0 0 0 / .18); }
.models input[type=search] { font: inherit; font-size: .88rem; color: inherit; padding: .4rem .6rem;
  background: var(--_surface); border: 1px solid var(--_line); border-radius: 8px; }
.models .free { display: flex; align-items: center; gap: .35rem; font-size: .8rem; color: var(--_muted); }
.models ul { list-style: none; margin: 0; padding: 0; overflow-y: auto; overflow-x: hidden;
  overscroll-behavior: contain; }
/* a long id-like name ("claude/claude-haiku-4-5-20251001") wraps rather than widening the list */
.models .name { min-width: 0; overflow-wrap: anywhere; }
.models li { display: flex; align-items: baseline; gap: .45rem; padding: .35rem .5rem; border-radius: 7px;
  cursor: pointer; font-size: .86rem; }
.models li.active { background: var(--_accent-soft); }
.models li.group { cursor: default; padding: .55rem .5rem .2rem; font-size: .74rem; font-weight: 650;
  color: var(--_muted); text-transform: uppercase; letter-spacing: .04em; }
.models li.folder .name { color: var(--_muted); }
.models li.inner { padding-inline-start: 1.4rem; }
.models li[aria-selected="true"] .name { font-weight: 650; }
.models li[aria-selected="true"] .name::after { content: " ✓"; color: var(--_accent); }
.models .id { margin-left: auto; font-size: .72rem; color: var(--_muted); overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; min-width: 0; }
.models .tag { font-size: .68rem; font-weight: 600; color: var(--_accent);
  border: 1px solid currentColor; border-radius: 999px; padding: 0 .4rem; }
.models li.empty { cursor: default; color: var(--_muted); }
.models li.note { cursor: default; color: var(--_muted); font-size: 0.9em; white-space: normal; }
textarea { font: inherit; color: inherit; resize: none; min-height: 2.6rem; max-height: 12rem; field-sizing: content;
  padding: .4rem .45rem; background: transparent; border: 0; outline: none; }
/* empty, the box runs the page's way (dir="auto" alone would set its placeholder left to right) */
textarea:placeholder-shown { unicode-bidi: isolate; direction: inherit; }
.row { display: flex; align-items: center; gap: .3rem; }
.past { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: .8rem 1rem; }
.past-head { display: flex; align-items: center; gap: .35rem; margin-bottom: .6rem; }
.icon { display: inline-flex; align-items: center; justify-content: center; color: var(--_muted); background: none;
  border: 0; border-radius: 7px; padding: .3rem; cursor: pointer; }
.icon svg { width: 16px; height: 16px; }
.icon:hover { color: var(--chat-text, CanvasText); background: var(--_surface); }
.past ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .35rem; }
.past li { position: relative; display: flex; align-items: stretch; gap: .2rem; }
.past .group { margin: .8rem 0 .35rem; font-size: .72rem; font-weight: 600; letter-spacing: .06em; text-transform: uppercase;
  color: var(--_muted); }
.past .group:first-of-type { margin-top: .2rem; }
.past .top { display: flex; align-items: center; gap: .45rem; min-width: 0; }
.past .spinner { flex: none; width: 11px; height: 11px; border-radius: 50%; border: 2px solid var(--_line);
  border-top-color: var(--_accent); animation: spin .8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .past .spinner { animation-duration: 3s; } }
.past .more { align-self: center; opacity: .55; }
.past li:hover .more, .past li:focus-within .more, .past .more[aria-expanded="true"] { opacity: 1; }
.past .rename { font: inherit; font-size: .9rem; color: inherit; min-width: 0; flex: 1; padding: .1rem .3rem;
  background: var(--chat-bg, Canvas); border: 1px solid var(--_accent); border-radius: 6px; }
.past .menu { position: absolute; right: 0; top: calc(100% - .2rem); z-index: 2; min-width: 11rem; display: flex;
  flex-direction: column; padding: .3rem; background: var(--chat-bg, Canvas); border: 1px solid var(--_line);
  border-radius: 10px; box-shadow: 0 10px 28px rgb(0 0 0 / .22); }
.past .menu button { display: flex; justify-content: space-between; gap: 1rem; font: inherit; font-size: .85rem;
  color: inherit; text-align: left; background: none; border: 0; border-radius: 7px; padding: .35rem .55rem;
  cursor: pointer; }
.past .menu button:hover, .past .menu button:focus-visible { background: var(--_surface); outline: none; }
.past .menu kbd { font: inherit; font-size: .75rem; color: var(--_muted); }
.past .menu .danger { color: var(--_error); }
.past .menu hr { border: 0; border-top: 1px solid var(--_line); margin: .25rem 0; width: 100%; }
.past li.dragging { opacity: .45; }
.past li.drop-before::before, .past li.drop-after::after { content: ""; position: absolute; left: 0; right: 0;
  height: 2px; background: var(--_accent); border-radius: 1px; }
.past li.drop-before::before { top: -.25rem; }
.past li.drop-after::after { bottom: -.25rem; }
.past li[data-sure="1"] .open { border-color: var(--_error); }
.past .open { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: .1rem; text-align: left; font: inherit;
  color: inherit; padding: .45rem .65rem; background: var(--_surface); border: 1px solid var(--_line);
  border-radius: 10px; cursor: pointer; }
.past .open:hover { border-color: var(--_muted); }
.past li.current .open { border-color: var(--_accent); }
.past .title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: .9rem; }
.past .meta { font-size: .74rem; color: var(--_muted); }
.settings { display: contents; }
.settings.waiting .setting { opacity: .55; }
.setting { display: inline-flex; align-items: center; gap: .3rem; font-size: .75rem; color: var(--_muted); }
select, button { font: inherit; font-size: .82rem; color: inherit; }
select { max-width: 10rem; text-overflow: ellipsis; }
select { background: var(--chat-bg, Canvas); border: 1px solid var(--_line); border-radius: 8px; padding: .28rem .45rem; }
/* The ↓ over the box, while the log has more below what's on screen */
.to-end { position: absolute; bottom: 100%; left: 50%; transform: translate(-50%, -.5rem); z-index: 1;
  display: inline-flex; align-items: center; justify-content: center; width: 2.2rem; height: 2.2rem; padding: 0;
  border: 1px solid var(--_line); border-radius: 50%; cursor: pointer; color: var(--chat-text, CanvasText);
  background: var(--chat-bg, Canvas); box-shadow: 0 2px 8px rgb(0 0 0 / .18); }
.to-end[hidden] { display: none; }
.to-end svg { width: 16px; height: 16px; }
/* Send: a round button; Stop while an answer is being written */
.send { display: inline-flex; align-items: center; justify-content: center; width: 2rem; height: 2rem; padding: 0;
  border: 0; border-radius: 50%; cursor: pointer; color: var(--chat-bg, Canvas); background: var(--_accent); }
.send svg { width: 16px; height: 16px; }
.send.stop { color: var(--chat-text, CanvasText); background: var(--chat-bg, Canvas); box-shadow: inset 0 0 0 1px var(--_line); }
.send:disabled { opacity: .5; cursor: default; }
`;
