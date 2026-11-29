/** Keeps the keyboard inside an open dialog, and gives focus back to where it was when the dialog closes. */

const DIALOG = '[role="dialog"][aria-modal="true"]';
const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

const visible = (el: HTMLElement): boolean => !(el as HTMLInputElement).disabled && el.getClientRects().length > 0;
const focusables = (dialog: HTMLElement): HTMLElement[] => Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(visible);

/** Watches the page for dialogs; returns a function that stops it. One dialog at a time is "on top": the last in the page. */
export function watchDialogs(): () => void {
  const open: { el: HTMLElement; opener: HTMLElement | null }[] = [];
  let outside: HTMLElement | null = null; // the last thing focused outside any dialog

  const onFocusIn = (e: FocusEvent) => {
    const t = e.target as HTMLElement;
    if (!t.closest(DIALOG)) outside = t;
  };

  const sync = () => {
    const now = Array.from(document.querySelectorAll<HTMLElement>(DIALOG));
    for (let i = open.length - 1; i >= 0; i--) {
      const entry = open[i]!;
      if (now.includes(entry.el)) continue;
      open.splice(i, 1);
      const active = document.activeElement;
      // focus was lost with the dialog: return it to what opened it
      if (!active || active === document.body || !document.body.contains(active)) {
        if (entry.opener && document.body.contains(entry.opener)) entry.opener.focus();
      }
    }
    for (const el of now) {
      if (open.some((o) => o.el === el)) continue;
      open.push({ el, opener: outside });
      if (!el.contains(document.activeElement)) (focusables(el)[0] ?? el).focus();
    }
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Tab") return;
    const top = open[open.length - 1]?.el;
    if (!top) return;
    const items = focusables(top);
    if (items.length === 0) return void e.preventDefault();
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const active = document.activeElement;
    if (!top.contains(active)) {
      e.preventDefault();
      first.focus();
    } else if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const observer = new MutationObserver(sync);
  observer.observe(document.body, { childList: true, subtree: true });
  document.addEventListener("focusin", onFocusIn);
  document.addEventListener("keydown", onKey, true);
  sync();
  return () => {
    observer.disconnect();
    document.removeEventListener("focusin", onFocusIn);
    document.removeEventListener("keydown", onKey, true);
  };
}
