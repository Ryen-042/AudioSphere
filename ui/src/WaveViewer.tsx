import { useEffect, useRef, useState } from "react";
import { formatDuration, formatTime } from "./format.ts";
import { Icon } from "./icons.tsx";
import type { Source } from "./types.ts";
import { LAYER_COLORS, layerAxis, peakRange } from "./waveform.ts";

const OVERLAY_HEIGHT = 130;
const STACK_HEIGHT = 72;

export type Layout = "overlay" | "stack";

export interface Layer {
  source: Source;
  /** Index into `LAYER_COLORS`. */
  color: number;
  /** Seconds the file starts late on the shared time axis. */
  offset: number;
}

/** Something that plays and has a position: the viewer shows its playhead and moves it. */
export interface Transport {
  playing: boolean;
  /** Position in the file (or, when `offset` is 0, on the shared axis), in seconds. */
  getTime(): number;
  seek(seconds: number): void;
  /** The furthest position `seek` accepts. */
  limit: number;
  /** Axis time = position + offset. */
  offset: number;
}

/** Playing several layers together with one shared playhead. */
export interface Sync {
  on: boolean;
  onToggle(): void;
  /** Ids of the layers that are heard (the others just follow the playhead). */
  heard: string[];
  onHear(id: string, hear: boolean): void;
  onOffset(id: string, seconds: number): void;
  onPlayPause(): void;
}

interface Props {
  layers: Layer[];
  peaks: Record<string, Float32Array>;
  layout: Layout;
  onLayout(layout: Layout): void;
  transport: Transport | null;
  sync: Sync;
  onRemove(id: string): void;
  onClose(): void;
}

interface Drawn {
  peaks: Float32Array | undefined;
  duration: number;
  offset: number;
  color: string;
}

/** Draws each file's waveform on a shared time axis: a translucent fill with a solid edge, so every layer shows through the others. */
function draw(canvas: HTMLCanvasElement, width: number, height: number, axis: number, layers: Drawn[]) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const mid = height / 2;
  const amp = mid - 6;
  const step = axis / width;
  for (const layer of layers) {
    const first = Math.min(width, Math.floor(layer.offset / step));
    const last = Math.min(width, Math.ceil((layer.offset + layer.duration) / step));
    if (last <= first) continue;
    if (!layer.peaks) {
      ctx.fillStyle = layer.color;
      ctx.fillRect(first, mid, last - first, 1);
      continue;
    }
    const tops = new Float32Array(last - first);
    const bottoms = new Float32Array(last - first);
    for (let x = first; x < last; x++) {
      const t = x * step - layer.offset;
      const [lo, hi] = peakRange(layer.peaks, Math.max(0, t), Math.max(0, t + step));
      tops[x - first] = mid - hi * amp;
      bottoms[x - first] = mid - lo * amp;
    }
    ctx.globalAlpha = 0.4;
    ctx.fillStyle = layer.color;
    for (let i = 0; i < tops.length; i++) ctx.fillRect(first + i, tops[i]!, 1, Math.max(1, bottoms[i]! - tops[i]!));
    ctx.globalAlpha = 1;
    ctx.strokeStyle = layer.color;
    ctx.lineWidth = 1;
    for (const edge of [tops, bottoms]) {
      ctx.beginPath();
      ctx.moveTo(first, edge[0]!);
      for (let i = 1; i < edge.length; i++) ctx.lineTo(first + i + 0.5, edge[i]!);
      ctx.stroke();
    }
  }
}

function Canvas({ width, height, axis, layers, label }: { width: number; height: number; axis: number; layers: Drawn[]; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (ref.current) draw(ref.current, width, height, axis, layers);
  });
  return <canvas ref={ref} style={{ width, height }} role="img" aria-label={label} />;
}

/**
 * Read-only waveforms of library files below the timeline: overlaid in one
 * panel (each in its own colour, all visible) or stacked one above another,
 * always on the same time axis. The file being played from the library shows
 * its playhead, which a click moves. With **Sync** on, all of them share one
 * playhead and one play button; the ticked ones are heard together (one ticked:
 * the others only follow it), each shifted by its start offset.
 */
export function WaveViewer({ layers, peaks, layout, onLayout, transport, sync, onRemove, onClose }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [time, setTime] = useState(0);
  const axis = layerAxis(layers.map((l) => ({ duration: l.source.duration, offset: l.offset })));
  const stacked = layout === "stack" && layers.length > 1;
  const syncing = sync.on && layers.length > 1;

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setWidth(Math.max(100, el.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const playing = transport?.playing ?? false;
  const getTime = transport?.getTime;
  useEffect(() => {
    if (!getTime) return;
    setTime(getTime()); // a paused file keeps showing where it stopped
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      setTime(getTime());
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [getTime, playing]);

  const drawn = (layer: Layer): Drawn => ({
    peaks: peaks[layer.source.id],
    duration: layer.source.duration,
    offset: layer.offset,
    color: LAYER_COLORS[layer.color]!,
  });
  const shownTime = transport ? time + transport.offset : 0;

  return (
    <section className="wave-viewer" aria-label="Waveforms of library files">
      <header>
        <ul className="wave-legend">
          {layers.map((layer) => (
            <li key={layer.source.id} style={{ ["--layer" as string]: LAYER_COLORS[layer.color] }}>
              <i aria-hidden="true" />
              <span title={layer.source.name}>{layer.source.name}</span>
              <span className="muted">{formatDuration(layer.source.duration)}</span>
              {syncing && (
                <>
                  <label className="check" title="Hear this one (tick several to hear them together; with one ticked the others just follow its playhead)">
                    <input
                      type="checkbox"
                      checked={sync.heard.includes(layer.source.id)}
                      onChange={(e) => sync.onHear(layer.source.id, e.target.checked)}
                      aria-label={`Hear ${layer.source.name}`}
                    />{" "}
                    hear
                  </label>
                  <label className="check" title="How many seconds after the start of the timeline this file begins">
                    starts at
                    <input
                      type="number"
                      className="wave-offset"
                      min={0}
                      step={0.1}
                      value={Number(layer.offset.toFixed(3))}
                      onChange={(e) => sync.onOffset(layer.source.id, Number(e.target.value))}
                      aria-label={`Start offset of ${layer.source.name} in seconds`}
                    />
                    s
                  </label>
                </>
              )}
              <button
                type="button"
                className="btn icon"
                aria-label={`Hide the waveform of ${layer.source.name}`}
                title="Hide this waveform"
                onClick={() => onRemove(layer.source.id)}
              >
                <Icon name="close" size={14} />
              </button>
            </li>
          ))}
        </ul>
        {layers.length > 1 && (
          <>
            <div className="segmented" role="group" aria-label="Waveform layout">
              {(["overlay", "stack"] as const).map((l) => (
                <button
                  key={l}
                  type="button"
                  aria-pressed={layout === l}
                  title={l === "overlay" ? "Draw all waveforms on top of each other" : "Show one waveform above the other"}
                  onClick={() => onLayout(l)}
                >
                  {l === "overlay" ? "Overlaid" : "Stacked"}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn"
              aria-pressed={sync.on}
              onClick={sync.onToggle}
              title="Give the waveforms one playhead and one play button. Hear one (the others follow it) or several together."
            >
              Sync
            </button>
          </>
        )}
        {syncing && (
          <button
            type="button"
            className="btn play"
            aria-label={playing ? "Pause the synced waveforms" : "Play the synced waveforms"}
            onClick={sync.onPlayPause}
          >
            <Icon name={playing ? "pause" : "play"} />
          </button>
        )}
        <span className="muted wave-time">
          {syncing ? "synced" : "read-only"}
          {transport ? ` · ${formatTime(shownTime)}` : ""}
        </span>
        <button type="button" className="btn icon" aria-label="Hide all waveforms" title="Hide all waveforms" onClick={onClose}>
          <Icon name="close" size={16} />
        </button>
      </header>
      <div
        className={`wave-canvas${transport ? " seekable" : ""}`}
        ref={box}
        title={transport ? "Click to jump" : undefined}
        onPointerDown={(e) => {
          if (!transport) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const onAxis = Math.min(Math.max((e.clientX - rect.left) / rect.width, 0), 1) * axis;
          const to = Math.min(Math.max(onAxis - transport.offset, 0), transport.limit);
          transport.seek(to);
          setTime(to);
        }}
      >
        {stacked ? (
          layers.map((layer) => (
            <div
              key={layer.source.id}
              className="wave-row"
              style={{ ["--layer" as string]: LAYER_COLORS[layer.color] }}
              data-layer={layer.source.id}
            >
              <Canvas width={width} height={STACK_HEIGHT} axis={axis} layers={[drawn(layer)]} label={`Waveform of ${layer.source.name}`} />
            </div>
          ))
        ) : (
          <Canvas width={width} height={OVERLAY_HEIGHT} axis={axis} layers={layers.map(drawn)} label={`Waveforms of ${layers.length} files drawn over each other`} />
        )}
        {transport && <div className="wave-head" style={{ left: `${Math.min(shownTime / axis, 1) * 100}%` }} />}
      </div>
    </section>
  );
}
