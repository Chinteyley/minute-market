# Minute Market

**A whole market cycle in one minute, fully onchain.** Play: **https://play-minute-market.vercel.app** · Demo video: **https://play-minute-market.vercel.app/demo**

You get 1,000 chips and 60 seconds to trade `$MINUTE` against five onchain bots while breaking news hits the tape. The highest P&L at the closing bell takes the round, and every result lands in a Hall of Fame that settles to Solana.

No wallet, no gas, no popups. The page creates a throwaway key that holds **0 SOL** and signs zero-fee transactions inside a MagicBlock Ephemeral Rollup. You see a confirmed trade in about 80 ms.

Built for MagicBlock **Solana Blitz v11: Play the Market**.

## What happens in a round

1. **Ring the bell.** A seated player calls `start`, which requests randomness from **MagicBlock VRF from inside the ER**.
2. **VRF opens the market.** The authenticated callback `open_market` seeds the round. The seed sets the bots' behavior and schedules three news shocks, one per third of the minute (`ETF APPROVED`, `EXCHANGE HACKED`, `VIRAL TWEET`, `RUG RUMOR`, `SHORT SQUEEZE`, `WHALE DUMPS BAG`).
3. **The market runs onchain.** A constant-product AMM with zero fees runs in the table account. Each 250 ms step, `tick` fires any shock that is due and lets the five bots trade:
   - **WHALE**: rare, huge, random direction
   - **MOMO**: chases the last two seconds
   - **FADE**: fades big moves
   - **DEGEN**: noise
   - **PAPERHANDS**: buys dips and panics below its entry

   Every open client nudges `tick`, and extra ticks are no-ops.
4. **Players trade.** `trade(side, bps)` is a market order for 25/50/100% of your balance (keys Q W E to buy, A S D to sell). Each trade is its own ER transaction.
5. **Closing bell.** At step 240 the program ranks every seat by equity, writes the podium, and credits the **Hall**: cumulative P&L, wins and rounds per owner.
6. **Settle to Solana.** `checkpoint` commits the table and the Hall from the ER back to Solana through `MagicIntentBundleBuilder`.

## MagicBlock integration

| Piece | Where |
| --- | --- |
| Delegation of the `Table` (x3) and `Hall` PDAs to the Asia devnet ER | `delegate_table`, `delegate_hall` (`#[delegate]`) |
| Real-time execution: AMM, bots and shocks in a 2.4 KB zero-copy account, 4 steps/s | `tick`, `trade` |
| Verifiable randomness requested inside the ER, callback authenticated by `#[vrf_callback]` | `start` → `open_market` |
| Zero-fee transactions from a 0-SOL burner key | web app (`app/src/lib/useMarket.ts`) |
| Commits back to Solana each round | `checkpoint` (`#[commit]`) |
| Commit-budget management: a keeper cycles idle accounts through commit+undelegate → re-delegate | `undelegate_table`, `undelegate_hall`, `app/scripts/keeper.ts` |

## Addresses (devnet)

- Program: [`Hv7DKYax85Gb9U8Af1qFTGeMX8H67ZpXU1SkTq4pXEeU`](https://explorer.solana.com/address/Hv7DKYax85Gb9U8Af1qFTGeMX8H67ZpXU1SkTq4pXEeU?cluster=devnet)
- Hall: [`BK17RMhpkfD8PrXjDt8Xr9jifM5a2VcYRSAJci2nSr9B`](https://explorer.solana.com/address/BK17RMhpkfD8PrXjDt8Xr9jifM5a2VcYRSAJci2nSr9B?cluster=devnet)
- Tables: `Dd5xybmZ6esapLxXMuiqqkz39u1yo443gbTXVjLVjYSv`, `EEtMRSbNPMrdLKQ2artZbBbAXcZhrWdjY2RC8Y68ievH`, `G8c8U6NdAUyLhzBuVuJNRMenQtso8VCMvbs2c4924avU`
- ER validator: `MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57` (`devnet-as.magicblock.app`)
- Delegation tx (table 1): [`4jMA3ULs…`](https://explorer.solana.com/tx/4jMA3ULsfCDGxent5ZHTQdx9NT6NfX5eCg54NMHkiULRqouocYZPjqTKbTB69MLqoWHG9hp323C4NgoKNaoSSR3x?cluster=devnet)

## Layout

```
programs/minute-market/src/lib.rs   Anchor program: state, market engine, VRF, delegation, commits
app/src/lib/market.ts               client: PDAs, zero-copy decoders, instruction builders
app/src/lib/useMarket.ts            ER connection, websocket subscriptions, burner signer, tick driver
app/src/components/                 Next.js UI (chart, trade pad, board, tape, Hall)
app/scripts/setup.ts                one-time init + delegation
app/scripts/smoke.ts                end-to-end round against the live ER with a fresh 0-SOL key
app/scripts/keeper.ts               recycles delegations whose commit budget is spent
```

## Run it

```bash
# program (Anchor 1.0.2, ephemeral-rollups-sdk 0.16.2). Devnet only accepts SBPF v3 deployments:
cd programs/minute-market && cargo build-sbf --tools-version v1.58 --arch v3 --sbf-out-dir ../../target/deploy
cargo +1.89.0 test -p minute-market --lib     # engine test: a full round plays out and settles

# app
cd app && bun install && bun run dev
bun scripts/smoke.ts 2                          # full round on table 3 against the live ER
```

## Known limits

- The VRF seed is public once the round opens, so a determined reader could precompute the bots and the shock schedule. A Private Ephemeral Rollup would hide the seed until each step runs. That is the next step.
- Chips are play money and the Hall tracks P&L. Paying prizes from real buy-ins through MagicBlock's private payments is the natural extension.
