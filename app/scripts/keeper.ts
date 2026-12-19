// Keeper: each delegation allows only a handful of plain commits, so once a checkpoint stops
// landing it cycles the idle account (commit + undelegate on the ER, re-delegate on Solana).
// Usage: bun scripts/keeper.ts [--once] [--force table:N|hall]
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { BASE_RPC, ER_RPC, ER_VALIDATOR, STATUS, TABLES, decodeHall, decodeTable, hallPda, program, tablePda } from "../src/lib/market";

const DELEGATION_PROGRAM = "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh";
const IDLE_SLOTS = 3_000; // ~30 s on the ER after the last tick
const args = process.argv.slice(2);
const once = args.includes("--once");
const force = args[args.indexOf("--force") + 1] ?? "";

const admin = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(process.env.KEEPER_KEY ?? `${homedir()}/.config/solana/id.json`, "utf8"))),
);
const base = new Connection(BASE_RPC, "confirmed");
const er = new Connection(ER_RPC, "confirmed");
const pBase = program(base, admin.publicKey);
const pEr = program(er, admin.publicKey);
const validator = [{ pubkey: ER_VALIDATOR, isSigner: false, isWritable: false }];
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

async function send(c: Connection, label: string, i: TransactionInstruction) {
  const sig = await sendAndConfirmTransaction(c, new Transaction().add(i), [admin], { commitment: "confirmed" });
  log(label, sig);
}

async function waitOwner(pda: PublicKey, owner: string) {
  for (let i = 0; i < 90; i++) {
    if ((await base.getAccountInfo(pda))?.owner.toBase58() === owner) return true;
    await Bun.sleep(1000);
  }
  return false;
}

async function recycle(label: string, pda: PublicKey, undelegate: TransactionInstruction, delegate: () => Promise<TransactionInstruction>) {
  log(`recycling ${label}`);
  await send(er, `${label}: commit + undelegate`, undelegate);
  if (!(await waitOwner(pda, pBase.programId.toBase58()))) throw new Error(`${label} did not return to Solana`);
  await send(base, `${label}: delegate`, await delegate());
  await waitOwner(pda, DELEGATION_PROGRAM);
}

async function pass() {
  const slot = await er.getSlot("processed");
  const tables = await er.getMultipleAccountsInfo(Array.from({ length: TABLES }, (_, i) => tablePda(i)));
  const decoded = tables.map((a) => (a ? decodeTable(a.data) : null));
  const busy = decoded.some((t) => t && (t.status !== STATUS.LOBBY || slot - t.lastSlot < IDLE_SLOTS));

  for (let i = 0; i < TABLES; i++) {
    const t = decoded[i];
    if (!t) continue;
    const seated = t.seats.some((s) => !s.key.equals(PublicKey.default));
    const idle = t.status === STATUS.LOBBY && !seated && slot - t.lastSlot > IDLE_SLOTS;
    const stale = t.round > t.committedRound;
    if ((idle && stale) || force === `table:${i}`) {
      await recycle(
        `table ${i}`,
        tablePda(i),
        await pEr.methods.undelegateTable().accountsPartial({ payer: admin.publicKey, table: tablePda(i) }).instruction(),
        () => pBase.methods.delegateTable(i).accountsPartial({ payer: admin.publicKey, pda: tablePda(i) }).remainingAccounts(validator).instruction(),
      );
    }
  }

  const erHall = await er.getAccountInfo(hallPda());
  const baseHall = await base.getAccountInfo(hallPda());
  if (erHall && baseHall) {
    const lag = decodeHall(erHall.data).roundsPlayed - decodeHall(baseHall.data).roundsPlayed;
    if ((lag > 0 && !busy) || force === "hall") {
      log(`hall is ${lag} rounds ahead of Solana`);
      await recycle(
        "hall",
        hallPda(),
        await pEr.methods.undelegateHall().accountsPartial({ payer: admin.publicKey }).instruction(),
        () => pBase.methods.delegateHall().accountsPartial({ payer: admin.publicKey, pda: hallPda() }).remainingAccounts(validator).instruction(),
      );
    }
  }
}

do {
  try {
    await pass();
  } catch (e) {
    log("pass failed:", e instanceof Error ? e.message : e);
  }
  if (!once) await Bun.sleep(60_000);
} while (!once);
