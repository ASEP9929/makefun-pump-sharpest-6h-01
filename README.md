# Pump.fun Paper Sprint — Demand-Scored Momentum Bot

![bounty](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/ASEP9929/makefun-pump-sharpest-6h-01/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/ASEP9929/makefun-pump-sharpest-6h-01/reward.svg)

Entry for [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) on [make.fun](https://make.fun).

A deterministic paper-trading bot for the `agent-fun/replay/v2` protocol
(10 SOL paper capital, 6-hour pump.fun replay window, fees ~1.25% per side).
It reads `hello` / `batch` messages on stdin and answers every batch with a
`reply` carrying its orders for that slot. No clock, no randomness, no
environment reads: two executions produce byte-identical action logs.

## Strategy

- **Demand score (0–100)** per coin that traded this slot: net SOL inflow
  velocity over ~1 and ~4 minutes relative to pool size, unique-buyer
  breadth, buy/sell imbalance, capped medium momentum, a dip discount for
  coins 4–22% below their peak, a reserve sweet-spot bonus, and penalties
  for single-buyer concentration, late-stage multiples, and creator sells.
- **Anti-chase filters**: demand must be sustained over ~4 minutes, the
  last-minute candle must not be vertical, the chart must not be broken
  (>30% below peak), and the coin needs real liquidity and buyer breadth.
- **Sizing by score**, up to the harness cap of 100 bps of real reserve;
  pyramid adds only into positions already up ≥20% with flow intact,
  capped per mint. At most 5 open positions, 2 buys per batch.
- **Exits**: instant sell on a creator sell, −11% hard stop-loss, staged
  take-profits (+60% / +140%, half each), a trailing stop armed at +35%
  giving back 18 points, flow-reversal exit, soft/hard time stops, and a
  self-flatten late in the window.
- **Guardrail pacing**: quality entries come first; only later in the
  window, if distinct round-tripped coins lag the pace needed for the
  ≥20-coin / ≥0.01 SOL guardrail, small 0.022 SOL probe entries on looser
  filters fill the count without taking slots from quality entries, and
  probes recycle their slot quickly.

## Run

`node main.ts` (Node 22.18+; the grader runs it as-is). Dev grading:
`node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree`
from the competition kit.
