import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Minute Market · Demo",
  description: "50-second demo: a VRF-seeded, one-minute market running inside a MagicBlock Ephemeral Rollup.",
};

export default function Demo() {
  return (
    <main className="demo">
      <video src="/demo.mp4" poster="/demo-poster.jpg" controls playsInline preload="metadata" />
      <p>
        <a href="/">Play Minute Market</a> · <a href="https://github.com/Chinteyley/minute-market">GitHub</a>
      </p>
    </main>
  );
}
