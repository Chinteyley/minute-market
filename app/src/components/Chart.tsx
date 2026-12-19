"use client";
// Price chart for the current round: line + area, open baseline, shock flags and your own fills.
import { KIND_SHOCK, SHOCK_NAMES, STEPS, type Table } from "@/lib/market";

const W = 1000;
const H = 420;
const PAD_T = 36;
const PAD_B = 28;

export function Chart({ table, mySeat }: { table: Table; mySeat: number | null }) {
  const live = table.status === 2;
  const last = live ? table.step : table.priceHist.findLastIndex((p) => p > 0);
  const pts = table.priceHist.slice(0, Math.max(1, last + 1)).map((p, i, a) => (p > 0 ? p : a[i - 1] ?? 1));
  const lo = Math.min(1, ...pts) * 0.94;
  const hi = Math.max(1, ...pts) * 1.06;
  const x = (i: number) => (i / (STEPS - 1)) * W;
  const y = (p: number) => PAD_T + (1 - (p - lo) / (hi - lo)) * (H - PAD_T - PAD_B);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p).toFixed(1)}`).join("");
  const area = `${line}L${x(pts.length - 1).toFixed(1)},${H}L0,${H}Z`;
  const now = pts[pts.length - 1] ?? 1;
  const up = now >= 1;
  const color = up ? "var(--up)" : "var(--down)";

  // Only shocks that already fired: the schedule itself is never drawn ahead of time.
  const shocks = table.shockSteps
    .map((step, i) => ({ step, kind: KIND_SHOCK + table.shockKinds[i], amount: table.shockMags[i] }))
    .filter((s) => table.round > 0 && s.step > 0 && s.step <= last);
  const mine = mySeat === null ? [] : table.feed.filter((f) => f.actor === mySeat && f.step <= last);

  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Price chart">
      <defs>
        <linearGradient id="fill" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.28" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      {[0.25, 0.5, 0.75].map((f) => (
        <line key={f} x1={x(Math.round(f * (STEPS - 1)))} x2={x(Math.round(f * (STEPS - 1)))} y1={0} y2={H} className="grid" />
      ))}
      <line x1={0} x2={W} y1={y(1)} y2={y(1)} className="open" />
      <text x={W - 8} y={y(1) - 8} textAnchor="end" className="axis">OPEN 1.00</text>
      {shocks.map((s, i) => {
        const pump = (s.kind - KIND_SHOCK) % 2 === 0;
        return (
          <g key={i}>
            <line x1={x(s.step)} x2={x(s.step)} y1={PAD_T - 8} y2={H} className={pump ? "flag up" : "flag down"} />
            <text x={x(s.step) + 6} y={PAD_T - 14} className={pump ? "flagtext up" : "flagtext down"}>
              {SHOCK_NAMES[s.kind - KIND_SHOCK]} {pump ? "+" : "−"}{s.amount}%
            </text>
          </g>
        );
      })}
      <path d={area} fill="url(#fill)" />
      <path d={line} fill="none" stroke={color} strokeWidth={3} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      {mine.map((f, i) => (
        <circle key={i} cx={x(f.step)} cy={y(f.price)} r={7} className={f.kind === 0 ? "fill buy" : "fill sell"} />
      ))}
      {live && <circle cx={x(pts.length - 1)} cy={y(now)} r={8} fill={color} className="pulse" />}
    </svg>
  );
}
