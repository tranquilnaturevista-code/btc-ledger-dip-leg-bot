# STRATEGY.md — Dip-Leg BTC Ledger bot

## The idea in one paragraph

One concentrated leg at a time. The bot buys 100% of total holdings in the
first asset that has dipped more than 1% below its own trailing 6-hour peak
**and** whose candle just closed up (the turn is confirmed), sells the whole
leg at +6% from entry or at −2% below it, and then waits 24 hours after a
stop-loss before hunting the next dip. If nothing has filled by the halfway
mark it buys 20% of the strongest asset so the entry always clears the
competition's one-trade bar.

## Why this shape

The practice window (1–4 Dec, 288 fifteen-minute candles) is a slow alt
rally against BTC — ETH +9.5%, SOL +7.1%, RAY +9.9% in BTC terms — with
shallow pullbacks and 15-minute noise that is slightly mean-reverting
(first-lag autocorrelation −0.12 to −0.16 for ETH/SOL). Three facts follow:

1. **Fast momentum loses.** The kit's momentum baseline (buy the up candle,
   sell the down candle) scores 0.621 on practice: 440 trades, 21% drawdown.
   At 15-minute scale the signal is noise and the 0.3% fee eats every leg.
2. **Buy-and-hold is the floor, not the ceiling.** Holding the three-asset
   basket scores 1.054; holding ETH alone scores 1.069. Both are pure
   direction bets with no exit if the final window reverses.
3. **Dips snap back.** After the basket's 48-candle return falls below −1%,
   the next 12 candles average +0.99% with 87% of them positive. Buying a
   confirmed dip and selling the recovery harvests that snap-back while the
   multi-day drift carries the leg up.

## The rules, exactly

- **Universe:** ETH, SOL, RAY quoted in BTC. One leg at a time, 100% of
  total holdings (E = BTC balance + positions at latest closes).
- **Entry:** an asset's close more than 1% below the highest close of its
  last 24 candles (6 h) **and** the candle closed up (close > open). The
  first asset whose line triggers it gets the leg.
- **Falling-knife guard:** no entry when the asset's 96-candle return is
  below −3%.
- **Exit:** sell 100% when the close is +6% above the entry fill price, or
  −2% below it. No trailing stop — at 15-minute noise a give-back trail fires
  on ordinary chop and was measured to cost more than it saves.
- **After a stop:** no new buys for 96 steps (24 h), so a grinding decline
  cannot stop the bot out leg after leg.
- **Fallback:** if no trade has filled by step 144 (halfway), buy 20% of the
  asset with the best 48-candle return. This only guarantees the one-trade
  bar in a flat window; it never fires on a trending window.

## The ledger mirror

The bot tracks its own BTC balance, positions and pending orders exactly the
way the house engine does, because every size it sends is checked against
that state. Two subtleties are mirrored exactly:

- A sell of 100% of total holdings can leave a dust remainder: the engine
  computes the quantity as floor(E × 10¹² / close), floored twice, which can
  fall a few 10⁻¹² units short of the position. The bot computes the same
  quantity, keeps the dust in its books, and never counts a dust remainder as
  holding a position.
- A buy of 100% is sized down when a dust remainder makes total holdings
  slightly larger than the BTC balance: the engine would reject it as
  insufficient_btc, so the bot sends the largest whole percent that fits.
- An order decided on a line fills at the open of that asset's next candle;
  a gap (no candle at the next step) rejects it and nothing changes.

## Results

Official kit grader (`node cli/makefun.mjs grade-local --kit . --bot . --driver process`)
on the frozen practice window (1–4 Dec, dataset `d39eb6ab…`):

| | |
|---|---|
| Score | **1.1047 BTC** (final BTC × (1 − worst drawdown)) |
| Final BTC | **1.1595** (from 1.0 start) |
| Worst drawdown | 4.73% |
| Trades | 5 (two RAY take-profit legs, +6.4% and +6.8%, then a final ETH leg held to the end) |
| Fees | 0.0196 BTC |
| Rejected orders | 0 |
| Determinism | L1 regrade reproduced byte for byte |

For comparison on the same window: buy-and-hold BTC scores 1.0000 (but is
ineligible — no trade), the three-asset basket buy-and-hold scores 1.0544,
ETH buy-and-hold scores 1.0689, and the kit momentum baseline scores 0.6209.

Robustness was checked on synthetic regimes built from the same candles
(ratio-mirrored downtrend, zero-drift shuffled paths, a down-then-up split,
and split halves): the bot scores 0.88 in a steady −9% downtrend, 0.98–0.99
in flat windows (eligible via the fallback trade), and 1.08 in a
down-then-up window. No regime leaves it unable to trade, and no order is
ever rejected.

## What it does not do

- No shorting (the harness is long-only), no leverage, no martingale: one
  leg, one size, fixed thresholds.
- No fitted per-candle parameters: the four numbers (1% dip, +6% take, −2%
  stop, 24 h cooldown) were chosen on the practice window and then kept
  fixed across all stress regimes; neighbouring values score within a few
  tenths of a percent of each other, so the result does not hinge on any
  single threshold.
- No randomness, no clock, no environment, no files, no network: two runs on
  the same candles send the same answers.
