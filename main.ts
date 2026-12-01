// Original deterministic BTC bot for agent-fun/bars-replay/v1 (make.fun btc-race-24h).
// Strategy: short-horizon momentum breakout on 1-minute closes with a volatility gate,
// a trailing stop, take-profit / stop-loss on cost basis, a cooldown after every exit,
// and an equity-drawdown halt. Long only, at most one position, no randomness, no clock:
// every decision is a pure function of the bars and account the harness sends, so two
// executions on the same data produce byte-identical replies.
//
// Entry (flat, cooldown over, drawdown below the halt): fast EMA above slow EMA, close
// above the slow EMA, 30-bar momentum above +40 bps, and recent 1-bar volatility inside
// a sane band (dead-flat bars carry no edge; chaotic bars cost more than they pay).
// Exit (holding): trailing stop 120 bps under the best close since entry, stop-loss at
// -120 bps on cost, take-profit at +300 bps on cost, or a 600-bar time stop. The first
// graded version traded 52 times with tight 45/50 bps stops and lost 47.75 USDC to
// whipsaw plus fees on this window; these wider bands trade rarely and ride trends.
// Size is 70% of cash; max_slippage_bps 40 on every order.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_SPAN = 10;
const SLOW_SPAN = 30;
const MOM_BARS = 30;
const MOM_MIN_BPS = 40;
const VOL_BARS = 30;
const VOL_MIN_BPS = 1;
const VOL_MAX_BPS = 40;
const TRAIL_BPS = 120;
const STOP_BPS = 120;
const TAKE_BPS = 300;
const MAX_HOLD_BARS = 600;
const COOLDOWN_BARS = 15;
const HALT_DD_BPS = 1200; // stop opening new positions at 12% equity drawdown
const SIZE_BPS = 7000; // spend 70% of cash per entry
const MAX_SLIPPAGE_BPS = 40;

const closes: number[] = [];
let fastEma: number | null = null;
let slowEma: number | null = null;
let prevFastAboveSlow: boolean | null = null;
let peakEquity: bigint = 0n;
let peakCloseSinceEntry = 0;
let barsHeld = 0;
let cooldown = 0;

function emaStep(prev: number | null, span: number, value: number, seen: number): number | null {
  if (prev !== null) return prev + (2 / (span + 1)) * (value - prev);
  if (seen < span) return null;
  let sum = 0;
  for (let i = closes.length - span; i < closes.length; i++) sum += closes[i]!;
  return sum / span;
}

function meanAbsReturnBps(bars: number): number {
  if (closes.length <= bars) return 0;
  let sum = 0;
  for (let i = closes.length - bars; i < closes.length; i++) {
    const prev = closes[i - 1]!;
    if (prev > 0) sum += Math.abs(closes[i]! / prev - 1) * 10000;
  }
  return sum / bars;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    fastEma = emaStep(fastEma, FAST_SPAN, close, closes.length);
    slowEma = emaStep(slowEma, SLOW_SPAN, close, closes.length);
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (cooldown > 0) cooldown--;

    const held = state.positions.get(SYMBOL);
    const orders: (BuyInput | SellInput)[] = [];

    if (held !== undefined && held.qty > 0n) {
      barsHeld++;
      if (close > peakCloseSinceEntry) peakCloseSinceEntry = close;
      const value = state.value(SYMBOL, held.qty);
      const pnlBps = held.cost > 0n ? Number(((value - held.cost) * 10000n) / held.cost) : 0;
      const trailHit = peakCloseSinceEntry > 0 && close < peakCloseSinceEntry * (1 - TRAIL_BPS / 10000);
      if (trailHit || pnlBps <= -STOP_BPS || pnlBps >= TAKE_BPS || barsHeld >= MAX_HOLD_BARS) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cooldown = COOLDOWN_BARS;
        barsHeld = 0;
        peakCloseSinceEntry = 0;
      }
    } else {
      barsHeld = 0;
      const ddBps = peakEquity > 0n ? Number(((peakEquity - state.equity) * 10000n) / peakEquity) : 0;
      const vol = meanAbsReturnBps(VOL_BARS);
      const momOk =
        closes.length > MOM_BARS && closes[closes.length - 1 - MOM_BARS]! > 0
          ? (close / closes[closes.length - 1 - MOM_BARS]! - 1) * 10000 > MOM_MIN_BPS
          : false;
      const trendOk = fastEma !== null && slowEma !== null && fastEma > slowEma && close > slowEma;
      if (
        cooldown === 0 &&
        ddBps < HALT_DD_BPS &&
        trendOk &&
        momOk &&
        vol >= VOL_MIN_BPS &&
        vol <= VOL_MAX_BPS &&
        !state.warmingUp
      ) {
        const spend = (state.cash * BigInt(SIZE_BPS)) / 10000n;
        const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
        if (spend >= minNotional && spend > 0n) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
          peakCloseSinceEntry = close;
        }
      }
    }

    prevFastAboveSlow = fastEma !== null && slowEma !== null ? fastEma > slowEma : prevFastAboveSlow;
    return orders;
  },
});
