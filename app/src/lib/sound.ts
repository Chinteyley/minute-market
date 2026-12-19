"use client";
// Tiny WebAudio cues: trade clicks, the opening bell, news shocks and the closing gong.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export function useSound() {
  const ctx = useRef<AudioContext | null>(null);
  const [on, setOn] = useState(true);
  useEffect(() => {
    try {
      setOn(localStorage.getItem("mm-sound") !== "off");
    } catch {}
  }, []);

  const tone = useCallback(
    (freq: number, dur: number, type: OscillatorType = "sine", gain = 0.12, glideTo?: number) => {
      if (!on || typeof window === "undefined") return;
      ctx.current ??= new AudioContext();
      const c = ctx.current;
      const o = c.createOscillator();
      const g = c.createGain();
      o.type = type;
      o.frequency.setValueAtTime(freq, c.currentTime);
      if (glideTo) o.frequency.exponentialRampToValueAtTime(glideTo, c.currentTime + dur);
      g.gain.setValueAtTime(gain, c.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + dur);
      o.connect(g).connect(c.destination);
      o.start();
      o.stop(c.currentTime + dur);
    },
    [on],
  );

  return useMemo(
    () => ({
      on,
      toggle: () =>
        setOn((v) => {
          try {
            localStorage.setItem("mm-sound", v ? "off" : "on");
          } catch {}
          return !v;
        }),
      click: (buy: boolean) => tone(buy ? 880 : 520, 0.08, "square", 0.05),
      bell: () => {
        tone(1320, 1.2, "sine", 0.14);
        tone(1980, 0.9, "sine", 0.06);
      },
      gong: () => tone(196, 1.6, "triangle", 0.18, 150),
      shock: (up: boolean) => tone(up ? 300 : 900, 0.5, "sawtooth", 0.07, up ? 1200 : 200),
    }),
    [on, tone],
  );
}
