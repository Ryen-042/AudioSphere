/** Small stroke icons (24x24). Decorative: buttons carry their own labels. */
const PATHS = {
  import: "M12 3v12 M7 10l5 5 5-5 M5 21h14",
  insert: "M12 5v14 M5 12h14",
  split: "M12 3v18 M8 7l-4 5 4 5 M16 7l4 5-4 5",
  trash: "M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 11v6 M14 11v6",
  undo: "M9 14L4 9l5-5 M4 9h10a6 6 0 0 1 0 12h-3",
  redo: "M15 14l5-5-5-5 M20 9H10a6 6 0 0 0 0 12h3",
  zoomIn: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M21 21l-5-5 M8 11h6 M11 8v6",
  zoomOut: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M21 21l-5-5 M8 11h6",
  loop: "M17 2l4 4-4 4 M3 11V9a3 3 0 0 1 3-3h15 M7 22l-4-4 4-4 M21 13v2a3 3 0 0 1-3 3H3",
  fit: "M4 9V4h5 M20 9V4h-5 M4 15v5h5 M20 15v5h-5",
  export: "M12 15V3 M7 8l5-5 5 5 M5 21h14",
  save: "M5 3h11l3 3v15H5z M8 3v6h7V3 M8 21v-7h8v7",
  open: "M3 6h6l2 2h10v11H3z",
  wave: "M3 12h1 M7 8v8 M11 4v16 M15 8v8 M19 10v4 M22 12h-1",
  copy: "M9 9h11v11H9z M5 15V4h11",
  cut: "M6 4l12 16 M18 4L6 20 M5 17a2 2 0 1 0 0.01 0 M19 17a2 2 0 1 0 0.01 0",
  paste: "M8 5H5v16h14V5h-3 M8 3h8v4H8z M9 12h6 M9 16h6",
  combine: "M4 6h7v12H4z M13 6h7v12h-7z M11 12h2",
  chevron: "M6 9l6 6 6-6",
  close: "M6 6l12 12 M18 6L6 18",
  play: "M8 5l11 7-11 7z",
  pause: "M8 5h3v14H8z M13 5h3v14h-3z",
  silence: "M3 12h4 M17 12h4 M10 7v10 M14 9v6 M7 9l-3 3 3 3 M17 9l3 3-3 3",
  panel: "M3 5h18v14H3z M9 5v14",
  flag: "M5 21V4 M5 4h12l-2 4 2 4H5",
  tag: "M3 3h8l10 10-8 8L3 11z M7.5 7.5h.01",
  more: "M5 12a1 1 0 1 0 0.01 0 M12 12a1 1 0 1 0 0.01 0 M19 12a1 1 0 1 0 0.01 0",
  settings: "M12 8.5a3.5 3.5 0 1 0 0.01 0 M10.3 2.5h3.4l.5 2.4 1.7.7 2.1-1.3 2.4 2.4-1.3 2.1.7 1.7 2.4.5v3.4l-2.4.5-.7 1.7 1.3 2.1-2.4 2.4-2.1-1.3-1.7.7-.5 2.4h-3.4l-.5-2.4-1.7-.7-2.1 1.3-2.4-2.4 1.3-2.1-.7-1.7-2.4-.5v-3.4l2.4-.5.7-1.7-1.3-2.1 2.4-2.4 2.1 1.3 1.7-.7z",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
