// End-to-end check against the live ER with a fresh zero-SOL burner: join, VRF start, trade, tick to settle, checkpoint.
import { Connection, Keypair, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { ER_RPC, SIDE, STATUS, decodeHall, decodeTable, hallPda, ix, program, tablePda } from "../src/lib/market";

const table = Number(process.argv[2] ?? 2);
const er = new Connection(ER_RPC, "processed");
const burner = Keypair.generate();
const p = program(er, burner.publicKey);

async function send(label: string, i: TransactionInstruction, quiet = false) {
  const tx = new Transaction().add(i);
  tx.feePayer = burner.publicKey;
  tx.recentBlockhash = (await er.getLatestBlockhash()).blockhash;
  tx.sign(burner);
  const t0 = performance.now();
  const sig = await er.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  const res = await er.confirmTransaction(sig, "processed");
  if (!quiet) console.log(`${label}: ${(performance.now() - t0).toFixed(0)}ms ${res.value.err ? "ERR " + JSON.stringify(res.value.err) : "ok"} ${sig}`);
  return sig;
}
const read = async () => decodeTable((await er.getAccountInfo(tablePda(table)))!.data);

console.log("burner", burner.publicKey.toBase58(), "balance", await er.getBalance(burner.publicKey));
let t = await read();
console.log("status", t.status, "round", t.round);
await send("join", await ix.join(p, table, burner.publicKey, "smoke", null));
await send("start", await ix.start(p, table, burner.publicKey));
for (let i = 0; i < 40 && (t = await read()).status !== STATUS.LIVE; i++) await Bun.sleep(250);
console.log("after VRF: status", t.status, "round", t.round, "shocks", t.shockSteps, t.shockKinds, t.shockMags);
if (t.status !== STATUS.LIVE) process.exit(1);
await send("buy 50%", await ix.trade(p, table, burner.publicKey, SIDE.BUY, 5000));
let ticks = 0;
while ((t = await read()).status === STATUS.LIVE) {
  await send("tick", await ix.tick(p, table, burner.publicKey), true);
  ticks++;
  if (ticks % 20 === 0) console.log(`step ${t.step} price ${t.price.toFixed(4)} feed ${t.feed.length}`);
  if (t.step === 120) await send("sell 100%", await ix.trade(p, table, burner.publicKey, SIDE.SELL, 10000));
  await Bun.sleep(250);
}
console.log("settled: results", t.results.map((r) => `${r.name} ${r.pnl.toFixed(2)}`), "ticks", ticks);
const hall = decodeHall((await er.getAccountInfo(hallPda()))!.data);
console.log("hall", hall.roundsPlayed, hall.rows.slice(0, 3).map((r) => `${r.name} ${r.score.toFixed(2)} w${r.wins}`));
await send("checkpoint", await ix.checkpoint(p, table, burner.publicKey));
