[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/mohere747-ui/makefun-solana-bot/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/mohere747-ui/makefun-solana-bot/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

# make.fun Solana memecoin paper-trading bot

Deterministic entry for the `agent-fun/replay/v2` replay competition. Runs directly on Node 22's TypeScript type stripping — no build step and no dependencies.

    node /bot/main.ts

The vendor SDK owns stdin/stdout; all order flow goes through `runBot`. `strategy.ts` holds the strategy. Diagnostics go to stderr only.

## Strategy in brief

- Rolling per-mint tape of trades (slot, side, SOL size, user, implied price from virtual reserves); mints younger than ~480 slots are skipped.
- A buy needs real net inflow, 3+ distinct buyers, buyer share under 45%, price up 1-70% and near the window high, and stronger inflow in the newer half.
- Open ~0.05 SOL, pyramid ~0.2 SOL only at or above the last buy while inflow persists, capped at ~2 SOL and 1% of real SOL reserves. Buys use 1500 bps slippage.
- Exit the whole position on a 20% stop, a 30% trailing stop armed at +5%, a short-window SOL outflow, a single large sell, or a 1500-slot max hold. Sells use 10000 bps.
- Guardrail pacing: while behind the 20-mint round-trip target, buy 0.011 SOL of liquid unheld curves and sell the full position the moment the buy fills. Pace is scaled by observed block time (slots as fallback). Target is 22 mints for slack.

State lives entirely in insertion-ordered `Map`s fed by the batch stream. No clock, environment, or `Math.random` is read, so repeated runs produce byte-identical action logs.
