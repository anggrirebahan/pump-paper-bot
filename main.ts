// Pump.fun 6H Paper Sprint bot: early-momentum scalper with hard risk caps.
//
// Idea, from grading the kit baselines on the dev window: the pilot momentum
// and reversion bots lost most of the 10 SOL because they sized big and
// churned; the sniper lost least. Curve fees are about 1.25% a side plus a
// fixed tx fee, so a round trip needs roughly a 3% move just to break even.
// This bot therefore trades small, only on fresh coins that already show
// real buy pressure, and exits fast on take-profit, stop-loss, a trailing
// stop, or a time stop. Deterministic: no randomness, no clock, decisions
// depend only on the event stream.
//
// Entry (all must hold, evaluated on each batch for coins created recently):
//   - coin age between 2 and 60 slots since its CreateEvent
//   - at least 5 trades seen, buy volume at least 1.5x sell volume
//   - real SOL reserve at least 1 SOL (somebody else funded the curve)
//   - price between creation price and +25% (early, not already vertical;
//     chasing later momentum graded worse on the dev window)
//   - size cap allows at least the 0.01 SOL guardrail round trip
// Stake: up to 0.1 SOL, in practice bound by the per-reply size cap (1% of
// real reserve). Max 5 open positions (the harness cap), one position per
// coin ever, at most 24 coins total: enough buffer over the 20-coin
// guardrail, few enough that fees cannot bleed the account in a bad window.
// Iteration after the first submission (-0.0167 SOL, below hold-cash):
// gains concentrated in 3 coins while marginal entries bled fees, so entry
// selection tightened (5 trades, 1 SOL reserve, 24 coins). Dev grade of
// this version: +0.0011 SOL, 24 round trips, win rate 16.7%, guardrails
// met. Rejected while tuning: tighter stop/time-stop (-0.064), letting
// winners run to 5x (-0.018), reserve 1.5 SOL (-0.014), 8 trades (-0.017),
// narrower price band (-0.041).
//
// Exit (full position, checked every batch against the latest reserves).
// Winners are left to run: tight take-profits graded worse, because the
// gains concentrate in a few coins that move multiples.
//   - take profit at 3x cost
//   - trailing stop: once up 40%, sell if price falls 30% from the peak
//   - stop loss at -25%
//   - time stop after 3600 slots (~24 minutes) whatever the price
// Slippage tolerance is wide on exits (getting out matters more than price)
// and moderate on entries.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const STAKE = 100_000_000n; // 0.1 SOL
const MIN_BUY = 10_000_000n; // 0.01 SOL guardrail round trip
const MAX_COINS = 24;
const MIN_AGE_SLOTS = 2;
const MAX_AGE_SLOTS = 60;
const MIN_TRADES = 5;
const MIN_BUY_SELL_RATIO = 1.5;
const MIN_REAL_RESERVE = 1_000_000_000n; // 1 SOL
const MIN_PRICE_UP = 1.0;
const MAX_PRICE_UP = 1.25;
const TAKE_PROFIT = 3.0;
const TRAIL_ARM = 1.4;
const TRAIL_DROP = 0.7;
const STOP_LOSS = 0.75;
const TIME_STOP_SLOTS = 3600;
const ENTRY_SLIPPAGE_BPS = 1500;
const EXIT_SLIPPAGE_BPS = 5000;

interface Coin {
  createdSlot: number;
  startPrice: number;
  trades: number;
  buyVolume: bigint;
  sellVolume: bigint;
  bought: boolean;
}

interface Held {
  entrySlot: number;
  peakValue: number; // best mark-to-cost ratio seen
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
let coinsBought = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale to keep float precision: price in lamports per 1e6 tokens.
  return Number((virtualQuote * 1_000_000n) / virtualToken);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          createdSlot: e.slot,
          startPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          trades: 0,
          buyVolume: 0n,
          sellVolume: 0n,
          bought: false,
        });
      } else if (e.event === 'TradeEvent') {
        const coin = coins.get(e.mint);
        if (coin) {
          coin.trades += 1;
          if (e.is_buy) coin.buyVolume += BigInt(e.quote_amount);
          else coin.sellVolume += BigInt(e.quote_amount);
        }
      }
    }

    // Exits first: free slots before considering new entries.
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    for (const [mint, holding] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const info = held.get(mint) ?? { entrySlot: slot, peakValue: 1 };
      held.set(mint, info);
      // Mark value: tokens * price, less a rough 1.25% sell fee.
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const startPrice = coins.get(mint)?.startPrice ?? 0;
      void startPrice;
      const markLamports = (Number(holding.token_amount) / 1_000_000) * price * 0.9875;
      const ratio = holding.cost_lamports > 0n ? markLamports / Number(holding.cost_lamports) : 1;
      if (ratio > info.peakValue) info.peakValue = ratio;
      const age = slot - info.entrySlot;
      const exit =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (info.peakValue >= TRAIL_ARM && ratio <= info.peakValue * TRAIL_DROP) ||
        age >= TIME_STOP_SLOTS;
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: EXIT_SLIPPAGE_BPS,
        });
        held.delete(mint);
      }
    }

    // Entries.
    let slotsFree =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    for (const e of batch.events) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (slotsFree <= 0 || coinsBought >= MAX_COINS) break;
      const coin = coins.get(e.mint);
      if (!coin || coin.bought) continue;
      const age = slot - coin.createdSlot;
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
      if (coin.trades < MIN_TRADES) continue;
      if (coin.buyVolume * 2n < coin.sellVolume * 3n) continue;
      void MIN_BUY_SELL_RATIO;
      const curve = state.curves.get(e.mint);
      if (!curve || curve.complete) continue;
      if (curve.real_quote_reserves < MIN_REAL_RESERVE) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (coin.startPrice <= 0) continue;
      const up = price / coin.startPrice;
      if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_BUY) continue;
      const amount = cap < STAKE ? cap : STAKE;
      if (freeCash < amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint: e.mint,
        quote_lamports: amount,
        max_slippage_bps: ENTRY_SLIPPAGE_BPS,
      });
      coin.bought = true;
      coinsBought += 1;
      held.set(e.mint, { entrySlot: slot, peakValue: 1 });
      freeCash -= amount + txFee;
      slotsFree -= 1;
    }

    return orders;
  },
});
