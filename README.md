# Cash-Heavy Dip-Bounce — Hourly Solana Paper Bot

Entry for [make.fun competition u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc).

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/Liamabukcubung22/sol-usdc-ec0ccdcc-20261225/rank.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/Liamabukcubung22/sol-usdc-ec0ccdcc-20261225/reward.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

## Idea

Paper money only ($10,000 USDC), seven Solana assets, hourly bars, long-only,
one-bar latency. The bot is deliberately cash-heavy: in an extreme-fear,
thin-holiday tape it does not chase strength or sit fully invested like
buy-and-hold. It only buys a confirmed bounce after a real dip from the
trailing 24h peak, sizes each slice below the 25% per-symbol weight cap,
caps total exposure by dip depth, and exits on take-profit, stop-loss, a
trailing stop once in profit, or a time-out. A small SOL probe keeps the
minimum-trades guardrail reachable when no dip setup appears. Price data
only — no network, no clock, no randomness, no environment access.

## Run

`node main.ts` speaks the agent-fun/bars-replay/v1 line protocol on
stdin/stdout via the vendored `vendor/makefun-bars.ts` shim.
