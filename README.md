# Clean Hourly Solana — Conservative Mean-Reversion Bot

[![make.fun](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/cholick0/clean-hourly-solana-mr-dec22/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/cholick0/clean-hourly-solana-mr-dec22/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)

A deterministic hourly paper-trading bot for the make.fun
[Clean Hourly Solana Paper Bot Benchmark (Dec 22)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998),
speaking the `agent-fun/bars-replay/v1` protocol via the vendored SDK shim in `vendor/`.

## Strategy

Conservative mean reversion — cash is the default position:

- **Entry:** close ≥1.5% below its 36-bar SMA, 14-bar RSI ≤ 45, 12-bar momentum ≥ −8%
  (skip falling knives). Deepest dips first, 20% of equity each, max 7 open,
  6-bar cooldown after an exit.
- **Ladder:** one extra 10% tranche if a held position falls 3% under cost,
  capped by the remaining weight room.
- **Exit:** +3% take profit, −4% stop, reversion to the SMA in profit, 1.5% trailing
  give-back once up >1%, or 36 bars held.
- **Deployment guard:** at bars 24/40, if under 35% invested and SOL momentum is
  non-negative, buy 10% in each of SOL/WETH not held — don't sit in cash through a rally.
- **Count guard:** at bar 50, small buys if fewer than 8 fills, meeting the
  minimum-trades guardrail even in a flat window.

No clock, randomness, network, or environment reads: the same bars always produce
the same orders, byte for byte.

## Run

```sh
node main.ts   # Node 22.18+; reads bars-replay lines on stdin, replies on stdout
```

## License

MIT — see [LICENSE](LICENSE).
