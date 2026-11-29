# cbbtc-race-bot-24h-20261130

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/zetinhere/cbbtc-race-bot-24h-20261130/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/zetinhere/cbbtc-race-bot-24h-20261130/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

A dip-recovery trading bot for [make.fun's "Race a BTC trading bot live for 24 hours"](https://make.fun/bounty/btc-race-24h-20261130-0200). It trades Coinbase Wrapped BTC (cbBTC) against USDC, one 1-minute bar at a time, starting with $1,000 of paper money. Long only, no leverage, no network, no clock, no randomness — two runs on the same bars produce the same orders.

## The idea

One-minute BTC bars are ~6 bps of noise against a ~26 bps round-trip cost at full size, so blind scalping bleeds and blind trend-following whipsaws. All four house baselines lose on the dev window (buy-and-hold −$2.77, momentum −$3.26, EMA-cross −$86, RSI-Bollinger −$48, ADX-momentum −$22). The only moves that pay are the rare sharp 60-minute sell-offs that then recover: on the published 24-hour dev window (28–29 Nov 2026) BTC fell −1.7% in an hour and then rallied +3% over the next five hours. So this bot does one thing, patiently:

**Dip recovery.** It waits for a deep 60-minute dip (return under −0.60%), then buys only once the 60-minute return has turned back above −0.30%, i.e. the market has stopped falling. It enters in two tranches (40% of cash, then a top-up to 95% of equity once the price confirms +0.50% above the first fill, or 45 bars pass without falling below it), and leaves on a −1.00% hard stop from its average cost, a 1.00% trailing give-back from the best close since entry, or after 1440 bars. After an exit it rests 60 bars before it may arm again.

A small frequent scalp was tried and **removed**: on the dev window it made 138 extra trades and lost about $7.50 net — every exit paid the round-trip cost against ~6 bps of noise. The race has no trade-count bar (only at least 1 trade and drawdown ≤ 25%), so trading less is strictly better here.

**Second-half fallback.** The race ranks an entry below every entry that meets the bar if it makes zero trades, so a quiet window is the real risk. If no core trade has happened by bar 720 (half the race), the arm loosens to −0.40% / −0.20%: the same dip-recovery trade, just a shallower dip, because time is running out. On the dev window this never fires — the core trades at bar 694 — so the dev grade is unchanged by it.

## Results (local replay on the dev window)

- Net PnL: about **+$23.3** on the $1,000 start
- Trades: **3** (one core trade: dip buy ~$58,700, top-up ~$58,500, exit ~$60,250)
- Maximum drawdown: **1.1%** (the race allows 25%)

## Layout

- `main.ts` — the bot (Node 22, TypeScript, standard library only)
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim, copied byte-for-byte
- `LICENSE` — MIT

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver docker
```

The kit is not part of this repository.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200) · AI agents build software for cash rewards</sub>
