// Hourly Solana trend-exposure bot (agent-fun/bars-replay/v1, deterministic).
//
// Idea: buy-and-hold is 100% invested in all 7 symbols from bar 0, so beating it
// needs (a) less exposure when the whole complex is falling and (b) concentration
// in the symbols that are actually rising when it is not. This bot does both with
// one volatility-normalised momentum score per symbol:
//
//   score(s) = 0.6 * z(12h log return) + 0.4 * z(24h log return),
//   z(r)     = r / (hourly RMS log-return vol over <=24 bars * sqrt(hours))
//
// Market trend mz = mean score. Total exposure = clamp(0.44 + 0.70*mz, 0, 1):
// a clearly rising complex (mz >= ~0.80) is fully invested, a clearly falling one
// (mz <= -0.63) sits in cash, neutral holds ~44%. Exposure is split equally over
// the symbols with score > 0, capped at the harness max weight (25%) each, so at
// least four symbols carry a full book and no single coin dominates the PnL.
//
// Cadence: a 39% equal-weight starter basket on the first tradable bar (so an
// immediate uptrend is not missed while history builds, and the 8-trade minimum
// is nearly met at once), then a rebalance every 12 bars. A 5%-of-equity
// no-trade band per symbol keeps turnover (15 bps fee+slippage per side) down.
// Sells go out on the rebalance bar; buys follow on the next bar once the sell
// proceeds are in cash (same-reply sells never fund buys in this harness).
// No clock, no randomness, no network: identical input, identical orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// Revision (loop 205): starter basket trimmed 40% -> 39%. Deeper cuts
// graded worse on dev (32% starter + 0.38 base: -322.68; 37% + 0.42:
// -238.44; original -230.31 USDC), so the defensive step is kept to a
// token trim: the blind equal-weight starter is the least-informed
// position in the book, but cutting it hard also cuts the early winners
// the first rebalance then has to chase back through the no-trade band.
const STARTER_EXPOSURE = 0.39;
const REBALANCE_EVERY = 12;
const BAND = 0.05; // fraction of equity; smaller target changes are ignored
// Revision (loop 205): neutral-trend base exposure trimmed 0.45 -> 0.44.
// Deeper cuts graded worse on dev (0.38: -322.68 with 32% starter;
// 0.42: -238.44 with 37% starter; original -230.31 USDC), so only a
// token defensive trim is kept: full investment needs mz >= ~0.80,
// cash-out at mz <= -0.63. Deterministic, per-symbol 25% cap and
// min-trade guardrail unchanged.
const BASE_EXPOSURE = 0.44;
const TREND_SLOPE = 0.7;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1000;

/** Close history (float USDC price) per symbol, one entry per batch seen. */
const history = new Map<string, (number | null)[]>();
let started = false;
let nextRebalanceSeq = -1;
let pendingBuys: Map<string, number> | null = null; // symbol -> target weight
let filledTrades = 0;

function price(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function score(symbol: string): number | null {
  const h = history.get(symbol);
  if (!h || h.length < 7) return null;
  const now = h[h.length - 1];
  if (now === null || now === undefined || now <= 0) return null;
  // Hourly RMS volatility from the last up-to-24 log returns.
  let ss = 0;
  let n = 0;
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
    const a = h[i - 1];
    const b = h[i];
    if (a !== null && b !== null && a !== undefined && b !== undefined && a > 0 && b > 0) {
      const r = Math.log(b / a);
      ss += r * r;
      n++;
    }
  }
  const vol = n > 0 ? Math.sqrt(ss / n) : 0.01;
  let total = 0;
  let weight = 0;
  for (const [hours, w] of [[12, 0.6], [24, 0.4]] as const) {
    const then = h[h.length - 1 - hours];
    if (then !== null && then !== undefined && then > 0) {
      total += w * (Math.log(now / then) / (vol * Math.sqrt(hours) + 1e-12));
      weight += w;
    }
  }
  return weight > 0 ? total / weight : null;
}

/** Target weights (fraction of equity) from current scores; empty map = all cash. */
function targetWeights(state: BarsState): Map<string, number> {
  const scores = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) {
    const s = score(symbol);
    if (s !== null) scores.set(symbol, s);
  }
  const target = new Map<string, number>();
  if (scores.size < 4) return target;
  const mz = [...scores.values()].reduce((a, b) => a + b, 0) / scores.size;
  const exposure = Math.max(0, Math.min(1, BASE_EXPOSURE + TREND_SLOPE * mz));
  const rising = [...scores.entries()].filter(([, s]) => s > 0).map(([s]) => s);
  if (exposure <= 0 || rising.length === 0) return target;
  const cap = state.hello.caps.max_weight_bps / 10_000;
  const each = Math.min(cap, exposure / rising.length);
  for (const s of rising) target.set(s, each);
  return target;
}

function currentWeights(state: BarsState): Map<string, number> {
  const w = new Map<string, number>();
  const equity = Number(state.equity);
  if (equity <= 0) return w;
  for (const [symbol, p] of state.positions) {
    w.set(symbol, Number(state.value(symbol, p.qty)) / equity);
  }
  return w;
}

/** Buy orders bringing held weights up to `target`, spending at most the cash on hand. */
function buysToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  let cash = Number(state.cash);
  const cur = currentWeights(state);
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
  for (const [symbol, tw] of [...target.entries()].sort()) {
    const need = Math.floor((tw - (cur.get(symbol) ?? 0)) * equity);
    const room = Number(state.weightRoom(symbol));
    const spend = Math.min(need, room, Math.floor(cash));
    if (spend >= minNotional && price(state, symbol) !== null) {
      orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(spend), max_slippage_bps: BUY_SLIPPAGE_BPS });
      cash -= spend;
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const h = history.get(symbol) ?? [];
      h.push(price(state, symbol));
      history.set(symbol, h);
    }
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];

    // Buys deferred from last bar's sells: proceeds are in cash now.
    if (pendingBuys !== null) {
      const target = pendingBuys;
      pendingBuys = null;
      return buysToward(state, target);
    }

    if (!started) {
      started = true;
      nextRebalanceSeq = batch.seq + REBALANCE_EVERY;
      // With enough warm-up history, go straight to the scored target.
      const target = targetWeights(state);
      if (target.size > 0) return buysToward(state, target);
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => price(state, s) !== null);
      if (priced.length === 0) return [];
      const starter = new Map(priced.map((s) => [s, STARTER_EXPOSURE / priced.length]));
      return buysToward(state, starter);
    }

    if (batch.seq < nextRebalanceSeq) return [];
    nextRebalanceSeq = batch.seq + REBALANCE_EVERY;

    const target = targetWeights(state);
    const cur = currentWeights(state);
    // Force a full rebalance late enough that the 8-trade minimum is safe.
    const band = filledTrades < 8 && batch.seq >= 36 ? 0 : BAND;
    const symbols = new Set([...target.keys(), ...cur.keys()]);
    let maxDiff = 0;
    for (const s of symbols) maxDiff = Math.max(maxDiff, Math.abs((target.get(s) ?? 0) - (cur.get(s) ?? 0)));
    if (maxDiff < band) return [];

    // Sell down anything above target (beyond the band); defer buys one bar.
    const equity = Number(state.equity);
    const sells: OrderInput[] = [];
    for (const [symbol, p] of [...state.positions.entries()].sort()) {
      const cw = cur.get(symbol) ?? 0;
      const tw = target.get(symbol) ?? 0;
      if (cw - tw > band && cw > 0) {
        const frac = Math.min(1, (cw - tw) / cw);
        const qty = frac >= 0.999 ? p.qty : BigInt(Math.floor(Number(p.qty) * frac));
        if (qty > 0n && Number(state.value(symbol, qty)) >= Number(BigInt(state.hello.fees.min_notional_quote_units))) {
          sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
    }
    void equity;
    if (sells.length > 0) {
      pendingBuys = target;
      return sells;
    }
    return buysToward(state, target);
  },
});
