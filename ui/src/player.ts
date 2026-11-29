/**
 * Playback of the timeline through a plain <audio> element.
 *
 * The engine publishes the edit list as a seekable WAV (the same render path
 * as Export), so the player only sets `src` and `currentTime`; the element's
 * time IS the timeline time. Editing or switching A/B while playing swaps the
 * source and resumes at the same position.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Api } from "./api.ts";
import { errorMessage } from "./api.ts";
import type { ClipDto, PreviewMode } from "./types.ts";

const HAVE_METADATA = 1;

interface Options {
  api: Api | null;
  clips: ClipDto[];
  mode: PreviewMode;
  /** Playback speed (times normal; the pitch is kept). */
  speed: number;
  duration: number;
  /** Playback jumps back to `start` on reaching `end` (null: no repeat). */
  loop: { start: number; end: number } | null;
  /** Called every frame while playing, with the timeline position. */
  onTime(seconds: number): void;
  onError(message: string): void;
}

export interface Player {
  playing: boolean;
  /** Starts from `from` seconds, or pauses if already playing. */
  toggle(from: number): void;
  pause(): void;
  /** Moves the playback position if a stream is loaded (no-op when paused). */
  seek(seconds: number): void;
}

export function usePlayer({ api, clips, mode, speed, duration, loop, onTime, onError }: Options): Player {
  const audio = useMemo(() => new Audio(), []);
  const [playing, setPlaying] = useState(false);
  const url = useRef<string | null>(null); // latest published preview
  const loaded = useRef<string | null>(null); // what the element currently has
  const latest = useRef({ onTime, onError, duration, loop });
  latest.current = { onTime, onError, duration, loop };

  // The default rate is what a newly loaded stream starts at.
  useEffect(() => {
    audio.defaultPlaybackRate = speed;
    audio.playbackRate = speed;
    audio.preservesPitch = true;
  }, [audio, speed]);

  const fail = useCallback((error: unknown) => latest.current.onError(errorMessage(error)), []);

  // Publish the timeline whenever it (or the A/B mode) changes.
  useEffect(() => {
    if (!api || clips.length === 0) {
      url.current = null;
      loaded.current = null;
      audio.pause();
      audio.removeAttribute("src");
      return;
    }
    let stale = false;
    api
      .set_preview(clips, mode)
      .then((next) => {
        if (stale) return;
        url.current = next;
        if (!audio.paused) {
          // Mid-playback edit or A/B switch: continue from the same moment.
          const at = audio.currentTime;
          loaded.current = next;
          audio.src = next;
          audio.currentTime = at;
          audio.play().catch(fail);
        }
      })
      .catch(fail);
    return () => {
      stale = true;
    };
  }, [api, clips, mode, audio, fail]);

  useEffect(() => {
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onEnded = () => {
      const again = latest.current.loop;
      if (again) {
        audio.currentTime = again.start;
        audio.play().catch(() => {});
        return;
      }
      setPlaying(false);
      latest.current.onTime(latest.current.duration);
    };
    const onError = () => latest.current.onError("Playback failed.");
    audio.addEventListener("play", onPlay);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("ended", onEnded);
    audio.addEventListener("error", onError);
    return () => {
      audio.removeEventListener("play", onPlay);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("ended", onEnded);
      audio.removeEventListener("error", onError);
      audio.pause();
      audio.removeAttribute("src");
    };
  }, [audio]);

  // Drive the playhead from the element's clock while playing.
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      // Until the new stream's metadata arrives currentTime reads 0: skip.
      if (audio.readyState >= HAVE_METADATA) {
        const again = latest.current.loop;
        if (again && audio.currentTime >= again.end) audio.currentTime = again.start;
        latest.current.onTime(audio.currentTime);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, audio]);

  const toggle = useCallback(
    (from: number) => {
      if (!audio.paused) {
        audio.pause();
        return;
      }
      const target = url.current;
      if (target === null) return;
      const start = from >= latest.current.duration - 0.01 ? 0 : from;
      if (loaded.current !== target) {
        loaded.current = target;
        audio.src = target;
      }
      audio.currentTime = start;
      latest.current.onTime(start);
      audio.play().catch(fail);
    },
    [audio, fail],
  );

  const seek = useCallback(
    (seconds: number) => {
      if (!audio.paused) audio.currentTime = seconds;
    },
    [audio],
  );

  const pause = useCallback(() => audio.pause(), [audio]);

  return { playing, toggle, pause, seek };
}
