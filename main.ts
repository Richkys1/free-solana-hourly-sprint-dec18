// Dip Ladder — a buy-the-dip bot for the 72-hour Solana hourly-bars sprint.
//
// The shape of the idea, in plain terms:
//
//   1. Don't sit in cash waiting for a perfect entry. On the first tradable
//      bar I put about half the account to work, spread evenly over every
//      symbol the harness lists. If the next three days simply grind up,
//      that seed is what keeps me anywhere near buy-and-hold; a bot that
//      waits for a dip that never comes loses to holding by construction.
//   2. Keep the other half as dry powder and spend it in tranches as
//      prices fall. The deeper the dip (measured three ways: drawdown
//      from the 12-hour high, the 3-hour return, and distance below a
//      12-hour EMA), the bigger the tranche — roughly 3% of equity for a
//      shallow dip, scaling up to about 12% for a proper flush. Scaling
//      in harder as it gets cheaper is the whole point; equal tranches
//      waste the best prices.
//   3. Sell into strength. When a position has run a couple of percent in
//      six hours and is actually in profit, I trim a bit under half of it.
//      That banks something, refills the dip-buying cash, and means the
//      next selloff finds me with money to spend instead of a full bag.
//   4. Admit mistakes. A position down more than ~7% from its average cost
//      while still falling gets cut in half. Averaging down forever is
//      how a 72-hour contest turns into a drawdown-guardrail failure.
//   5. Never idle for long. Every 12 bars, if more than a third of the
//      account is still cash, some of it goes into the three strongest
//      symbols. And a clean 3-hour breakout earns a small add, so a
//      one-way melt-up doesn't leave the reserve stranded.
//
// Two timing details matter. Orders decided on bar k fill at bar k+1's
// open, so every signal here uses closes only — nothing peeks ahead. And
// the final window is 72 bars: in roughly the last six, new buys have
// almost no time to earn back the ~15 bps each way in fees and slippage,
// so late dip-buying stops and only trims and stops still fire.
//
// Everything is deterministic: no clock, no randomness, no environment.
// Same bars in, same orders out, which the double-run check requires.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// Fractions of equity unless noted. Tuned to be sensible rather than
// optimal: the dev window is one downtrend, and fitting it exactly would
// just memorise that week.
const SEED_FRACTION = 0.5; // deployed on the first tradable bar
const MAX_WEIGHT = 0.24; // stay a hair under the 25% cap
const DIP_DRAWDOWN = -0.02; // from the 12h high
const DIP_RETURN_3H = -0.012;
const DIP_BELOW_EMA = -0.018;
const TRANCHE_BASE = 0.03;
const TRANCHE_MAX = 0.12;
const TRANCHE_SLOPE = 2.2; // extra size per unit of extra dip depth
const RIP_RETURN_6H = 0.02;
const RIP_ABOVE_EMA = 0.024;
const TRIM_FRACTION = 0.45; // of the position, not of equity
const STOP_LOSS = -0.07; // vs average cost, while still falling
const BREAKOUT_3H = 0.015;
const BREAKOUT_ADD = 0.04;
const COOLDOWN_BARS = 3; // per symbol, separately for buys and sells
const LATE_BAR = 66; // of a 72-bar final window: stop opening new risk
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 500;

interface Track {
  closes: number[]; // normalised so the first close is 100
  raw0: number; // first raw close, the normalisation anchor
  ema: number;
  lastBuyBar: number;
  lastSellBar: number;
}

const tracks = new Map<string, Track>();
let tradableBars = 0; // bars since warm-up ended (the final window is 72)
let seeded = false;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], raw0: 0, ema: 0, lastBuyBar: -99, lastSellBar: -99 };
    tracks.set(symbol, t);
  }
  return t;
}

function ret(t: Track, bars: number): number {
  const n = t.closes.length;
  if (n <= bars) return 0;
  return t.closes[n - 1]! / t.closes[n - 1 - bars]! - 1;
}

await runBars({
  onBatch(state, batch) {
    // Fold this bar's closes into the history first; signals below read
    // the close we have just been handed, fills happen at the next open.
    for (const bar of batch.bars) {
      const t = track(bar.symbol);
      const close = Number(bar.c);
      if (!Number.isFinite(close) || close <= 0) continue;
      const first = t.closes.length === 0;
      if (first) t.raw0 = close;
      const norm = (close / t.raw0) * 100;
      t.closes.push(norm);
      // 12-bar EMA, seeded with the first close so early bars still have
      // a usable reference instead of a long NaN-ish warm-up of my own.
      t.ema = first ? norm : t.ema + (2 / 13) * (norm - t.ema);
    }
    if (state.warmingUp) return [];

    const barIndex = tradableBars++;
    const equity = Number(state.equity);
    const cash = Number(state.cash);
    if (!(equity > 0)) return [];
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    let committed = 0; // cash already promised to buys in this reply

    const positionValue = (symbol: string): number => {
      const pos = state.positions.get(symbol);
      return pos ? Number(state.value(symbol, pos.qty)) : 0;
    };

    const buy = (symbol: string, fractionOfEquity: number): boolean => {
      const room = MAX_WEIGHT * equity - positionValue(symbol);
      const amount = Math.floor(
        Math.min(fractionOfEquity * equity, room, cash - committed),
      );
      // Dust orders just pay fees; $20 on a $10k account is the floor.
      if (amount < Math.max(minNotional, 20_000_000)) return false;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(amount),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      committed += amount;
      track(symbol).lastBuyBar = barIndex;
      return true;
    };

    const sell = (symbol: string, fractionOfPosition: number): boolean => {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) return false;
      if (positionValue(symbol) < Math.max(minNotional, 20_000_000)) return false;
      const qty = (pos.qty * BigInt(Math.round(fractionOfPosition * 1000))) / 1000n;
      if (qty === 0n) return false;
      orders.push({
        side: 'sell',
        symbol,
        qty,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      track(symbol).lastSellBar = barIndex;
      return true;
    };

    const symbols = state.hello.symbols
      .map((s) => s.symbol)
      .filter((symbol) => state.close(symbol) !== null && track(symbol).closes.length > 0);

    // --- the seed: half in, evenly, on the first tradable bar ---------
    if (!seeded) {
      if (symbols.length === 0) return [];
      seeded = true;
      for (const symbol of symbols) buy(symbol, SEED_FRACTION / symbols.length);
      return orders;
    }

    const late = barIndex >= LATE_BAR;

    for (const symbol of symbols) {
      const t = track(symbol);
      const closes = t.closes;
      const last = closes[closes.length - 1]!;
      const high12 = Math.max(...closes.slice(-12));
      const drawdown = last / high12 - 1;
      const devEma = t.ema > 0 ? last / t.ema - 1 : 0;
      const ret3 = ret(t, 3);
      const ret6 = ret(t, 6);
      const value = positionValue(symbol);
      const pos = state.positions.get(symbol);
      // Average cost per unit vs the latest close, both in quote units:
      // value/cost is the position's gross return, no scales to fumble.
      const pnl = pos && pos.cost > 0n ? value / Number(pos.cost) - 1 : 0;

      // --- exits first: stops, then profit trims -----------------------
      if (value > 0 && barIndex - t.lastSellBar >= COOLDOWN_BARS) {
        if (pnl <= STOP_LOSS && ret6 < -0.03) {
          sell(symbol, 0.5);
          continue;
        }
        if ((ret6 >= RIP_RETURN_6H || devEma >= RIP_ABOVE_EMA) && pnl > 0.008) {
          sell(symbol, TRIM_FRACTION);
          continue;
        }
      }

      if (late) continue; // no new risk with <6 bars to earn fees back
      if (barIndex - t.lastBuyBar < COOLDOWN_BARS) continue;

      // --- dip tranches, sized by how deep the dip actually is --------
      if (drawdown <= DIP_DRAWDOWN || ret3 <= DIP_RETURN_3H || devEma <= DIP_BELOW_EMA) {
        const depth = Math.max(-drawdown, -ret3 * 0.8, -devEma);
        const tranche = Math.min(
          TRANCHE_MAX,
          TRANCHE_BASE + Math.max(0, depth - 0.015) * TRANCHE_SLOPE,
        );
        buy(symbol, tranche);
        continue;
      }

      // --- small breakout add, so a melt-up doesn't strand the reserve -
      if (
        ret3 >= BREAKOUT_3H &&
        devEma > 0 &&
        value < 0.16 * equity &&
        cash - committed > 0.25 * equity
      ) {
        buy(symbol, BREAKOUT_ADD);
      }
    }

    // --- never idle: sweep stale cash into relative strength -----------
    if (!late && barIndex > 0 && barIndex % 12 === 0 && cash - committed > 0.35 * equity) {
      const ranked = [...symbols].sort((a, b) => ret(track(b), 6) - ret(track(a), 6));
      for (const symbol of ranked.slice(0, 3)) {
        if (barIndex - track(symbol).lastBuyBar >= COOLDOWN_BARS) buy(symbol, 0.05);
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
