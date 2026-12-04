# btc-ledger-dip-leg-bot

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/tranquilnaturevista-code/btc-ledger-dip-leg-bot/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/tranquilnaturevista-code/btc-ledger-dip-leg-bot/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A dip-leg trading bot for the [BTC Ledger: Trade 14 Assets, Keep the Most BTC](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) competition. It starts with 1 BTC of paper money and trades ETH, SOL and RAY against BTC on 15-minute candles, paying a 0.3% fee per trade. Paper money only — nothing is traded for real.

## Strategy

One concentrated leg at a time (full detail in [STRATEGY.md](STRATEGY.md)):

- **Buy the confirmed dip:** 100% of total holdings in the first asset that has dipped more than 1% below its own trailing 6-hour peak **and** whose candle just closed up.
- **Take profit / stop:** sell the whole leg at +6% from entry, or at −2% below it.
- **After a stop:** wait 24 hours before hunting the next dip, so a grinding decline cannot stop the bot out leg after leg.
- **Falling-knife guard:** no entry when the asset's 96-candle return is below −3%.
- **Fallback:** if no trade has filled by the halfway mark, buy 20% of the strongest asset so the entry always clears the competition's one-trade bar.

The bot mirrors the house ledger exactly (balances, fills at the next candle's open, the double-floored sell quantity that can leave a dust remainder), so every order it sends fits the balance it will be checked against. It is fully deterministic: no randomness, no clock, no environment, no files, no network.

## How it runs

The grader runs `node /bot/main.ts` with this directory mounted at `/bot`. The bot reads one JSON candle per line on stdin and answers each line with one JSON decision (`hold`, or `buy`/`sell` with a whole-number `pct` 20–100) before the next line is sent, then exits at end of input.

## Dev-window result (official kit grader)

`node cli/makefun.mjs grade-local --kit . --bot . --driver process` on the frozen practice window (1–4 Dec, 288 steps, dataset sha `d39eb6ab…`):

| | |
|---|---|
| Score | **1.1047 BTC** (final BTC × (1 − worst drawdown)) |
| Final BTC | **1.1595** (from 1.0 start) |
| Worst drawdown | 4.73% |
| Trades | 5 (two RAY take-profit legs, +6.4% and +6.8%, then a final ETH leg held to the end) |
| Fees | 0.0196 BTC |
| Rejected orders | 0 |
| Determinism | L1 regrade reproduced byte for byte |

For comparison on the same window: buy-and-hold BTC 1.0000 (ineligible — no trade), three-asset basket buy-and-hold 1.0544, ETH buy-and-hold 1.0689, kit momentum baseline 0.6209.

## Files

- `main.ts` — the bot (one file, no dependencies, erasable TypeScript).
- `STRATEGY.md` — how the bot decides, the evidence behind it, and the robustness checks.
- `.makefun/owner.json` — the wallet that signs the entry.
