// One-time setup: create the tables and the Hall on Solana devnet, then delegate them to the Asia ER.
// Usage: bun scripts/setup.ts [keypair path, default ~/.config/solana/id.json]
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Connection, Keypair, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { BASE_RPC, ER_VALIDATOR, TABLES, hallPda, program, tablePda } from "../src/lib/market";

const path = process.argv[2] ?? `${homedir()}/.config/solana/id.json`;
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
const base = new Connection(BASE_RPC, "confirmed");
const p = program(base, admin.publicKey);
const validator = [{ pubkey: ER_VALIDATOR, isSigner: false, isWritable: false }];

async function send(label: string, ixs: Awaited<ReturnType<typeof p.methods.initHall>>[] | any[]) {
  const sig = await sendAndConfirmTransaction(base, new Transaction().add(...ixs), [admin]);
  console.log(`${label}: ${sig}`);
}

async function exists(pda: ReturnType<typeof hallPda>) {
  return (await base.getAccountInfo(pda)) !== null;
}

if (!(await exists(hallPda()))) {
  await send("init hall", [await p.methods.initHall().accountsPartial({ payer: admin.publicKey }).instruction()]);
}
for (let i = 0; i < TABLES; i++) {
  if (!(await exists(tablePda(i)))) {
    await send(`init table ${i}`, [await p.methods.initTable(i).accountsPartial({ payer: admin.publicKey, table: tablePda(i) }).instruction()]);
  }
}
const delegated = async (pda: ReturnType<typeof hallPda>) =>
  (await base.getAccountInfo(pda))?.owner.toBase58() === "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh";
if (!(await delegated(hallPda()))) {
  await send("delegate hall", [
    await p.methods.delegateHall().accountsPartial({ payer: admin.publicKey, pda: hallPda() }).remainingAccounts(validator).instruction(),
  ]);
}
for (let i = 0; i < TABLES; i++) {
  if (!(await delegated(tablePda(i)))) {
    await send(`delegate table ${i}`, [
      await p.methods.delegateTable(i).accountsPartial({ payer: admin.publicKey, pda: tablePda(i) }).remainingAccounts(validator).instruction(),
    ]);
  }
}
console.log("hall", hallPda().toBase58());
for (let i = 0; i < TABLES; i++) console.log(`table ${i}`, tablePda(i).toBase58());
