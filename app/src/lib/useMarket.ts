"use client";
// Live connection to the ER: account subscriptions, a zero-SOL burner signer, and the tick driver.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  ER_RPC,
  ER_WS,
  STATUS,
  STEP_MS,
  TABLES,
  decodeHall,
  decodeTable,
  hallPda,
  ix,
  program,
  tablePda,
  type Hall,
  type Table,
} from "./market";

let erConnection: Connection | null = null;
export function er() {
  erConnection ??= new Connection(ER_RPC, { commitment: "processed", wsEndpoint: ER_WS });
  return erConnection;
}

function stored<T>(key: string, make: () => T, parse: (s: string) => T, save: (v: T) => string): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw) return parse(raw);
  } catch {}
  const v = make();
  try {
    localStorage.setItem(key, save(v));
  } catch {}
  return v;
}

export function useBurner() {
  const [burner, setBurner] = useState<Keypair | null>(null);
  useEffect(() => {
    setBurner(
      stored(
        "mm-burner",
        () => Keypair.generate(),
        (s) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(s))),
        (k) => JSON.stringify(Array.from(k.secretKey)),
      ),
    );
  }, []);
  return burner;
}

export type TxLog = { sig: string; label: string; ms: number | null; ok: boolean | null; at: number };

export function useMarket(tableIndex: number, burner: Keypair | null) {
  const [table, setTable] = useState<Table | null>(null);
  const [hall, setHall] = useState<Hall | null>(null);
  const [lobby, setLobby] = useState<(Table | null)[]>(Array(TABLES).fill(null));
  const [txs, setTxs] = useState<TxLog[]>([]);
  const [txCount, setTxCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const blockhash = useRef<{ hash: string; at: number } | null>(null);
  const tickInFlight = useRef(false);
  const nonce = useRef(0);

  // Table + Hall: websocket push from the ER, with a slow poll as a safety net.
  useEffect(() => {
    const c = er();
    const t = tablePda(tableIndex);
    const h = hallPda();
    let alive = true;
    const load = async () => {
      const [ta, ha] = await c.getMultipleAccountsInfo([t, h]);
      if (!alive) return;
      if (ta) setTable(decodeTable(ta.data));
      if (ha) setHall(decodeHall(ha.data));
    };
    load().catch(() => {});
    const subT = c.onAccountChange(t, (a) => alive && setTable(decodeTable(a.data)), { commitment: "processed" });
    const subH = c.onAccountChange(h, (a) => alive && setHall(decodeHall(a.data)), { commitment: "processed" });
    const poll = setInterval(() => load().catch(() => {}), 1500);
    return () => {
      alive = false;
      clearInterval(poll);
      c.removeAccountChangeListener(subT).catch(() => {});
      c.removeAccountChangeListener(subH).catch(() => {});
    };
  }, [tableIndex]);

  // Every table's status for the table picker.
  useEffect(() => {
    const c = er();
    const keys = Array.from({ length: TABLES }, (_, i) => tablePda(i));
    const load = async () => {
      const infos = await c.getMultipleAccountsInfo(keys);
      setLobby(infos.map((a) => (a ? decodeTable(a.data) : null)));
    };
    load().catch(() => {});
    const poll = setInterval(() => load().catch(() => {}), 2000);
    return () => clearInterval(poll);
  }, []);

  const send = useCallback(
    async (label: string, build: Promise<TransactionInstruction>[], opts: { quiet?: boolean } = {}) => {
      if (!burner) return null;
      const c = er();
      try {
        if (!blockhash.current || Date.now() - blockhash.current.at > 20_000) {
          blockhash.current = { hash: (await c.getLatestBlockhash("processed")).blockhash, at: Date.now() };
        }
        // Identical instructions under one blockhash would share a signature and be dropped
        // as duplicates; a per-transaction compute limit keeps every tx unique.
        const unique = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 - (nonce.current++ % 100_000) });
        const tx = new Transaction().add(unique, ...(await Promise.all(build)));
        tx.feePayer = burner.publicKey;
        tx.recentBlockhash = blockhash.current.hash;
        tx.sign(burner);
        const t0 = performance.now();
        const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: true });
        setTxCount((n) => n + 1);
        if (opts.quiet) return sig;
        const entry: TxLog = { sig, label, ms: null, ok: null, at: Date.now() };
        setTxs((l) => [entry, ...l].slice(0, 8));
        const res = await c.confirmTransaction(
          { signature: sig, blockhash: blockhash.current.hash, lastValidBlockHeight: Number.MAX_SAFE_INTEGER },
          "processed",
        );
        const ms = Math.round(performance.now() - t0);
        const ok = !res.value.err;
        setTxs((l) => l.map((e) => (e.sig === sig ? { ...e, ms, ok } : e)));
        if (!ok) setError(await explain(c, sig, label));
        return ok ? sig : null;
      } catch (e) {
        blockhash.current = null;
        if (!opts.quiet) setError(`${label}: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      }
    },
    [burner],
  );

  const p = burner ? program(er(), burner.publicKey) : null;
  const me = burner?.publicKey ?? null;

  // While a round is live, every open client nudges the market forward. Extra ticks are no-ops.
  const live = table?.status === STATUS.LIVE;
  useEffect(() => {
    if (!live || !p || !me) return;
    const timer = setInterval(async () => {
      if (tickInFlight.current) return;
      tickInFlight.current = true;
      await send("tick", [ix.tick(p, tableIndex, me)], { quiet: true });
      tickInFlight.current = false;
    }, STEP_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, tableIndex, me?.toBase58(), send]);

  const actions = {
    join: (name: string, owner: PublicKey | null) => p && me && send("join", [ix.join(p, tableIndex, me, name, owner)]),
    playNow: (name: string, owner: PublicKey | null) =>
      p && me && send("join + VRF", [ix.join(p, tableIndex, me, name, owner), ix.start(p, tableIndex, me)]),
    start: () => p && me && send("ring bell (VRF)", [ix.start(p, tableIndex, me)]),
    leave: () => p && me && send("leave", [ix.leave(p, tableIndex, me)]),
    trade: (side: number, bps: number) =>
      p && me && send(side === 0 ? `buy ${bps / 100}%` : `sell ${bps / 100}%`, [ix.trade(p, tableIndex, me, side, bps)]),
    // Best effort: when the delegation's commit budget is spent the keeper settles it instead.
    checkpoint: () => p && me && send("commit to Solana", [ix.checkpoint(p, tableIndex, me)], { quiet: true }),
  };

  return { table, hall, lobby, txs, txCount, error, clearError: () => setError(null), actions };
}

async function explain(c: Connection, sig: string, label: string) {
  try {
    const tx = await c.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    const line = tx?.meta?.logMessages?.find((l) => l.includes("Error Message:"));
    if (line) return `${label}: ${line.split("Error Message:")[1].trim()}`;
  } catch {}
  return `${label} failed`;
}

export function explorerTx(sig: string) {
  return `https://explorer.solana.com/tx/${sig}?cluster=custom&customUrl=${encodeURIComponent(ER_RPC)}`;
}

export function explorerAddress(addr: string, onEr = false) {
  return onEr
    ? `https://explorer.solana.com/address/${addr}?cluster=custom&customUrl=${encodeURIComponent(ER_RPC)}`
    : `https://explorer.solana.com/address/${addr}?cluster=devnet`;
}
