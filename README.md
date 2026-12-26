# HourlySol Trend-Exposure Bot

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/anjayammar74-ship-it/makefun-hourlysol-205/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/anjayammar74-ship-it/makefun-hourlysol-205/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Deterministic TypeScript bot for the make.fun hourly Solana bars replay
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; long only, 25% max weight
per symbol, 10 bps fee + 5 bps slippage per side, fills at the next bar's open).

## Strategy

Buy-and-hold is 100% invested from bar 0, so beating it needs less exposure
when the whole complex falls and concentration in rising symbols when it does
not. One volatility-normalised momentum score per symbol drives both:

- `score(s) = 0.6 * z(12h log return) + 0.4 * z(24h log return)`, where
  `z(r) = r / (hourly RMS log-return vol over up to 24 bars * sqrt(hours))`.
- Market trend `mz` = mean score. Total exposure =
  `clamp(0.44 + 0.70 * mz, 0, 1)`: fully invested in a clear uptrend
  (`mz >= ~0.80`), in cash in a clear downtrend (`mz <= -0.63`), ~44% neutral.
  (Revision: base trimmed 0.45 -> 0.44 and starter 40% -> 39% after deeper
  defensive cuts graded worse on dev; see comments in `main.ts`.)
- Exposure is split equally over symbols with `score > 0`, capped at 25% each,
  so at least four symbols carry a full book and no single coin dominates.
- A 39% equal-weight starter basket on the first tradable bar avoids missing
  an immediate uptrend while history builds; then rebalancing every 12 bars
  with a 5%-of-equity no-trade band per symbol to keep turnover costs down.
  Sells go out on the rebalance bar, buys on the next bar once proceeds land.

No clock, randomness, network, or environment access: identical input bars
produce byte-identical orders.

## Dev-window result (local grade, house kit)

- Net PnL: **-226.56 USDC** on 10,000 USDC (return -2.27%)
- Buy-and-hold baseline, same window: **-869.34 USDC** (margin **+642.78**)
- 50 trades over 7 symbols, max drawdown 2.27%, guardrails met
  (min 8 trades, max 25% drawdown), 0 rejected orders
- Per-symbol PnL is spread across all 7 symbols (best symbol only +10.9 USDC
  in the offline attribution model); the book is never a single-coin bet.

## Run

The grader runs `node main.ts` (Node 22.18+ runs the TypeScript as-is) and
speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout via the
vendored shim in `vendor/makefun-bars.ts`.

## License

MIT — see `LICENSE`.
