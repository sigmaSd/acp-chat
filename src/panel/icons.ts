// The panel's icons (element.ts): small SVGs drawn with the text's colour, and a button made of one.

// The copy button's icons: two sheets (copy), a check (copied), a cross (couldn't).
export const ICON = (paths: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
export const COPY_ICON = ICON(
  '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
);
export const CHECK_ICON = ICON('<path d="M20 6 9 17l-5-5"/>');
export const BACK_ICON = ICON('<path d="M19 12H5M12 19l-7-7 7-7"/>');
export const MAXIMIZE_ICON = ICON('<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>');
export const MIC_ICON = ICON(
  '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/>',
);
export const STOP_ICON = ICON('<rect x="6" y="6" width="12" height="12" rx="2"/>');
export const SEND_ICON = ICON('<path d="M12 19V5M5 12l7-7 7 7"/>');
export const TO_END_ICON = ICON('<path d="M12 5v14M19 12l-7 7-7-7"/>');
export const HISTORY_ICON = ICON('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l4 2"/>');
export const NEW_ICON = ICON('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>');
export const RESTORE_ICON = ICON('<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>');
export const MORE_ICON = ICON(
  '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
);

/** A button that's an icon, named for screen readers and in its tooltip. */
export function iconButton(icon: string, label: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "icon";
  button.innerHTML = icon;
  button.title = label;
  button.setAttribute("aria-label", label);
  return button;
}
export const FAILED_ICON = ICON('<path d="M18 6 6 18M6 6l12 12"/>');
