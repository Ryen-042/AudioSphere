/**
 * Auditioning a library file: plays it straight from the engine, with no trip
 * through the timeline. One file plays at a time; the timeline player and this
 * one never sound together (the app pauses whichever was playing). Pressing
 * a file's button again pauses it, and once more carries on from the same spot;
 * a file that has played to its end starts again from the beginning.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Api } from "./api.ts";
import { errorMessage } from "./api.ts";

export interface Audition {
  playingId: string | null;
  /** The file the player holds: the one playing, or paused part-way (null once it has ended). */
  loadedId: string | null;
  /** Plays the file; pauses it if it is the one playing; resumes it if it was paused. */
  toggle(sourceId: string): void;
  /** Pauses whatever is playing (it can be resumed with `toggle`). */
  stop(): void;
  /** Where the playing file is, in seconds. */
  getTime(): number;
  /** Jumps within the loaded file, playing or paused (no-op when nothing is loaded). */
  seek(seconds: number): void;
}

export function useAudition(api: Api | null, onError: (message: string) => void, speed = 1): Audition {
  const audio = useMemo(() => new Audio(), []);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const request = useRef(0); // a newer click makes older answers stale
  const playing = useRef<string | null>(null);
  const loaded = useRef<string | null>(null); // the file the player holds, playing or paused
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const hold = useCallback((id: string | null) => {
    loaded.current = id;
    setLoadedId(id);
  }, []);
  const report = useRef(onError);
  report.current = onError;

  useEffect(() => {
    audio.defaultPlaybackRate = speed;
    audio.playbackRate = speed;
    audio.preservesPitch = true;
  }, [audio, speed]);

  useEffect(() => {
    const ended = () => {
      hold(null); // next time it starts over
      playing.current = null;
      setPlayingId(null);
    };
    audio.addEventListener("ended", ended);
    return () => {
      audio.removeEventListener("ended", ended);
      audio.pause();
      audio.removeAttribute("src");
      loaded.current = null;
    };
  }, [audio, hold]);

  const stop = useCallback(() => {
    request.current += 1;
    audio.pause();
    playing.current = null;
    setPlayingId(null);
  }, [audio]);

  const toggle = useCallback(
    (sourceId: string) => {
      if (!api) return;
      if (playing.current === sourceId) return stop();
      const mine = ++request.current;
      audio.pause();
      playing.current = sourceId;
      setPlayingId(sourceId);
      if (loaded.current === sourceId) {
        // paused earlier: carry on where it stopped
        audio.play().catch((error) => {
          if (mine !== request.current) return;
          playing.current = null;
          setPlayingId(null);
          report.current(errorMessage(error));
        });
        return;
      }
      hold(null);
      api
        .preview_source(sourceId)
        .then((url) => {
          if (mine !== request.current) return;
          audio.src = url;
          hold(sourceId);
          return audio.play();
        })
        .catch((error) => {
          if (mine !== request.current) return;
          playing.current = null;
          setPlayingId(null);
          report.current(errorMessage(error));
        });
    },
    [api, audio, stop, hold],
  );

  const getTime = useCallback(() => audio.currentTime, [audio]);
  const seek = useCallback(
    (seconds: number) => {
      if (loaded.current !== null) audio.currentTime = seconds;
    },
    [audio],
  );

  return { playingId, loadedId, toggle, stop, getTime, seek };
}
