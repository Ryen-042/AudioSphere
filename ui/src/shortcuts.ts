/** The keyboard shortcuts: what each does, its default keys, and how a key press becomes a combination like "Ctrl+Shift+Z". */

export const SHORTCUTS = [
  { id: "play", label: "Play / pause", key: "Space" },
  { id: "slower", label: "Slower playback", key: "Q" },
  { id: "faster", label: "Faster playback", key: "E" },
  { id: "loop", label: "Repeat playback (loop)", key: "L" },
  { id: "rename", label: "Rename the selected clip", key: "F2" },
  { id: "marker", label: "Add a marker at the playhead", key: "M" },
  { id: "split", label: "Split at the playhead", key: "S" },
  { id: "remove", label: "Delete the selection", key: "Delete" },
  { id: "copy", label: "Copy", key: "Ctrl+C" },
  { id: "cut", label: "Cut", key: "Ctrl+X" },
  { id: "paste", label: "Paste", key: "Ctrl+V" },
  { id: "undo", label: "Undo", key: "Ctrl+Z" },
  { id: "redo", label: "Redo", key: "Ctrl+Y" },
  { id: "save", label: "Save the project", key: "Ctrl+S" },
  { id: "open", label: "Open a project", key: "Ctrl+O" },
  { id: "toggleLibrary", label: "Show / hide the library", key: "Ctrl+B" },
  { id: "nudgeLeft", label: "Move the clip earlier", key: "Alt+ArrowLeft" },
  { id: "nudgeRight", label: "Move the clip later", key: "Alt+ArrowRight" },
] as const;

export type ShortcutId = (typeof SHORTCUTS)[number]["id"];
export type Bindings = Record<ShortcutId, string>;

export const DEFAULT_BINDINGS = Object.fromEntries(SHORTCUTS.map((s) => [s.id, s.key])) as Bindings;

/** The keys in use: the defaults, changed by what the person saved (unknown actions are ignored). */
export function bindings(saved: Record<string, string>): Bindings {
  const result = { ...DEFAULT_BINDINGS };
  for (const s of SHORTCUTS) if (typeof saved[s.id] === "string") result[s.id] = saved[s.id]!;
  return result;
}

/** Only what differs from the defaults is saved. */
export function changes(all: Bindings): Record<string, string> {
  return Object.fromEntries(SHORTCUTS.filter((s) => all[s.id] !== s.key).map((s) => [s.id, all[s.id]]));
}

const MODIFIERS = new Set(["Control", "Alt", "Shift", "Meta", "AltGraph"]);

/** The combination a key press makes, or null while only a modifier is held. */
export function comboOf(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">): string | null {
  if (MODIFIERS.has(e.key)) return null;
  const key = e.key === " " ? "Space" : e.key.length === 1 ? e.key.toUpperCase() : e.key;
  return [e.ctrlKey || e.metaKey ? "Ctrl" : "", e.altKey ? "Alt" : "", e.shiftKey ? "Shift" : "", key].filter(Boolean).join("+");
}

const NAMES: Record<string, string> = { ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓", Delete: "Del" };

/** "Alt+ArrowLeft" as shown to people: "Alt+←". */
export const showCombo = (combo: string): string => combo.split("+").map((p) => NAMES[p] ?? p).join("+");

/** The action already using this combination (other than `id`), or a reason it cannot be used. */
export function problem(all: Bindings, id: ShortcutId, combo: string): string | null {
  if (combo === "Escape") return "Escape is kept for cancelling.";
  if (combo === "Ctrl+Shift+Z" || combo === "Backspace") return `${showCombo(combo)} is always used (redo / delete).`;
  const other = SHORTCUTS.find((s) => s.id !== id && all[s.id] === combo);
  return other ? `${showCombo(combo)} already does “${other.label}”.` : null;
}

/** The action a key combination triggers (Backspace also deletes; Ctrl+Shift+Z also redoes). */
export function actionFor(all: Bindings, combo: string): ShortcutId | null {
  const found = SHORTCUTS.find((s) => all[s.id] === combo);
  if (found) return found.id;
  return combo === "Backspace" ? "remove" : combo === "Ctrl+Shift+Z" ? "redo" : null;
}
