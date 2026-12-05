# Strategy

A slow EMA-regime trend follower on ETH, SOL and RAY, each quoted in BTC on 15-minute
candles. The bot starts with 1 BTC of paper money and trades one asset at a time per signal.

## Signals

Per asset it keeps, on the log close:

- a fast EMA of 24 candles (6 hours) and a slow EMA of 120 candles (30 hours);
- the 8-candle (2 hour) log return as momentum.

**Enter** — buy 30% of total holdings when all of these hold:

1. fast EMA above slow EMA (the slow trend is up);
2. the 2-hour log return above +0.5% (the move is fresh, not a stale cross);
3. step ≥ 120, so the slow EMA has warmed up, and step < 286, so the order can still fill
   usefully (the window is 288 steps);
4. no order is still awaiting its fill on any asset, and at least 10% of total holdings is
   held as BTC (so the buy cannot be rejected for insufficient BTC).

**Exit** — sell 100% (the whole position) as soon as the fast EMA falls back below the slow
EMA. Otherwise hold. There is no pyramiding, no trailing stop and no re-entry while a
position is open.

## Why this shape

- 15-minute alt/BTC ratios are noisy and every round trip costs 0.6% in fees, so the bot
  trades rarely: on the practice window (2026-12-01–04) it makes 7 trades in 288 steps.
  The house momentum baseline makes 440 and loses 23% of the starting BTC to fees alone.
- The score is final BTC × (1 − worst drawdown), so drawdown protection matters as much as
  upside. A slow regime filter stays out of downtrends: on the practice window time-reversed
  (a ~8% down-move for all three assets) the same rules finish at 0.998 BTC with a 0.26%
  worst drawdown, against 0.925 BTC / 9.1% for buy-and-hold.
- Sizing is capped at 30% of holdings per asset and at most one position per asset, so total
  exposure never exceeds ~90% and at least 10% stays in BTC.

## Bookkeeping

The bot mirrors the replay ledger in exact integer (BigInt) arithmetic — BTC balance,
quantities, latest closes and pending fills — so it knows its own total holdings and can
check the cash guard exactly. A pending order settles from the asset's next line: it fills
at that line's open only when the line closes exactly one step after the decision line;
otherwise it was rejected and nothing changes. Buys are sent only when no order is pending
anywhere, which is exactly when the mirror is in step with the engine.

## Practice-window results (offline replica of the house engine, verified to reproduce the
## house momentum baseline's graded score exactly)

| scenario | score (BTC) | final (BTC) | worst drawdown | trades |
| --- | --- | --- | --- | --- |
| practice window 2026-12-01–04 | 1.0354 | 1.0545 | 1.81% | 7 |
| practice window time-reversed | 0.9955 | 0.9980 | 0.26% | 1 |
| first half only | 0.9886 | 0.9963 | 0.77% | 2 |
| second half only | 0.9863 | 1.0041 | 1.77% | 3 |

## Determinism

No randomness, no network, no clock. Every decision is a pure function of the candle lines
seen so far, so two runs on the same candles decide identically.
