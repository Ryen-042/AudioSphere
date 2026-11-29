/**
 * Playing several library files together (the waveform viewer's sync mode).
 *
 * The engine adds the chosen files up into one seekable stream (each starting at
 * its offset), so what is heard cannot drift apart the way separate players
 * would. The stream's time is the viewer's shared time axis. Changing which files
 * are heard (or an offset) swaps the stream and carries on from the same moment;
 * while paused the position is simply remembered.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Api } from "./api.ts";
import { errorMessage } from "./api.ts";

export interface HeardLayer {
  source: string;
  /** Seconds the file starts late on the shared axis. */
  offset: number;
}

interface Options {
  api: Api | null;
  /** The files to hear; empty when sync is off. */
  layers: HeardLayer[];
  /** Length of the shared axis in seconds. */
  duration: number;
  speed: number;
  onError(message: string): void;
}

export interface LayerPlayer {
  playing: boolean;
  /** Plays from the remembered position, or pauses. */
  toggle(): void;
  pause(): void;
  /** Moves the position (also while paused). */
  seek(seconds: number): void;
  /** The position on the shared axis, in seconds. */
  getTime(): number;
}

export function useLayerPlayer({ api, layers, duration, speed, onError }: Options): LayerPlayer {
  const audio = useMemo(() => new Audio(), []);
  const [playing, setPlaying] = useState(false);
  const url = useRef<string | null>(null); // the latest published mix
  const loaded = useRef<string | null>(null); // what the element has
  const resume = useRef(0); // the position while nothing is loaded
  const latest = useRef({ onError, duration });
  latest.current = { onError, duration };
  const key = JSON.stringify([layers, duration]);

  const fail = useCallback((error: unknown) => latest.current.onError(errorMessage(error)), []);

  useEffect(() => {
    audio.defaultPlaybackRate = speed;
    audio.playbackRate = speed;
    audio.preservesPitch = true;
  }, [audio, speed]);

  // Publish the mix whenever what is heard changes.
  useEffect(() => {
    if (!api || layers.length === 0) {
      if (loaded.current !== null) resume.current = audio.currentTime;
      url.current = null;
      loaded.current = null;
      audio.pause();
      audio.removeAttribute("src");
      return;
    }
    let stale = false;
    api
      .preview_layers(layers, duration)
      .then((next) => {
        if (stale) return;
        url.current = next;
        if (!audio.paused) {
          const at = audio.currentTime; // carry on from the same moment
          loaded.current = next;
          audio.src = next;
          audio.currentTime = at;
          audio.play().catch(fail);
        } else if (loaded.current !== null) {
          resume.current = audio.currentTime; // load the new mix when playing next
          loaded.current = null;
        }
      })
      .catch(fail);
    return () => {
      stale = true;
    };
    // `key` stands for layers and duration
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, key, audio, fail]);

  useEffect(() => {
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onEnded = () => {
      setPlaying(false);
      resume.current = 0; // next time it starts over
      loaded.current = null;
    };
    const onFailed = () => latest.current.onError("Playback failed.");
    audio.addEventListener("play", onPlay);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("ended", onEnded);
    audio.addEventListener("error", onFailed);
    return () => {
      audio.removeEventListener("play", onPlay);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("ended", onEnded);
      audio.removeEventListener("error", onFailed);
      audio.pause();
      audio.removeAttribute("src");
    };
  }, [audio]);

  const getTime = useCallback(() => (loaded.current !== null ? audio.currentTime : resume.current), [audio]);

  const toggle = useCallback(() => {
    if (!audio.paused) {
      audio.pause();
      return;
    }
    const target = url.current;
    if (target === null) return;
    const at = getTime();
    if (loaded.current !== target) {
      loaded.current = target;
      audio.src = target;
    }
    audio.currentTime = at >= latest.current.duration - 0.01 ? 0 : at;
    audio.play().catch(fail);
  }, [audio, fail, getTime]);

  const seek = useCallback(
    (seconds: number) => {
      if (loaded.current !== null) audio.currentTime = seconds;
      else resume.current = seconds;
    },
    [audio],
  );

  const pause = useCallback(() => audio.pause(), [audio]);

  return { playing, toggle, pause, seek, getTime };
}
