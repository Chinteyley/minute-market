"use client";
// The Minute Market floor: one live table, the trade pad, the tape and the Hall of Fame.
import { useEffect, useMemo, useRef, useState } from "react";
import { PublicKey } from "@solana/web3.js";
import { Chart } from "./Chart";
import {
  ACTOR_MARKET,
  ACTOR_NPC,
  KIND_SHOCK,
  NPC_BLURBS,
  NPC_NAMES,
  PROGRAM_ID,
  SHOCK_NAMES,
  SIDE,
  START_CHIPS,
  STATUS,
  STEPS,
  STEP_MS,
  TABLES,
  equity,
  hallPda,
  tablePda,
  type FeedItem,
  type Table,
} from "@/lib/market";
import { explorerAddress, explorerTx, useBurner, useMarket } from "@/lib/useMarket";
import { useSound } from "@/lib/sound";

const fmt = (n: number, d = 2) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(1)}%`;
const short = (k: string) => `${k.slice(0, 4)}…${k.slice(-4)}`;
const NPC_START = 6000;

type PhantomProvider = { connect: () => Promise<{ publicKey: PublicKey }> };
declare global {
  interface Window {
    phantom?: { solana?: PhantomProvider };
    solana?: PhantomProvider;
    backpack?: PhantomProvider;
  }
}

export function Game() {
  const burner = useBurner();
  const [tableIndex, setTableIndex] = useState(0);
  const { table, hall, lobby, txs, txCount, error, clearError, actions } = useMarket(tableIndex, burner);
  const [name, setName] = useState("");
  const [owner, setOwner] = useState<PublicKey | null>(null);
  const [busy, setBusy] = useState(false);
  const sound = useSound();

  useEffect(() => {
    try {
      setName(localStorage.getItem("mm-name") ?? `anon-${Math.floor(1000 + Math.random() * 9000)}`);
      const o = localStorage.getItem("mm-owner");
      if (o) setOwner(new PublicKey(o));
    } catch {}
  }, []);
  useEffect(() => {
    try {
      if (name) localStorage.setItem("mm-name", name);
    } catch {}
  }, [name]);

  const me = burner?.publicKey.toBase58();
  const mySeat = table ? table.seats.findIndex((s) => s.key.toBase58() === me) : -1;
  const seat = mySeat >= 0 && table ? table.seats[mySeat] : null;
  const seated = !!seat;
  const live = table?.status === STATUS.LIVE;
  const seeding = table?.status === STATUS.SEEDING;
  const price = table?.price ?? 1;
  const myEquity = seat ? equity(seat.chips, seat.tokens, price) : START_CHIPS;
  const myPnl = ((myEquity - START_CHIPS) / START_CHIPS) * 100;
  const secondsLeft = table && live ? Math.max(0, ((STEPS - 1 - table.step) * STEP_MS) / 1000) : 60;

  // If the VRF callback hasn't landed in 15 s, let anyone seated ask again.
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    setStuck(false);
    if (!seeding) return;
    const t = setTimeout(() => setStuck(true), 15_000);
    return () => clearTimeout(t);
  }, [seeding, table?.round]);

  const run = async (f: () => Promise<unknown> | null | undefined) => {
    setBusy(true);
    await f();
    setBusy(false);
  };

  // Shock banner + sounds when the market moves under you.
  const [banner, setBanner] = useState<FeedItem | null>(null);
  const seenShock = useRef<string>("");
  const lastStatus = useRef<number | null>(null);
  useEffect(() => {
    if (!table) return;
    const shock = table.feed.find((f) => f.actor === ACTOR_MARKET && f.kind >= KIND_SHOCK);
    const id = shock ? `${table.round}:${shock.step}` : "";
    if (shock && live && id !== seenShock.current && table.step - shock.step < 8) {
      seenShock.current = id;
      setBanner(shock);
      sound.shock((shock.kind - KIND_SHOCK) % 2 === 0);
      setTimeout(() => setBanner(null), 2600);
    }
    if (lastStatus.current !== null && lastStatus.current !== table.status) {
      if (table.status === STATUS.LIVE) sound.bell();
      if (lastStatus.current === STATUS.LIVE) sound.gong();
    }
    lastStatus.current = table.status;
  }, [table, live, sound]);

  // Results for the round you just played stay up until you dismiss them.
  const [showResults, setShowResults] = useState<number | null>(null);
  const playedRound = useRef<number | null>(null);
  useEffect(() => {
    if (!table) return;
    if (live && seated) playedRound.current = table.round;
    if (!live && playedRound.current === table.round && table.results.length) {
      setShowResults(table.round);
      playedRound.current = null;
      actions.checkpoint();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [table?.status, table?.round]);

  const trade = (side: number, bps: number) => {
    sound.click(side === SIDE.BUY);
    actions.trade(side, bps);
  };

  // Keyboard: Q W E buy 25/50/100, A S D sell 25/50/100.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!live || !seated || (e.target as HTMLElement)?.tagName === "INPUT") return;
      const map: Record<string, [number, number]> = {
        q: [SIDE.BUY, 2500],
        w: [SIDE.BUY, 5000],
        e: [SIDE.BUY, 10000],
        a: [SIDE.SELL, 2500],
        s: [SIDE.SELL, 5000],
        d: [SIDE.SELL, 10000],
      };
      const hit = map[e.key.toLowerCase()];
      if (hit) trade(...hit);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const linkWallet = async () => {
    const w = window.phantom?.solana ?? window.backpack ?? window.solana;
    if (!w) {
      alert("No Solana wallet found. Linking is optional: your burner key already plays and earns Hall points.");
      return;
    }
    const { publicKey } = await w.connect();
    setOwner(publicKey);
    try {
      localStorage.setItem("mm-owner", publicKey.toBase58());
    } catch {}
    if (seated) actions.join(name, publicKey);
  };

  const board = useMemo(() => (table ? leaderboard(table, me) : []), [table, me]);
  const confirmed = txs.filter((t) => t.ms !== null && t.ok);
  const avgMs = confirmed.length ? Math.round(confirmed.reduce((a, t) => a + (t.ms ?? 0), 0) / confirmed.length) : null;

  return (
    <div className="shell">
      <header className="top">
        <div className="brand">
          <span className="logo" aria-hidden>
            60
          </span>
          <div>
            <h1>Minute Market</h1>
            <p>A whole market cycle in one minute. Fully onchain.</p>
          </div>
        </div>
        <nav className="tables" aria-label="Tables">
          {Array.from({ length: TABLES }, (_, i) => {
            const t = lobby[i];
            const n = t?.seats.filter((s) => !s.key.equals(PublicKey.default)).length ?? 0;
            const state = !t ? "…" : t.status === STATUS.LIVE ? `LIVE ${n}p` : t.status === STATUS.SEEDING ? "VRF…" : n ? `${n} waiting` : "open";
            return (
              <button key={i} className={i === tableIndex ? "tab on" : "tab"} onClick={() => setTableIndex(i)}>
                <span>Table {i + 1}</span>
                <em className={t?.status === STATUS.LIVE ? "live" : ""}>{state}</em>
              </button>
            );
          })}
        </nav>
        <div className="who">
          <a className="ghost" href="/demo">
            Watch demo
          </a>
          <button className="ghost" onClick={sound.toggle} aria-label="Toggle sound">
            {sound.on ? "Sound on" : "Sound off"}
          </button>
          <button className="ghost" onClick={linkWallet}>
            {owner ? `Wallet ${short(owner.toBase58())}` : "Link wallet"}
          </button>
        </div>
      </header>

      {error && (
        <div className="toast" role="alert" onClick={clearError}>
          {error} <span>dismiss</span>
        </div>
      )}

      <main className="floor">
        <section className="stage">
          <div className="ticker">
            <div>
              <div className="label">$MINUTE · round {table?.round ?? "—"}</div>
              <div className={`price ${price >= 1 ? "up" : "down"}`}>{fmt(price, 4)}</div>
              <div className={`delta ${price >= 1 ? "up" : "down"}`}>{pct((price - 1) * 100)} {live ? "since the bell" : "last round"}</div>
            </div>
            <Clock live={live} seeding={seeding} seconds={secondsLeft} />
          </div>
          <div className="chartwrap">
            {table && <Chart table={table} mySeat={mySeat >= 0 ? mySeat : null} />}
            {banner && (
              <div className={`banner ${(banner.kind - KIND_SHOCK) % 2 === 0 ? "up" : "down"}`} key={banner.step}>
                <small>BREAKING</small>
                {SHOCK_NAMES[banner.kind - KIND_SHOCK]}
                <b>
                  {(banner.kind - KIND_SHOCK) % 2 === 0 ? "+" : "−"}
                  {banner.amount}%
                </b>
              </div>
            )}
            {table && !live && (
              <div className="overlay">
                {seeding ? (
                  <div className="card center">
                    <div className="dice" aria-hidden />
                    <h2>Drawing the seed</h2>
                    <p>MagicBlock VRF is choosing this round&apos;s market: the bots, the news, the timing. Nobody, not even us, picks it.</p>
                    {stuck && seated && (
                      <button className="ghost" disabled={busy} onClick={() => run(() => actions.start())}>
                        Oracle slow? Ask again
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="card center">
                    <h2>{seated ? "You have a seat." : "60 seconds. 1,000 chips. Five bots."}</h2>
                    <p>
                      {seated
                        ? "Ring the bell when your table is ready. Anyone seated can start the round."
                        : "Trade $MINUTE against a whale, a momentum chaser, a contrarian, a degen and a paper-hand while breaking news hits the tape. Highest P&L at the closing bell takes the round."}
                    </p>
                    <label className="name">
                      <span>Trader name</span>
                      <input value={name} maxLength={16} onChange={(e) => setName(e.target.value)} />
                    </label>
                    <div className="row">
                      {seated ? (
                        <>
                          <button className="primary" disabled={busy} onClick={() => run(() => actions.start())}>
                            Ring the bell
                          </button>
                          <button className="ghost" disabled={busy} onClick={() => run(() => actions.leave())}>
                            Leave seat
                          </button>
                        </>
                      ) : (
                        <>
                          <button className="primary" disabled={busy || !burner} onClick={() => run(() => actions.playNow(name, owner))}>
                            Play now
                          </button>
                          <button className="ghost" disabled={busy || !burner} onClick={() => run(() => actions.join(name, owner))}>
                            Sit and wait for friends
                          </button>
                        </>
                      )}
                    </div>
                    <p className="fine">No wallet, no gas, no popups. A throwaway key signs zero-fee transactions inside a MagicBlock Ephemeral Rollup.</p>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="pad">
            <div className="mine">
              <div>
                <div className="label">Your equity</div>
                <div className={`big ${myPnl >= 0 ? "up" : "down"}`}>{fmt(myEquity)}</div>
                <div className={`delta ${myPnl >= 0 ? "up" : "down"}`}>{seated ? pct(myPnl) : "not seated"}</div>
              </div>
              <div className="bal">
                <span>
                  Chips <b>{fmt(seat?.chips ?? START_CHIPS)}</b>
                </span>
                <span>
                  $MINUTE <b>{fmt(seat?.tokens ?? 0)}</b>
                </span>
              </div>
            </div>
            {live && !seated && (
              <button className="primary wide" disabled={busy || !burner} onClick={() => run(() => actions.join(name, owner))}>
                Jump in mid-round
              </button>
            )}
            <div className="buttons" aria-disabled={!live || !seated}>
              {[2500, 5000, 10000].map((bps, i) => (
                <button key={`b${bps}`} className="buy" disabled={!live || !seated} onClick={() => trade(SIDE.BUY, bps)}>
                  Buy {bps === 10000 ? "max" : `${bps / 100}%`}
                  <kbd>{"QWE"[i]}</kbd>
                </button>
              ))}
              {[2500, 5000, 10000].map((bps, i) => (
                <button key={`s${bps}`} className="sell" disabled={!live || !seated} onClick={() => trade(SIDE.SELL, bps)}>
                  Sell {bps === 10000 ? "all" : `${bps / 100}%`}
                  <kbd>{"ASD"[i]}</kbd>
                </button>
              ))}
            </div>
          </div>
        </section>

        <aside className="side">
          <section className="panel">
            <h3>Leaderboard</h3>
            <ol className="board">
              {board.map((r) => (
                <li key={r.id} className={r.me ? "me" : r.bot ? "bot" : ""} title={r.blurb}>
                  <span className="nm">
                    {r.name}
                    {r.bot && <i>bot</i>}
                    {r.me && <i className="you">you</i>}
                  </span>
                  <span className={r.pnl >= 0 ? "up" : "down"}>{pct(r.pnl)}</span>
                </li>
              ))}
            </ol>
          </section>
          <section className="panel">
            <h3>The tape</h3>
            <ul className="tape">
              {(table?.feed ?? []).slice(0, 9).map((f, i) => (
                <li key={`${f.step}-${i}`}>
                  <span className="t">{((f.step * STEP_MS) / 1000).toFixed(0).padStart(2, "0")}s</span>
                  {tapeLine(f, table!, me)}
                </li>
              ))}
              {!table?.feed.length && <li className="muted">Quiet before the bell.</li>}
            </ul>
          </section>
          <section className="panel">
            <h3>
              Hall of Fame <small>{hall?.roundsPlayed ?? 0} rounds · settles to Solana</small>
            </h3>
            <ol className="hall">
              {(hall?.rows ?? []).slice(0, 6).map((r) => (
                <li key={r.owner.toBase58()} className={r.owner.toBase58() === me || r.owner.toBase58() === owner?.toBase58() ? "me" : ""}>
                  <span>{r.name || short(r.owner.toBase58())}</span>
                  <span className="dim">
                    {r.wins}W / {r.rounds}
                  </span>
                  <span className={r.score >= 0 ? "up" : "down"}>
                    {r.score >= 0 ? "+" : "−"}
                    {fmt(Math.abs(r.score), 0)}
                  </span>
                </li>
              ))}
              {!hall?.rows.length && <li className="muted">Nobody yet. Be first.</li>}
            </ol>
          </section>
        </aside>
      </main>

      <footer className="proof">
        <div>
          <span className="dot" /> Ephemeral Rollup · devnet-as · <b>{txCount}</b> txs sent this session ·{" "}
          {avgMs !== null ? (
            <>
              avg <b>{avgMs} ms</b> to confirm ·{" "}
            </>
          ) : null}
          <b>0 SOL</b> spent
        </div>
        <div className="links">
          {txs[0] && (
            <a href={explorerTx(txs[0].sig)} target="_blank" rel="noreferrer">
              last tx: {txs[0].label} {txs[0].ms !== null ? `${txs[0].ms}ms` : "…"}
            </a>
          )}
          <a href={explorerAddress(tablePda(tableIndex).toBase58(), true)} target="_blank" rel="noreferrer">
            table on ER
          </a>
          <a href={explorerAddress(hallPda().toBase58())} target="_blank" rel="noreferrer">
            Hall on Solana
          </a>
          <a href={explorerAddress(PROGRAM_ID.toBase58())} target="_blank" rel="noreferrer">
            program
          </a>
        </div>
      </footer>

      {showResults !== null && table && table.round === showResults && (
        <div className="modal" onClick={() => setShowResults(null)}>
          <div className="card center" onClick={(e) => e.stopPropagation()}>
            <div className="label">Closing bell · round {table.round}</div>
            <h2>{table.results[0]?.owner.toBase58() === me || table.results[0]?.owner.toBase58() === owner?.toBase58() ? "You took the round." : `${table.results[0]?.name} takes it.`}</h2>
            <ol className="podium">
              {table.results.map((r, i) => (
                <li key={i}>
                  <span className="place">{i + 1}</span>
                  <span>{r.name}</span>
                  <span className={r.pnl >= 0 ? "up" : "down"}>
                    {r.pnl >= 0 ? "+" : "−"}
                    {fmt(Math.abs(r.pnl))}
                  </span>
                </li>
              ))}
            </ol>
            <p className="fine">Results are written to the Hall of Fame and committed from the Ephemeral Rollup back to Solana.</p>
            <div className="row">
              <button
                className="primary"
                disabled={busy}
                onClick={() => {
                  setShowResults(null);
                  run(() => actions.playNow(name, owner));
                }}
              >
                Play again
              </button>
              <button className="ghost" onClick={() => setShowResults(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Clock({ live, seeding, seconds }: { live: boolean; seeding: boolean; seconds: number }) {
  const r = 34;
  const c = 2 * Math.PI * r;
  const frac = live ? seconds / 60 : seeding ? 1 : 1;
  return (
    <div className={`clock ${live && seconds < 10 ? "hot" : ""}`}>
      <svg viewBox="0 0 80 80" aria-hidden>
        <circle cx="40" cy="40" r={r} className="track" />
        <circle cx="40" cy="40" r={r} className="arc" strokeDasharray={c} strokeDashoffset={c * (1 - frac)} />
      </svg>
      <div className="time">
        {live ? Math.ceil(seconds) : seeding ? "VRF" : "60"}
        <small>{live ? "sec left" : seeding ? "seeding" : "ready"}</small>
      </div>
    </div>
  );
}

type BoardRow = { id: string; name: string; pnl: number; bot: boolean; me: boolean; blurb?: string };

function leaderboard(t: Table, me: string | undefined): BoardRow[] {
  const rows: BoardRow[] = [];
  t.seats.forEach((s, i) => {
    if (s.key.equals(PublicKey.default)) return;
    const eq = t.status === STATUS.LIVE ? equity(s.chips, s.tokens, t.price) : START_CHIPS;
    rows.push({ id: `s${i}`, name: s.name || short(s.key.toBase58()), pnl: ((eq - START_CHIPS) / START_CHIPS) * 100, bot: false, me: s.key.toBase58() === me });
  });
  t.npcs.forEach((n, i) => {
    const eq = t.round > 0 ? equity(n.chips, n.tokens, t.price) : NPC_START;
    rows.push({ id: `n${i}`, name: NPC_NAMES[i], pnl: ((eq - NPC_START) / NPC_START) * 100, bot: true, me: false, blurb: NPC_BLURBS[i] });
  });
  return rows.sort((a, b) => b.pnl - a.pnl);
}

function tapeLine(f: FeedItem, t: Table, me: string | undefined) {
  if (f.actor === ACTOR_MARKET) {
    const pump = (f.kind - KIND_SHOCK) % 2 === 0;
    return (
      <span className={pump ? "up strong" : "down strong"}>
        {SHOCK_NAMES[f.kind - KIND_SHOCK]} {pump ? "+" : "−"}
        {f.amount}%
      </span>
    );
  }
  const who =
    f.actor >= ACTOR_NPC
      ? NPC_NAMES[f.actor - ACTOR_NPC]
      : t.seats[f.actor]?.key.toBase58() === me
        ? "You"
        : t.seats[f.actor]?.name || `seat ${f.actor + 1}`;
  const verb = f.kind === 0 ? "bought" : "sold";
  return (
    <span>
      <b>{who}</b> {verb} <span className={f.kind === 0 ? "up" : "down"}>{fmt(f.amount / 1e6, 0)}</span> @ {fmt(f.price, 3)}
    </span>
  );
}
