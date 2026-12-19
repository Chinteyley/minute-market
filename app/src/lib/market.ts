// Client for the minute_market program: PDAs, zero-copy decoders and instruction builders.
// Shared by the web app and the setup scripts.
import { AnchorProvider, Program, type Wallet } from "@anchor-lang/core";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  type TransactionInstruction,
} from "@solana/web3.js";
import idl from "../idl/minute_market.json";
import type { MinuteMarket } from "../idl/minute_market";

export const PROGRAM_ID = new PublicKey(idl.address);
export const BASE_RPC = "https://api.devnet.solana.com";
export const ER_RPC = "https://devnet-as.magicblock.app";
export const ER_WS = "wss://devnet-as.magicblock.app";
export const ER_VALIDATOR = new PublicKey("MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57");
export const EPHEMERAL_VRF_QUEUE = new PublicKey("5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc");

export const TABLES = 3;
export const SEATS = 8;
export const NPCS = 5;
export const STEPS = 240;
export const STEP_MS = 250;
export const ONE = 1_000_000;
export const START_CHIPS = 1_000;

export const STATUS = { LOBBY: 0, SEEDING: 1, LIVE: 2 } as const;
export const SIDE = { BUY: 0, SELL: 1 } as const;
export const ACTOR_NPC = 100;
export const ACTOR_MARKET = 200;
export const KIND_SHOCK = 10;

export const NPC_NAMES = ["WHALE", "MOMO", "FADE", "DEGEN", "PAPERHANDS"];
export const NPC_BLURBS = [
  "rare, enormous, random",
  "chases the last two seconds",
  "fades every big move",
  "pure noise",
  "buys dips, panics below entry",
];
// Even kinds pump, odd kinds dump (matches the program).
export const SHOCK_NAMES = [
  "ETF APPROVED",
  "EXCHANGE HACKED",
  "VIRAL TWEET",
  "RUG RUMOR",
  "SHORT SQUEEZE",
  "WHALE DUMPS BAG",
];

export function tablePda(index: number): PublicKey {
  return PublicKey.findProgramAddressSync([new TextEncoder().encode("table"), Uint8Array.of(index)], PROGRAM_ID)[0];
}

export function hallPda(): PublicKey {
  return PublicKey.findProgramAddressSync([new TextEncoder().encode("hall")], PROGRAM_ID)[0];
}

export type Seat = {
  key: PublicKey;
  owner: PublicKey;
  chips: number;
  tokens: number;
  name: string;
  trades: number;
  joinedRound: number;
};
export type Npc = { chips: number; tokens: number; entryPrice: number };
export type FeedItem = { amount: number; price: number; step: number; actor: number; kind: number };
export type ResultRow = { owner: PublicKey; name: string; pnl: number };

export type Table = {
  round: number;
  committedRound: number;
  reserveChips: number;
  reserveTokens: number;
  startSlot: number;
  lastSlot: number;
  volume: number;
  seed: Uint8Array;
  seats: Seat[];
  npcs: Npc[];
  feed: FeedItem[]; // newest first
  results: ResultRow[];
  priceHist: number[];
  shockSteps: number[];
  shockKinds: number[];
  shockMags: number[];
  step: number;
  status: number;
  index: number;
  price: number;
};

export type HallRow = { owner: PublicKey; name: string; score: number; wins: number; rounds: number };
export type Hall = { roundsPlayed: number; volume: number; rows: HallRow[] };

const DISC = 8;
const u64 = (v: DataView, o: number) => Number(v.getBigUint64(o, true));
const i64 = (v: DataView, o: number) => Number(v.getBigInt64(o, true));
const key = (b: Uint8Array, o: number) => new PublicKey(b.subarray(o, o + 32));
const text = (b: Uint8Array, o: number, n: number) => {
  const raw = b.subarray(o, o + n);
  const end = raw.indexOf(0);
  return new TextDecoder().decode(end === -1 ? raw : raw.subarray(0, end));
};

// Offsets mirror the #[zero_copy] repr(C) layout in programs/minute-market/src/lib.rs.
export function decodeTable(data: Uint8Array): Table {
  const b = data.subarray(DISC);
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const seats: Seat[] = [];
  for (let i = 0; i < SEATS; i++) {
    const o = 88 + i * 104;
    seats.push({
      key: key(b, o),
      owner: key(b, o + 32),
      chips: u64(v, o + 64) / ONE,
      tokens: u64(v, o + 72) / ONE,
      name: text(b, o + 80, 16),
      trades: v.getUint32(o + 96, true),
      joinedRound: v.getUint32(o + 100, true),
    });
  }
  const npcs: Npc[] = [];
  for (let i = 0; i < NPCS; i++) {
    const o = 920 + i * 24;
    npcs.push({ chips: u64(v, o) / ONE, tokens: u64(v, o + 8) / ONE, entryPrice: u64(v, o + 16) / ONE });
  }
  const feedHead = b[2445];
  const feed: FeedItem[] = [];
  for (let k = 1; k <= 16; k++) {
    const o = 1040 + ((feedHead - k + 16) % 16) * 16;
    const item = {
      amount: u64(v, o),
      price: v.getUint32(o + 8, true) / ONE,
      step: v.getUint16(o + 12, true),
      actor: b[o + 14],
      kind: b[o + 15],
    };
    if (item.amount > 0) feed.push(item);
  }
  const resultsLen = b[2446];
  const results: ResultRow[] = [];
  for (let i = 0; i < resultsLen; i++) {
    const o = 1296 + i * 56;
    results.push({ owner: key(b, o), name: text(b, o + 32, 16), pnl: i64(v, o + 48) / ONE });
  }
  const priceHist: number[] = [];
  for (let i = 0; i < STEPS; i++) priceHist.push(v.getUint32(1464 + i * 4, true) / ONE);
  const reserveChips = u64(v, 16);
  const reserveTokens = u64(v, 24);
  return {
    round: u64(v, 0),
    committedRound: u64(v, 8),
    reserveChips,
    reserveTokens,
    startSlot: u64(v, 32),
    lastSlot: u64(v, 40),
    volume: u64(v, 48) / ONE,
    seed: b.slice(56, 88),
    seats,
    npcs,
    feed,
    results,
    priceHist,
    shockSteps: [0, 1, 2].map((i) => v.getUint16(2424 + i * 2, true)),
    shockKinds: [0, 1, 2].map((i) => b[2432 + i]),
    shockMags: [0, 1, 2].map((i) => b[2436 + i]),
    step: v.getUint16(2440, true),
    status: b[2442],
    index: b[2443],
    price: reserveTokens === 0 ? 0 : reserveChips / reserveTokens,
  };
}

export function decodeHall(data: Uint8Array): Hall {
  const b = data.subarray(DISC);
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const rows: HallRow[] = [];
  for (let i = 0; i < 32; i++) {
    const o = 16 + i * 64;
    const owner = key(b, o);
    if (owner.equals(PublicKey.default)) continue;
    rows.push({
      owner,
      name: text(b, o + 32, 16),
      score: i64(v, o + 48) / ONE,
      wins: v.getUint32(o + 56, true),
      rounds: v.getUint32(o + 60, true),
    });
  }
  rows.sort((a, b) => b.score - a.score);
  return { roundsPlayed: u64(v, 0), volume: u64(v, 8) / ONE, rows };
}

export function equity(chips: number, tokens: number, price: number) {
  return chips + tokens * price;
}

export function encodeName(name: string): number[] {
  const bytes = new TextEncoder().encode(name.trim().slice(0, 16));
  const out = new Array(16).fill(0);
  bytes.slice(0, 16).forEach((x, i) => (out[i] = x));
  return out;
}

// A read-only wallet is enough to build instructions; signing happens elsewhere.
function instructionWallet(pubkey: PublicKey): Wallet {
  return {
    publicKey: pubkey,
    payer: Keypair.generate(),
    signTransaction: async (tx) => tx,
    signAllTransactions: async (txs) => txs,
  } as Wallet;
}

export function program(connection: Connection, signer: PublicKey = Keypair.generate().publicKey) {
  const provider = new AnchorProvider(connection, instructionWallet(signer), { commitment: "processed" });
  return new Program<MinuteMarket>(idl as MinuteMarket, provider);
}

export type Ix = Promise<TransactionInstruction>;

export const ix = {
  join: (p: Program<MinuteMarket>, table: number, player: PublicKey, name: string, owner: PublicKey | null): Ix =>
    p.methods
      .join(encodeName(name), owner ?? PublicKey.default)
      .accountsPartial({ player, table: tablePda(table) })
      .instruction(),
  leave: (p: Program<MinuteMarket>, table: number, player: PublicKey): Ix =>
    p.methods.leave().accountsPartial({ player, table: tablePda(table) }).instruction(),
  start: (p: Program<MinuteMarket>, table: number, payer: PublicKey): Ix =>
    p.methods
      .start(Math.floor(Math.random() * 256))
      .accountsPartial({ payer, table: tablePda(table), oracleQueue: EPHEMERAL_VRF_QUEUE })
      .instruction(),
  tick: (p: Program<MinuteMarket>, table: number, caller: PublicKey): Ix =>
    p.methods.tick().accountsPartial({ caller, table: tablePda(table), hall: hallPda() }).instruction(),
  trade: (p: Program<MinuteMarket>, table: number, player: PublicKey, side: number, bps: number): Ix =>
    p.methods.trade(side, bps).accountsPartial({ player, table: tablePda(table) }).instruction(),
  checkpoint: (p: Program<MinuteMarket>, table: number, payer: PublicKey): Ix =>
    p.methods.checkpoint().accountsPartial({ payer, table: tablePda(table), hall: hallPda() }).instruction(),
};

export { SystemProgram };
