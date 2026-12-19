//! Minute Market: a 60-second market that lives inside a MagicBlock Ephemeral Rollup.
//!
//! A `Table` PDA is delegated to the ER once. Every round a VRF callback seeds a
//! constant-product market, five onchain NPC traders and a schedule of news shocks.
//! Players trade with zero-fee ER transactions; `tick` advances the market one
//! 250 ms step at a time; when the clock runs out the round settles into the
//! `Hall` (all-time standings), which `checkpoint` commits back to Solana.

use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::{
    anchor::{commit, delegate, ephemeral, vrf, vrf_callback},
    cpi::DelegateConfig,
    ephem::MagicIntentBundleBuilder,
    vrf::{
        instructions::{create_request_scoped_randomness_ix, RequestRandomnessParams},
        types::SerializableAccountMeta,
    },
};

declare_id!("Hv7DKYax85Gb9U8Af1qFTGeMX8H67ZpXU1SkTq4pXEeU");

pub const TABLE_SEED: &[u8] = b"table";
pub const HALL_SEED: &[u8] = b"hall";

pub const SEATS: usize = 8;
pub const NPCS: usize = 5;
pub const STEPS: usize = 240; // 240 steps x ~250 ms = one minute
pub const STEP_SLOTS: u64 = 25; // ER slots are ~10 ms
pub const MAX_CATCHUP: u16 = 12; // steps one instruction may advance
pub const FEED: usize = 16;
pub const HALL_ROWS: usize = 32;
pub const SHOCKS: usize = 3;

pub const ONE: u64 = 1_000_000; // 6-decimal fixed point
pub const START_CHIPS: u64 = 1_000 * ONE;
pub const NPC_CHIPS: u64 = 3_000 * ONE;
pub const NPC_TOKENS: u64 = 3_000 * ONE;
pub const POOL_DEPTH: u64 = 50_000 * ONE;
pub const MIN_PRICE: u64 = ONE / 20;
pub const MAX_PRICE: u64 = 50 * ONE;
pub const VRF_TIMEOUT_SLOTS: u64 = 1_500;

pub const STATUS_LOBBY: u8 = 0;
pub const STATUS_SEEDING: u8 = 1;
pub const STATUS_LIVE: u8 = 2;

pub const SIDE_BUY: u8 = 0;
pub const SIDE_SELL: u8 = 1;

// Feed actors: 0..SEATS are seats, 100+i are NPCs, 200 is the market itself.
pub const ACTOR_NPC: u8 = 100;
pub const ACTOR_MARKET: u8 = 200;

// Feed kinds: 0 buy, 1 sell, 10+ shock kind.
pub const KIND_SHOCK: u8 = 10;
// Shock kinds; the client names them.
pub const SHOCK_KINDS: u8 = 6;

#[ephemeral]
#[program]
pub mod minute_market {
    use super::*;

    pub fn init_table(ctx: Context<InitTable>, index: u8) -> Result<()> {
        let mut t = ctx.accounts.table.load_init()?;
        t.index = index;
        t.bump = ctx.bumps.table;
        t.status = STATUS_LOBBY;
        t.reserve_chips = POOL_DEPTH;
        t.reserve_tokens = POOL_DEPTH;
        Ok(())
    }

    pub fn init_hall(ctx: Context<InitHall>) -> Result<()> {
        let mut h = ctx.accounts.hall.load_init()?;
        h.bump = ctx.bumps.hall;
        Ok(())
    }

    pub fn delegate_table(ctx: Context<DelegateTable>, index: u8) -> Result<()> {
        ctx.accounts.delegate_pda(
            &ctx.accounts.payer,
            &[TABLE_SEED, &[index]],
            DelegateConfig {
                validator: ctx.remaining_accounts.first().map(|a| a.key()),
                ..Default::default()
            },
        )?;
        Ok(())
    }

    pub fn delegate_hall(ctx: Context<DelegateHall>) -> Result<()> {
        ctx.accounts.delegate_pda(
            &ctx.accounts.payer,
            &[HALL_SEED],
            DelegateConfig {
                validator: ctx.remaining_accounts.first().map(|a| a.key()),
                ..Default::default()
            },
        )?;
        Ok(())
    }

    /// Take a seat (or rename an existing one). `owner` is the wallet the Hall credits;
    /// the signer is the player's zero-SOL burner key that signs every trade.
    pub fn join(ctx: Context<Join>, name: [u8; 16], owner: Pubkey) -> Result<()> {
        let key = ctx.accounts.player.key();
        let mut t = ctx.accounts.table.load_mut()?;
        let round = t.round;
        let live = t.status == STATUS_LIVE;
        let idx = match t.seat_of(&key) {
            Some(i) => i,
            None => {
                let i = t
                    .seats
                    .iter()
                    .position(|s| s.key == Pubkey::default())
                    .ok_or(MarketError::TableFull)?;
                let seat = &mut t.seats[i];
                seat.key = key;
                seat.chips = START_CHIPS;
                seat.tokens = 0;
                seat.trades = 0;
                seat.joined_round = if live {
                    round as u32
                } else {
                    (round + 1) as u32
                };
                i
            }
        };
        let seat = &mut t.seats[idx];
        seat.name = name;
        // Without a linked wallet the burner key itself is credited in the Hall.
        seat.owner = if owner == Pubkey::default() { key } else { owner };
        Ok(())
    }

    /// Leave the table during the lobby.
    pub fn leave(ctx: Context<Join>) -> Result<()> {
        let key = ctx.accounts.player.key();
        let mut t = ctx.accounts.table.load_mut()?;
        require!(t.status != STATUS_LIVE, MarketError::RoundLive);
        if let Some(i) = t.seat_of(&key) {
            t.seats[i] = Seat::default();
        }
        Ok(())
    }

    /// Ask the VRF oracle for this round's seed. The callback opens the market.
    pub fn start(ctx: Context<Start>, client_seed: u8) -> Result<()> {
        {
            let mut t = ctx.accounts.table.load_mut()?;
            let slot = Clock::get()?.slot;
            let stale_seed =
                t.status == STATUS_SEEDING && slot.saturating_sub(t.last_slot) > VRF_TIMEOUT_SLOTS;
            require!(
                t.status == STATUS_LOBBY || stale_seed,
                MarketError::RoundLive
            );
            require!(
                t.seat_of(&ctx.accounts.payer.key()).is_some(),
                MarketError::NotSeated
            );
            t.status = STATUS_SEEDING;
            t.last_slot = slot;
        }
        let ix = create_request_scoped_randomness_ix(RequestRandomnessParams {
            payer: ctx.accounts.payer.key(),
            oracle_queue: ctx.accounts.oracle_queue.key(),
            callback_program_id: ID,
            callback_discriminator: instruction::OpenMarket::DISCRIMINATOR.to_vec(),
            caller_seed: [client_seed; 32],
            accounts_metas: Some(vec![SerializableAccountMeta {
                pubkey: ctx.accounts.table.key(),
                is_signer: false,
                is_writable: true,
            }]),
            ..Default::default()
        });
        ctx.accounts
            .invoke_signed_vrf(&ctx.accounts.payer.to_account_info(), &ix)?;
        Ok(())
    }

    /// VRF callback: seed the market and ring the opening bell.
    pub fn open_market(ctx: Context<OpenMarket>, randomness: [u8; 32]) -> Result<()> {
        let mut t = ctx.accounts.table.load_mut()?;
        require!(t.status == STATUS_SEEDING, MarketError::NotSeeding);
        let slot = Clock::get()?.slot;
        t.open(randomness, slot);
        Ok(())
    }

    /// Advance the market to the current slot. Anyone may call it; it is a no-op
    /// when no step is due. Settles the round into the Hall once the clock runs out.
    pub fn tick(ctx: Context<Tick>) -> Result<()> {
        let slot = Clock::get()?.slot;
        let mut t = ctx.accounts.table.load_mut()?;
        if t.status != STATUS_LIVE {
            return Ok(());
        }
        t.catch_up(slot);
        if t.step as usize >= STEPS - 1 {
            let mut h = ctx.accounts.hall.load_mut()?;
            t.settle(&mut h);
        }
        Ok(())
    }

    /// Market order: spend `bps` of your chips (buy) or sell `bps` of your tokens.
    pub fn trade(ctx: Context<Trade>, side: u8, bps: u16) -> Result<()> {
        require!(bps > 0 && bps <= 10_000, MarketError::BadSize);
        let slot = Clock::get()?.slot;
        let key = ctx.accounts.player.key();
        let mut t = ctx.accounts.table.load_mut()?;
        require!(t.status == STATUS_LIVE, MarketError::NotLive);
        t.catch_up(slot);
        require!((t.step as usize) < STEPS - 1, MarketError::NotLive);
        let i = t.seat_of(&key).ok_or(MarketError::NotSeated)?;
        let (chips, tokens) = (t.seats[i].chips, t.seats[i].tokens);
        let amount = match side {
            SIDE_BUY => mul_bps(chips, bps),
            SIDE_SELL => mul_bps(tokens, bps),
            _ => return err!(MarketError::BadSide),
        };
        require!(amount > 0, MarketError::BadSize);
        let out = t.swap(side, amount);
        let seat = &mut t.seats[i];
        if side == SIDE_BUY {
            seat.chips -= amount;
            seat.tokens += out;
        } else {
            seat.tokens -= amount;
            seat.chips += out;
        }
        seat.trades += 1;
        let chips_moved = if side == SIDE_BUY { amount } else { out };
        t.volume += chips_moved;
        t.record_price();
        t.push_feed(i as u8, side, chips_moved);
        Ok(())
    }

    /// Commit the table and the Hall to Solana once per finished round.
    pub fn checkpoint(ctx: Context<Checkpoint>) -> Result<()> {
        {
            let mut t = ctx.accounts.table.load_mut()?;
            require!(
                t.status == STATUS_LOBBY && t.committed_round < t.round,
                MarketError::NothingToCommit
            );
            t.committed_round = t.round;
        }
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit(&[
            ctx.accounts.table.to_account_info(),
            ctx.accounts.hall.to_account_info(),
        ])
        .build_and_invoke()?;
        Ok(())
    }

    /// Admin: commit a table and hand it back to Solana. A fresh delegation resets the
    /// ER's per-delegation commit budget, so the keeper cycles idle tables through this.
    pub fn undelegate_table(ctx: Context<UndelegateTable>) -> Result<()> {
        require_keys_eq!(ctx.accounts.payer.key(), ADMIN, MarketError::NotAdmin);
        require!(
            ctx.accounts.table.load()?.status != STATUS_LIVE,
            MarketError::RoundLive
        );
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit_and_undelegate(&[ctx.accounts.table.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }

    /// Admin: commit the Hall and hand it back to Solana (see `undelegate_table`).
    pub fn undelegate_hall(ctx: Context<UndelegateHall>) -> Result<()> {
        require_keys_eq!(ctx.accounts.payer.key(), ADMIN, MarketError::NotAdmin);
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit_and_undelegate(&[ctx.accounts.hall.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }
}

pub const ADMIN: Pubkey = pubkey!("HifJXEF17G8NB2saciJS1K8qpo2j9vTdp4JGpNKcBVvr");

// ---------------------------------------------------------------- accounts

#[derive(Accounts)]
#[instruction(index: u8)]
pub struct InitTable<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + std::mem::size_of::<Table>(), seeds = [TABLE_SEED, &[index]], bump)]
    pub table: AccountLoader<'info, Table>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitHall<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + std::mem::size_of::<Hall>(), seeds = [HALL_SEED], bump)]
    pub hall: AccountLoader<'info, Hall>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
#[instruction(index: u8)]
pub struct DelegateTable<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: the table PDA to delegate
    #[account(mut, del, seeds = [TABLE_SEED, &[index]], bump)]
    pub pda: UncheckedAccount<'info>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegateHall<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: the hall PDA to delegate
    #[account(mut, del, seeds = [HALL_SEED], bump)]
    pub pda: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Join<'info> {
    pub player: Signer<'info>,
    #[account(mut)]
    pub table: AccountLoader<'info, Table>,
}

#[vrf]
#[derive(Accounts)]
pub struct Start<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub table: AccountLoader<'info, Table>,
    /// CHECK: the ephemeral VRF oracle queue
    #[account(mut, address = ephemeral_rollups_sdk::vrf::consts::DEFAULT_EPHEMERAL_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct OpenMarket<'info> {
    #[account(mut)]
    pub table: AccountLoader<'info, Table>,
}

#[derive(Accounts)]
pub struct Tick<'info> {
    pub caller: Signer<'info>,
    #[account(mut)]
    pub table: AccountLoader<'info, Table>,
    #[account(mut, seeds = [HALL_SEED], bump)]
    pub hall: AccountLoader<'info, Hall>,
}

#[derive(Accounts)]
pub struct Trade<'info> {
    pub player: Signer<'info>,
    #[account(mut)]
    pub table: AccountLoader<'info, Table>,
}

#[commit]
#[derive(Accounts)]
pub struct Checkpoint<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub table: AccountLoader<'info, Table>,
    #[account(mut, seeds = [HALL_SEED], bump)]
    pub hall: AccountLoader<'info, Hall>,
}

#[commit]
#[derive(Accounts)]
pub struct UndelegateTable<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub table: AccountLoader<'info, Table>,
}

#[commit]
#[derive(Accounts)]
pub struct UndelegateHall<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [HALL_SEED], bump)]
    pub hall: AccountLoader<'info, Hall>,
}

// ---------------------------------------------------------------- state

#[zero_copy]
#[derive(Default)]
pub struct Seat {
    pub key: Pubkey,
    pub owner: Pubkey,
    pub chips: u64,
    pub tokens: u64,
    pub name: [u8; 16],
    pub trades: u32,
    pub joined_round: u32,
}

#[zero_copy]
#[derive(Default)]
pub struct Npc {
    pub chips: u64,
    pub tokens: u64,
    pub entry_price: u64,
}

#[zero_copy]
#[derive(Default)]
pub struct FeedItem {
    pub amount: u64,
    pub price: u32,
    pub step: u16,
    pub actor: u8,
    pub kind: u8,
}

#[zero_copy]
#[derive(Default)]
pub struct ResultRow {
    pub owner: Pubkey,
    pub name: [u8; 16],
    pub pnl: i64,
}

#[account(zero_copy)]
pub struct Table {
    pub round: u64,
    pub committed_round: u64,
    pub reserve_chips: u64,
    pub reserve_tokens: u64,
    pub start_slot: u64,
    pub last_slot: u64,
    pub volume: u64,
    pub seed: [u8; 32],
    pub seats: [Seat; SEATS],
    pub npcs: [Npc; NPCS],
    pub feed: [FeedItem; FEED],
    pub results: [ResultRow; 3],
    /// Price per step in micro-chips (index = step).
    pub price_hist: [u32; STEPS],
    pub shock_steps: [u16; 4],
    pub shock_kinds: [u8; 4],
    pub shock_mags: [u8; 4],
    pub step: u16,
    pub status: u8,
    pub index: u8,
    pub bump: u8,
    pub feed_head: u8,
    pub results_len: u8,
    pub _pad: u8,
}

#[zero_copy]
#[derive(Default)]
pub struct HallRow {
    pub owner: Pubkey,
    pub name: [u8; 16],
    pub score: i64,
    pub wins: u32,
    pub rounds: u32,
}

#[account(zero_copy)]
pub struct Hall {
    pub rounds_played: u64,
    pub volume: u64,
    pub rows: [HallRow; HALL_ROWS],
    pub bump: u8,
    pub _pad: [u8; 7],
}

// ---------------------------------------------------------------- market engine

fn mul_bps(x: u64, bps: u16) -> u64 {
    ((x as u128) * (bps as u128) / 10_000) as u64
}

fn isqrt(n: u128) -> u128 {
    if n < 2 {
        return n;
    }
    let mut x = (n as f64).sqrt() as u128;
    while x * x > n {
        x -= 1;
    }
    while (x + 1) * (x + 1) <= n {
        x += 1;
    }
    x
}

/// splitmix64: cheap deterministic stream keyed by the VRF seed.
fn mix(mut z: u64) -> u64 {
    z = z.wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

impl Table {
    fn seat_of(&self, key: &Pubkey) -> Option<usize> {
        self.seats.iter().position(|s| s.key == *key)
    }

    fn seed_u64(&self) -> u64 {
        u64::from_le_bytes(self.seed[0..8].try_into().unwrap())
    }

    pub fn price(&self) -> u64 {
        ((self.reserve_chips as u128) * (ONE as u128) / (self.reserve_tokens as u128)) as u64
    }

    fn open(&mut self, randomness: [u8; 32], slot: u64) {
        self.seed = randomness;
        self.round += 1;
        self.status = STATUS_LIVE;
        self.step = 0;
        self.start_slot = slot;
        self.last_slot = slot;
        self.volume = 0;
        self.reserve_chips = POOL_DEPTH;
        self.reserve_tokens = POOL_DEPTH;
        self.price_hist = [0; STEPS];
        self.feed = [FeedItem::default(); FEED];
        self.feed_head = 0;
        let round = self.round as u32;
        for s in self.seats.iter_mut().filter(|s| s.key != Pubkey::default()) {
            s.chips = START_CHIPS;
            s.tokens = 0;
            s.trades = 0;
            s.joined_round = round;
        }
        for n in self.npcs.iter_mut() {
            n.chips = NPC_CHIPS;
            n.tokens = NPC_TOKENS;
            n.entry_price = ONE;
        }
        // Three shocks, one per third of the round, so every minute has a story.
        let seed = self.seed_u64();
        for k in 0..SHOCKS {
            let r = mix(seed ^ (0xD00D + k as u64));
            let lo = 30 + k as u64 * 65;
            self.shock_steps[k] = (lo + r % 50) as u16;
            self.shock_kinds[k] = ((r >> 16) % SHOCK_KINDS as u64) as u8;
            self.shock_mags[k] = (15 + (r >> 32) % 30) as u8; // 15-44 %
        }
        self.shock_steps[3] = u16::MAX;
        self.record_price();
    }

    fn record_price(&mut self) {
        let p = self.price().min(u32::MAX as u64) as u32;
        let s = (self.step as usize).min(STEPS - 1);
        self.price_hist[s] = p;
    }

    fn push_feed(&mut self, actor: u8, kind: u8, amount: u64) {
        let i = self.feed_head as usize % FEED;
        self.feed[i] = FeedItem {
            amount,
            price: self.price().min(u32::MAX as u64) as u32,
            step: self.step,
            actor,
            kind,
        };
        self.feed_head = ((i + 1) % FEED) as u8;
    }

    /// Constant-product swap with zero fee. Returns the amount out.
    fn swap(&mut self, side: u8, amount_in: u64) -> u64 {
        let (x, y) = (self.reserve_chips as u128, self.reserve_tokens as u128);
        let a = amount_in as u128;
        if side == SIDE_BUY {
            let out = y * a / (x + a);
            self.reserve_chips = (x + a) as u64;
            self.reserve_tokens = (y - out) as u64;
            out as u64
        } else {
            let out = x * a / (y + a);
            self.reserve_tokens = (y + a) as u64;
            self.reserve_chips = (x - out) as u64;
            out as u64
        }
    }

    /// Move the price by `pct` percent (signed) without changing pool depth k.
    fn shock_price(&mut self, up: bool, pct: u64) {
        let (num, den) = if up {
            (100 + pct, 100)
        } else {
            (100 - pct.min(90), 100)
        };
        let target = (self.price() as u128) * num as u128 / den as u128;
        let target = target.clamp(MIN_PRICE as u128, MAX_PRICE as u128);
        let k = (self.reserve_chips as u128) * (self.reserve_tokens as u128);
        // x = sqrt(k * p), y = k / x
        let x = isqrt(k * target / ONE as u128).max(1);
        self.reserve_chips = x as u64;
        self.reserve_tokens = (k / x) as u64;
    }

    fn npc_trade(&mut self, i: usize, side: u8, bps: u64) {
        let n = self.npcs[i];
        let amount = if side == SIDE_BUY {
            (n.chips as u128 * bps as u128 / 10_000) as u64
        } else {
            (n.tokens as u128 * bps as u128 / 10_000) as u64
        };
        if amount < ONE {
            return;
        }
        // Respect the price rails: NPCs never push past them.
        let p = self.price();
        if (side == SIDE_BUY && p >= MAX_PRICE) || (side == SIDE_SELL && p <= MIN_PRICE) {
            return;
        }
        let out = self.swap(side, amount);
        let n = &mut self.npcs[i];
        if side == SIDE_BUY {
            n.chips -= amount;
            n.tokens += out;
        } else {
            n.tokens -= amount;
            n.chips += out;
        }
        let chips_moved = if side == SIDE_BUY { amount } else { out };
        self.volume += chips_moved;
        if chips_moved >= 400 * ONE {
            self.push_feed(ACTOR_NPC + i as u8, side, chips_moved);
        }
    }

    /// One 250 ms step: scheduled shock, then the five NPC traders.
    fn advance(&mut self) {
        self.step += 1;
        let step = self.step;
        let seed = self.seed_u64();
        for k in 0..SHOCKS {
            if self.shock_steps[k] == step {
                let kind = self.shock_kinds[k];
                let up = kind % 2 == 0; // even kinds pump, odd kinds dump
                self.shock_price(up, self.shock_mags[k] as u64);
                let amount = self.shock_mags[k] as u64;
                self.push_feed(ACTOR_MARKET, KIND_SHOCK + kind, amount);
            }
        }
        let p = self.price();
        let back = self.price_hist[(step as usize).saturating_sub(8)] as u64;
        let trend = if back == 0 {
            0i64
        } else {
            ((p as i64 - back as i64) * 1000) / back as i64
        }; // per-mille
        for i in 0..NPCS {
            let r = mix(seed ^ ((step as u64) << 8) ^ (i as u64 + 1) * 0x5851_F42D);
            let size = 300 + (r >> 20) % 700; // 3-10 % in bps
            match i {
                // Whale: rare, huge, random direction.
                0 if r % 22 == 0 => {
                    let side = ((r >> 8) % 2) as u8;
                    self.npc_trade(i, side, 2_500 + (r >> 24) % 2_000);
                }
                // Momentum: chases the last two seconds.
                1 if r % 3 == 0 => {
                    if trend > 15 {
                        self.npc_trade(i, SIDE_BUY, size);
                    } else if trend < -15 {
                        self.npc_trade(i, SIDE_SELL, size + 400);
                    }
                }
                // Contrarian: fades big moves.
                2 if r % 4 == 0 => {
                    if trend > 40 {
                        self.npc_trade(i, SIDE_SELL, size + 800);
                    } else if trend < -40 {
                        self.npc_trade(i, SIDE_BUY, size + 600);
                    }
                }
                // Degen: noise trader.
                3 if r % 2 == 0 => {
                    let side = ((r >> 8) % 2) as u8;
                    self.npc_trade(i, side, size / 2);
                }
                // Paper hands: buys dips, panics out below entry.
                4 => {
                    let n = self.npcs[i];
                    if n.tokens > ONE && p * 100 < n.entry_price * 93 {
                        self.npc_trade(i, SIDE_SELL, 10_000);
                        self.npcs[i].entry_price = p;
                    } else if r % 12 == 0 {
                        self.npc_trade(i, SIDE_BUY, 2_000);
                        self.npcs[i].entry_price = self.price();
                    }
                }
                _ => {}
            }
        }
        self.record_price();
    }

    /// Run every step that is due by `slot`, a bounded number at a time.
    fn catch_up(&mut self, slot: u64) {
        let due = (slot.saturating_sub(self.start_slot) / STEP_SLOTS).min(STEPS as u64 - 1) as u16;
        let mut n = 0;
        while self.step < due && n < MAX_CATCHUP {
            self.advance();
            n += 1;
        }
        self.last_slot = slot;
    }

    fn equity(&self, chips: u64, tokens: u64) -> u64 {
        chips + ((tokens as u128) * (self.price() as u128) / ONE as u128) as u64
    }

    fn settle(&mut self, hall: &mut Hall) {
        let round = self.round as u32;
        let mut rows: Vec<ResultRow> = Vec::with_capacity(SEATS);
        for s in self
            .seats
            .iter()
            .filter(|s| s.key != Pubkey::default() && s.joined_round == round)
        {
            let pnl = self.equity(s.chips, s.tokens) as i64 - START_CHIPS as i64;
            rows.push(ResultRow {
                owner: s.owner,
                name: s.name,
                pnl,
            });
        }
        rows.sort_by(|a, b| b.pnl.cmp(&a.pnl));
        self.results = [ResultRow::default(); 3];
        self.results_len = rows.len().min(3) as u8;
        for (i, r) in rows.iter().take(3).enumerate() {
            self.results[i] = *r;
        }
        hall.rounds_played += 1;
        hall.volume += self.volume;
        for (rank, r) in rows.iter().enumerate() {
            hall.credit(r, rank == 0 && r.pnl > 0);
        }
        self.seats = [Seat::default(); SEATS];
        self.status = STATUS_LOBBY;
    }
}

impl Hall {
    fn credit(&mut self, r: &ResultRow, won: bool) {
        let i = if let Some(i) = self.rows.iter().position(|h| h.owner == r.owner) {
            i
        } else {
            // An empty row, else the weakest row if this result beats it.
            let i = match self.rows.iter().position(|h| h.owner == Pubkey::default()) {
                Some(i) => i,
                None => {
                    let i = (0..HALL_ROWS).min_by_key(|&i| self.rows[i].score).unwrap();
                    if self.rows[i].score >= r.pnl {
                        return;
                    }
                    i
                }
            };
            self.rows[i] = HallRow { owner: r.owner, ..Default::default() };
            i
        };
        let row = &mut self.rows[i];
        row.name = r.name;
        row.score += r.pnl;
        row.rounds += 1;
        if won {
            row.wins += 1;
        }
    }
}

#[error_code]
pub enum MarketError {
    #[msg("All seats are taken")]
    TableFull,
    #[msg("A round is already running")]
    RoundLive,
    #[msg("Take a seat first")]
    NotSeated,
    #[msg("Market is not seeding")]
    NotSeeding,
    #[msg("Market is closed")]
    NotLive,
    #[msg("Order size must be 1-10000 bps of your balance")]
    BadSize,
    #[msg("Side must be 0 (buy) or 1 (sell)")]
    BadSide,
    #[msg("Nothing new to commit")]
    NothingToCommit,
    #[msg("Admin only")]
    NotAdmin,
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytemuck::Zeroable;

    #[test]
    fn a_round_plays_out_and_settles() {
        let mut t = Table::zeroed();
        let mut h = Hall::zeroed();
        t.reserve_chips = POOL_DEPTH;
        t.reserve_tokens = POOL_DEPTH;
        let a = Pubkey::new_unique();
        t.seats[0] = Seat { key: a, owner: a, chips: START_CHIPS, joined_round: 1, ..Default::default() };
        t.status = STATUS_SEEDING;
        t.open([7u8; 32], 1_000);
        assert_eq!(t.status, STATUS_LIVE);
        let mut lo = u64::MAX;
        let mut hi = 0;
        for slot in (1_000..1_000 + STEP_SLOTS * STEPS as u64).step_by(STEP_SLOTS as usize) {
            t.catch_up(slot);
            if t.step == 50 {
                let amt = t.seats[0].chips;
                let out = t.swap(SIDE_BUY, amt);
                t.seats[0].chips = 0;
                t.seats[0].tokens = out;
            }
            lo = lo.min(t.price());
            hi = hi.max(t.price());
        }
        assert_eq!(t.step as usize, STEPS - 1);
        println!("price range {} .. {}, volume {}", lo, hi, t.volume / ONE);
        assert!(hi > lo, "market never moved");
        assert!(t.price_hist.iter().all(|&p| p > 0), "gap in price history");
        t.settle(&mut h);
        assert_eq!(t.status, STATUS_LOBBY);
        assert_eq!(t.results_len, 1);
        assert_eq!(h.rows[0].owner, a);
        assert_eq!(h.rows[0].rounds, 1);
        println!("pnl {}", t.results[0].pnl as f64 / ONE as f64);
    }
}
