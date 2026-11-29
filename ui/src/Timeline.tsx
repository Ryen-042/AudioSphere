import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DragEvent, KeyboardEvent, MouseEvent, PointerEvent } from "react";
import { clipDuration, clipStarts, nearestBoundary, setFades, timelineDuration, trimClip } from "./edit.ts";
import type { TrimEdge } from "./edit.ts";
import { formatTime, tickInterval, tickLabel } from "./format.ts";
import { peakRange } from "./waveform.ts";
import type { Clip, Marker, Range, Source } from "./types.ts";

const RULER_H = 30;
const MIN_TRACK_H = 110;
const MAX_TRACK_H = 700;
const SCROLLBAR_H = 16; // room for the horizontal scrollbar under the waveform
export const MIN_PPS = 1;
export const MAX_PPS = 4000;

interface Props {
  clips: Clip[];
  sources: Record<string, Source>;
  peaks: Record<string, Float32Array>;
  selected: string[];
  playhead: number;
  pxPerSec: number;
  /** Bumped by the app to ask for "fit the whole timeline in view". */
  fitToken: number;
  onZoomTo(pxPerSec: number): void;
  onSeek(t: number): void;
  onSelect(id: string, toggle: boolean): void;
  /** Opens the rename dialog for a clip. */
  onRename(id: string): void;
  markers: Marker[];
  /** Opens a marker's name (and delete) dialog. */
  onMarker(index: number): void;
  onClearSelection(): void;
  onMove(id: string, toIndex: number): void;
  /** A part of the timeline was highlighted by dragging on the waveform. */
  range: Range | null;
  /** Draw the file an isolated voice came from behind its waveform. */
  showOriginal: boolean;
  /** Stretches (timeline seconds) a pending edit would remove, shaded on the waveform. */
  cuts: Range[];
  onRange(start: number, end: number): void;
  /** Height in px of the waveform, or null to fill the space the window leaves. */
  trackHeight?: number | null;
  /** Clips a running or waiting task will replace when it finishes. */
  processing?: ReadonlySet<string>;
  onTrim(id: string, edge: TrimEdge, value: number): void;
  /** One of a clip's fades was dragged (or nudged) to `seconds`. */
  onFade(id: string, edge: "in" | "out", seconds: number): void;
}

export function Timeline(p: Props) {
  const { sources, peaks, selected, playhead, pxPerSec: pps } = p;
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [view, setView] = useState({ width: 800, left: 0, height: 0 });
  // the waveform fills the height the timeline is given (see .timeline in the stylesheet)
  const trackH = Math.min(MAX_TRACK_H, Math.max(MIN_TRACK_H, p.trackHeight ?? view.height - RULER_H - SCROLLBAR_H));
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const dragId = useRef<string | null>(null);
  // Dragging on the waveform highlights a range (kept in the app state once released).
  const [live, setLive] = useState<Range | null>(null);
  const rangeDrag = useRef<{ x: number; t: number; captured: boolean; range: Range | null } | null>(null);
  const zoomAnchor = useRef<{ time: number; offset: number } | null>(null);
  const prevPps = useRef(pps);

  // An edge being dragged: shown live, committed (one undo step) on release.
  const [trim, setTrim] = useState<{ id: string; edge: TrimEdge; value: number } | null>(null);
  const trimDrag = useRef<{ id: string; edge: TrimEdge; x: number; origin: number; value: number } | null>(null);
  const [fade, setFade] = useState<{ id: string; edge: "in" | "out"; seconds: number } | null>(null);
  const fadeDrag = useRef<{ id: string; edge: "in" | "out"; x: number; origin: number; seconds: number } | null>(null);
  const clips = useMemo(() => {
    const target = trim && p.clips.find((c) => c.id === trim.id);
    let list = p.clips;
    if (trim && target) list = trimClip(list, trim.id, trim.edge, trim.value, sources[target.source]?.duration ?? Infinity);
    return fade ? setFades(list, [fade.id], fade.edge, fade.seconds) : list;
  }, [p.clips, trim, fade, sources]);

  const starts = useMemo(() => clipStarts(clips), [clips]);
  const total = timelineDuration(clips);
  const contentWidth = Math.max(view.width, (total + Math.max(2, total * 0.05)) * pps + 40);
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  // Track the scroll container's size and scroll position.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setView((v) => ({ ...v, width: el.clientWidth, height: el.clientHeight }));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Ctrl+wheel zooms around the pointer. Needs a non-passive native listener.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const content = contentRef.current?.getBoundingClientRect();
      if (!content) return;
      zoomAnchor.current = { time: (e.clientX - content.left) / pps, offset: e.clientX - rect.left };
      p.onZoomTo(Math.min(MAX_PPS, Math.max(MIN_PPS, pps * (e.deltaY < 0 ? 1.25 : 0.8))));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });

  // After a zoom change keep the anchor (pointer, else view centre) in place.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || prevPps.current === pps) return;
    const anchor = zoomAnchor.current ?? {
      time: (el.scrollLeft + el.clientWidth / 2) / prevPps.current,
      offset: el.clientWidth / 2,
    };
    el.scrollLeft = Math.max(0, anchor.time * pps - anchor.offset);
    const left = el.scrollLeft;
    zoomAnchor.current = null;
    prevPps.current = pps;
    setView((v) => ({ ...v, left }));
  }, [pps]);

  // "Fit": zoom so the whole timeline is visible.
  useEffect(() => {
    if (p.fitToken === 0 || total <= 0) return;
    // Same padding as contentWidth, so the fitted timeline needs no scrollbar.
    const padded = total + Math.max(2, total * 0.05);
    p.onZoomTo(Math.min(MAX_PPS, Math.max(MIN_PPS, (view.width - 40) / padded)));
    if (scrollRef.current) scrollRef.current.scrollLeft = 0;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.fitToken]);

  // Keep the playhead on screen when it jumps (insert, seek by keyboard).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const x = playhead * pps;
    if (x < el.scrollLeft || x > el.scrollLeft + el.clientWidth - 24) {
      el.scrollLeft = Math.max(0, x - el.clientWidth / 3);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playhead]);

  // Waveforms: one viewport-sized canvas, redrawn on scroll/zoom/edit.
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(view.width * dpr);
    canvas.height = Math.round(trackH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const css = getComputedStyle(canvas);
    const normal = css.getPropertyValue("--wave").trim() || "#6ea8ff";
    const picked = css.getPropertyValue("--wave-selected").trim() || "#ffffff";
    const original = css.getPropertyValue("--wave-original").trim() || "rgba(255, 180, 84, 0.7)";
    const mid = trackH / 2;
    const amp = mid - 16;
    clips.forEach((clip, i) => {
      const x0 = starts[i]! * pps;
      const x1 = x0 + clipDuration(clip) * pps;
      const from = Math.max(x0, view.left);
      const to = Math.min(x1, view.left + view.width);
      if (to <= from) return;
      const data = peaks[clip.source];
      const origin = sources[clip.source]?.origin;
      const behind = p.showOriginal && origin ? peaks[origin] : undefined;
      if (behind) {
        // what isolation took out shows around the voice
        const offset = sources[clip.source]?.originOffset ?? 0;
        const g = 10 ** (clip.gainDb / 20);
        ctx.fillStyle = original;
        for (let x = Math.floor(from); x < to; x++) {
          const t = offset + clip.start + (x - x0) / pps;
          const [lo, hi] = peakRange(behind, t, t + 1 / pps);
          const top = mid - Math.min(hi * g, 1) * amp;
          const bottom = mid - Math.max(lo * g, -1) * amp;
          ctx.fillRect(x - view.left, top, 1, Math.max(1, bottom - top));
        }
      }
      ctx.fillStyle = selectedSet.has(clip.id) ? picked : normal;
      if (!data) {
        ctx.fillRect(from - view.left, mid, to - from, 1);
      } else {
        const gain = 10 ** (clip.gainDb / 20);
        for (let x = Math.floor(from); x < to; x++) {
          const t = clip.start + (x - x0) / pps;
          const [lo, hi] = peakRange(data, t, t + 1 / pps);
          const top = mid - Math.min(hi * gain, 1) * amp;
          const bottom = mid - Math.max(lo * gain, -1) * amp;
          ctx.fillRect(x - view.left, top, 1, Math.max(1, bottom - top));
        }
      }
      // the fades: what they take away is shaded, the curve is the gain
      for (const [length, edge] of [[clip.fadeIn ?? 0, "in"], [clip.fadeOut ?? 0, "out"]] as const) {
        const width = length * pps;
        if (width < 2) continue;
        const steps = Math.min(32, Math.ceil(width / 4));
        ctx.beginPath();
        for (let k = 0; k <= steps; k++) {
          const along = k / steps; // 0 at the clip's edge, 1 where the fade ends
          const gainHere = 0.5 - 0.5 * Math.cos(Math.PI * along);
          const x = edge === "in" ? x0 + along * width : x1 - along * width;
          const y = trackH * (1 - gainHere);
          if (k === 0) ctx.moveTo(x - view.left, y);
          else ctx.lineTo(x - view.left, y);
        }
        ctx.strokeStyle = "rgba(255, 180, 84, 0.95)";
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.lineTo((edge === "in" ? x0 + width : x1 - width) - view.left, 0);
        ctx.lineTo((edge === "in" ? x0 : x1) - view.left, 0);
        ctx.closePath();
        ctx.fillStyle = "rgba(10, 12, 16, 0.5)";
        ctx.fill();
        ctx.fillStyle = selectedSet.has(clip.id) ? picked : normal;
      }
    });
  }, [clips, starts, peaks, selectedSet, pps, view, trackH, sources, p.showOriginal]);

  const timeAt = (clientX: number): number => {
    const rect = contentRef.current?.getBoundingClientRect();
    return rect ? Math.max(0, (clientX - rect.left) / pps) : 0;
  };

  const scrub = (e: PointerEvent<HTMLElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    p.onSeek(timeAt(e.clientX));
  };
  const scrubMove = (e: PointerEvent<HTMLElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) p.onSeek(timeAt(e.clientX));
  };

  const boundaryAt = (clientX: number) => nearestBoundary(clips, timeAt(clientX));

  const onDragOver = (e: DragEvent) => {
    if (dragId.current === null) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setDropIndex(boundaryAt(e.clientX));
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    const id = dragId.current;
    dragId.current = null;
    setDropIndex(null);
    if (id === null) return;
    const from = clips.findIndex((c) => c.id === id);
    const boundary = boundaryAt(e.clientX);
    if (from >= 0) p.onMove(id, boundary > from ? boundary - 1 : boundary);
  };

  const beginRange = (e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    rangeDrag.current = { x: e.clientX, t: timeAt(e.clientX), captured: false, range: null };
  };
  const moveRange = (e: PointerEvent<HTMLElement>) => {
    const drag = rangeDrag.current;
    if (!drag) return;
    if (!drag.captured) {
      if (Math.abs(e.clientX - drag.x) < 4) return; // still a click
      drag.captured = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    const here = Math.min(Math.max(timeAt(e.clientX), 0), total);
    drag.range = { start: Math.min(drag.t, here), end: Math.max(drag.t, here) };
    setLive(drag.range);
  };
  const endRange = (e: PointerEvent<HTMLElement>, commit: boolean) => {
    const drag = rangeDrag.current;
    rangeDrag.current = null;
    setLive(null);
    if (!drag || !commit) return;
    if (drag.captured) {
      if (drag.range) p.onRange(drag.range.start, drag.range.end);
    } else if (e.target === e.currentTarget || e.target === canvasRef.current) {
      p.onClearSelection(); // a click on empty track
      p.onSeek(timeAt(e.clientX));
    }
  };

  const beginTrim = (e: PointerEvent<HTMLElement>, clip: Clip, edge: TrimEdge) => {
    e.stopPropagation(); // not the start of a range selection
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    trimDrag.current = { id: clip.id, edge, x: e.clientX, origin: clip[edge], value: clip[edge] };
  };
  const moveTrim = (e: PointerEvent<HTMLElement>) => {
    const drag = trimDrag.current;
    if (!drag) return;
    drag.value = drag.origin + (e.clientX - drag.x) / pps;
    setTrim({ id: drag.id, edge: drag.edge, value: drag.value });
  };
  const endTrim = (commit: boolean) => {
    const drag = trimDrag.current;
    trimDrag.current = null;
    setTrim(null);
    if (commit && drag && drag.value !== drag.origin) p.onTrim(drag.id, drag.edge, drag.value);
  };
  const beginFade = (e: PointerEvent<HTMLElement>, clip: Clip, edge: "in" | "out") => {
    e.stopPropagation();
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const origin = (edge === "in" ? clip.fadeIn : clip.fadeOut) ?? 0;
    fadeDrag.current = { id: clip.id, edge, x: e.clientX, origin, seconds: origin };
  };
  const moveFade = (e: PointerEvent<HTMLElement>) => {
    const drag = fadeDrag.current;
    if (!drag) return;
    drag.seconds = Math.max(drag.origin + ((e.clientX - drag.x) / pps) * (drag.edge === "in" ? 1 : -1), 0);
    setFade({ id: drag.id, edge: drag.edge, seconds: drag.seconds });
  };
  const endFade = (commit: boolean) => {
    const drag = fadeDrag.current;
    fadeDrag.current = null;
    setFade(null);
    if (commit && drag && drag.seconds !== drag.origin) p.onFade(drag.id, drag.edge, drag.seconds);
  };
  const onFadeKey = (e: KeyboardEvent, clip: Clip, edge: "in" | "out") => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const grows = (e.key === "ArrowRight") === (edge === "in");
    p.onFade(clip.id, edge, ((edge === "in" ? clip.fadeIn : clip.fadeOut) ?? 0) + (grows ? 1 : -1) * (e.shiftKey ? 0.5 : 0.05));
  };
  const onTrimKey = (e: KeyboardEvent, clip: Clip, edge: TrimEdge) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const step = (e.shiftKey ? 0.1 : 0.01) * (e.key === "ArrowLeft" ? -1 : 1);
    p.onTrim(clip.id, edge, clip[edge] + step);
  };

  const interval = tickInterval(pps);
  const ticks: number[] = [];
  for (let i = 0; i * interval * pps <= contentWidth; i++) ticks.push(i * interval);

  const edges = [...starts, total];
  const dropIsNoop =
    dropIndex !== null &&
    (() => {
      const from = clips.findIndex((c) => c.id === dragId.current);
      return dropIndex === from || dropIndex === from + 1;
    })();

  const onClipKey = (e: KeyboardEvent, clip: Clip) => {
    if (e.key === "Enter") { // Space is reserved for play/pause
      e.preventDefault();
      p.onSelect(clip.id, e.ctrlKey || e.metaKey || e.shiftKey);
      return;
    }
    // ← → (Home, End) move between the clips; Shift+Enter or Ctrl+Enter adds one to the selection
    if (e.altKey || e.ctrlKey || e.metaKey || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const at = clips.findIndex((c) => c.id === clip.id);
    const to = e.key === "Home" ? 0 : e.key === "End" ? clips.length - 1 : at + (e.key === "ArrowLeft" ? -1 : 1);
    const next = clips[Math.min(Math.max(to, 0), clips.length - 1)];
    if (!next) return;
    const buttons = e.currentTarget.parentElement?.querySelectorAll<HTMLElement>("button.clip");
    buttons?.[clips.indexOf(next)]?.focus();
    p.onSelect(next.id, e.shiftKey);
  };

  /** The playhead from the keyboard (the ruler is a slider). */
  const onRulerKey = (e: KeyboardEvent) => {
    const step = e.shiftKey ? 10 : 1;
    const to = e.key === "ArrowLeft" ? playhead - step : e.key === "ArrowRight" ? playhead + step : e.key === "Home" ? 0 : e.key === "End" ? total : null;
    if (to === null || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    p.onSeek(Math.min(Math.max(to, 0), total));
  };

  return (
    <div
      className="timeline"
      style={p.trackHeight ? { flex: "0 0 auto", height: trackH + RULER_H + SCROLLBAR_H, maxHeight: "none" } : undefined}
      ref={scrollRef}
      onScroll={(e) => {
        const left = e.currentTarget.scrollLeft; // read now: currentTarget is null once React finishes dispatch
        setView((v) => ({ ...v, left }));
      }}
    >
      <div className="timeline-content" ref={contentRef} style={{ width: contentWidth }}>
        <div
          className="ruler"
          style={{ height: RULER_H }}
          onPointerDown={scrub}
          onPointerMove={scrubMove}
          role="slider"
          tabIndex={0}
          aria-label="Playhead position"
          aria-valuemin={0}
          aria-valuemax={Math.max(total, 0)}
          aria-valuenow={Math.min(playhead, total)}
          aria-valuetext={formatTime(Math.min(playhead, total))}
          title="Click or drag to move the playhead. With the keyboard: ← → 1 second (Shift 10 s), Home and End."
          onKeyDown={onRulerKey}
        >
          {p.markers.map((m, i) => (
            <button
              key={`${i}-${m.time}`}
              type="button"
              className="marker"
              style={{ left: m.time * pps }}
              title={`${m.name || "Marker"} · ${formatTime(m.time)} (click: go there, double-click or Enter: rename or delete)`}
              aria-label={`Marker ${m.name || i + 1} at ${formatTime(m.time)}`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => p.onSeek(m.time)}
              onDoubleClick={() => p.onMarker(i)}
              onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), p.onMarker(i))}
            >
              <span>{m.name}</span>
            </button>
          ))}
          {ticks.map((t) => (
            <div key={t} className="tick" style={{ left: t * pps }}>
              <span>{tickLabel(t, interval)}</span>
            </div>
          ))}
        </div>

        <div
          className="track"
          style={{ height: trackH }}
          onPointerDown={beginRange}
          onPointerMove={moveRange}
          onPointerUp={(e) => endRange(e, true)}
          onPointerCancel={(e) => endRange(e, false)}
          onDragOver={onDragOver}
          onDrop={onDrop}
          onDragLeave={() => setDropIndex(null)}
        >
          <canvas ref={canvasRef} className="waves" style={{ width: view.width, height: trackH }} role="img"
            aria-label={clips.length === 0 ? "Timeline waveform: no clips yet" : `Timeline waveform: ${clips.length} clip${clips.length === 1 ? "" : "s"}, ${formatTime(total)} long. Use the clip buttons to select.`} />
          {clips.map((clip, i) => {
            const width = Math.max(clipDuration(clip) * pps, 2);
            const source = sources[clip.source];
            const isSelected = selectedSet.has(clip.id);
            return (
              <Fragment key={clip.id}>
              <button
                type="button"
                className={`clip${isSelected ? " selected" : ""}${p.processing?.has(clip.id) ? " processing" : ""}`}
                title={p.processing?.has(clip.id) ? "Being processed: a task replaces it when it finishes" : undefined}
                style={{ left: starts[i]! * pps, width }}
                aria-pressed={isSelected}
                aria-label={`${clip.name ?? source?.name ?? "Clip"}, ${formatTime(clipDuration(clip))}${
                  clip.gainDb ? `, ${clip.gainDb > 0 ? "+" : ""}${clip.gainDb} dB` : ""
                }${source?.origin && clip.wet < 1 ? `, ${Math.round(clip.wet * 100)}% voice` : ""}`}
                onClick={(e: MouseEvent) => {
                  p.onSelect(clip.id, e.ctrlKey || e.metaKey || e.shiftKey);
                  p.onSeek(timeAt(e.clientX));
                }}
                onKeyDown={(e) => onClipKey(e, clip)}
                onDoubleClick={() => p.onRename(clip.id)}
              />
              {width > 24 && (
                <div
                  className="clip-grip"
                  style={{ left: starts[i]! * pps + 8, width: Math.max(width - 16, 0) }}
                  draggable
                  title="Drag to move this clip"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    p.onSelect(clip.id, e.ctrlKey || e.metaKey || e.shiftKey);
                    p.onSeek(timeAt(e.clientX));
                  }}
                  onDoubleClick={() => p.onRename(clip.id)}
                  onDragStart={(e) => {
                    dragId.current = clip.id;
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", clip.id);
                  }}
                  onDragEnd={() => {
                    dragId.current = null;
                    setDropIndex(null);
                  }}
                >
                  {width > 56 && (
                    <span className="clip-label">
                      {clip.name ?? source?.name ?? ""}
                      {source?.origin && clip.wet < 1 && <em>{Math.round(clip.wet * 100)}% voice</em>}
                      {clip.gainDb !== 0 && (
                        <em>
                          {clip.gainDb > 0 ? "+" : ""}
                          {clip.gainDb} dB
                        </em>
                      )}
                    </span>
                  )}
                </div>
              )}
              {width > 60 &&
                (["in", "out"] as const).map((edge) => {
                  const seconds = (edge === "in" ? clip.fadeIn : clip.fadeOut) ?? 0;
                  const at = Math.max(seconds * pps, 14); // a fade of 0 sits just inside the trim handle
                  return (
                    <button
                      key={edge}
                      type="button"
                      className={`fade-handle ${edge}${isSelected ? " selected" : ""}`}
                      style={{ left: starts[i]! * pps + (edge === "in" ? at : width - at) }}
                      aria-label={`Fade ${edge} of ${source?.name ?? "clip"}: ${seconds.toFixed(2)} seconds. Drag, or use the left and right arrow keys.`}
                      title={`Fade ${edge}: ${seconds.toFixed(2)} s`}
                      onPointerDown={(e) => beginFade(e, clip, edge)}
                      onPointerMove={moveFade}
                      onPointerUp={() => endFade(true)}
                      onPointerCancel={() => endFade(false)}
                      onKeyDown={(e) => onFadeKey(e, clip, edge)}
                    />
                  );
                })}
              {width > 24 &&
                (["start", "end"] as const).map((edge) => (
                  <button
                    key={edge}
                    type="button"
                    className={`trim-handle ${edge}${isSelected ? " selected" : ""}`}
                    style={{ left: starts[i]! * pps + (edge === "start" ? 0 : width - 8) }}
                    aria-label={`Trim ${edge === "start" ? "start" : "end"} of ${source?.name ?? "clip"}. Drag, or use the arrow keys.`}
                    title={edge === "start" ? "Trim start" : "Trim end"}
                    onPointerDown={(e) => beginTrim(e, clip, edge)}
                    onPointerMove={moveTrim}
                    onPointerUp={() => endTrim(true)}
                    onPointerCancel={() => endTrim(false)}
                    onKeyDown={(e) => onTrimKey(e, clip, edge)}
                  />
                ))}
              </Fragment>
            );
          })}
          {(live ?? p.range) && (
            <div
              className="range"
              aria-hidden="true"
              style={{
                left: (live ?? p.range)!.start * pps,
                width: ((live ?? p.range)!.end - (live ?? p.range)!.start) * pps,
              }}
            >
              <span>{formatTime((live ?? p.range)!.end - (live ?? p.range)!.start)}</span>
            </div>
          )}
          {p.cuts.map((cut, i) => (
            <div
              key={i}
              className="cut"
              aria-hidden="true"
              style={{ left: cut.start * pps, width: Math.max(2, (cut.end - cut.start) * pps) }}
            />
          ))}
          {dropIndex !== null && !dropIsNoop && (
            <div className="drop-indicator" style={{ left: edges[dropIndex]! * pps }} />
          )}
          {clips.length === 0 && (
            <div className="empty" style={{ width: view.width, height: trackH, marginTop: -trackH }}>
              <p><b>Your timeline is empty.</b></p>
              <ol className="steps muted">
                <li>Import audio: press Import, or drop files on this window.</li>
                <li>Insert a file from the library into the timeline.</li>
                <li>Select a part, then Isolate a voice or Trim silence, and Export.</li>
              </ol>
            </div>
          )}
        </div>

        <div className="playhead" style={{ left: playhead * pps, height: RULER_H + trackH }}>
          <div className="playhead-head" />
        </div>
      </div>
    </div>
  );
}

/** The handle under the timeline: drag to set the waveform's height, double-click for automatic. */
export function TrackResizer({ onResize, onResized, onReset }: {
  onResize(height: number): void;
  onResized(height: number): void;
  onReset(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ y: number; track: number; last: number } | null>(null);
  const timelineOf = () => ref.current?.previousElementSibling as HTMLElement | null;
  const clamp = (value: number) => Math.round(Math.min(MAX_TRACK_H, Math.max(MIN_TRACK_H, value)));
  const currentTrack = () => (timelineOf()?.clientHeight ?? 0) - RULER_H - SCROLLBAR_H;

  return (
    <div
      ref={ref}
      className="track-resizer"
      role="separator"
      aria-orientation="horizontal"
      aria-label="Waveform height. Drag, or use the up and down arrow keys. Double-click for automatic."
      tabIndex={0}
      title="Drag to change the waveform height (double-click: automatic)"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { y: e.clientY, track: currentTrack(), last: currentTrack() };
      }}
      onPointerMove={(e) => {
        if (!drag.current) return;
        drag.current.last = clamp(drag.current.track + e.clientY - drag.current.y);
        onResize(drag.current.last);
      }}
      onPointerUp={() => {
        if (drag.current) onResized(drag.current.last);
        drag.current = null;
      }}
      onDoubleClick={onReset}
      onKeyDown={(e) => {
        if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
        e.preventDefault();
        onResized(clamp(currentTrack() + (e.key === "ArrowDown" ? 24 : -24)));
      }}
    />
  );
}
