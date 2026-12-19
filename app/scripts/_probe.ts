import { Connection } from "@solana/web3.js";
import { ER_RPC, decodeTable, tablePda } from "../src/lib/market";
const er = new Connection(ER_RPC, "processed");
const t0 = Date.now();
for (let i = 0; i < 6; i++) {
  const t = decodeTable((await er.getAccountInfo(tablePda(Number(process.argv[2] ?? 0))))!.data);
  const due = Math.floor((t.lastSlot - t.startSlot) / 25);
  console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s status ${t.status} round ${t.round} step ${t.step} due ${due}`);
  await Bun.sleep(2000);
}
