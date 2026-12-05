// BTC Ledger bot: slow EMA-regime trend follower on ETH, SOL and RAY quoted in BTC.
//
// Idea: 15-minute alt/BTC ratios are noisy, and every round trip costs 0.6% in fees, so the bot
// trades rarely and only with a slow trend behind it. Per asset it tracks a fast EMA (24 candles,
// 6h) and a slow EMA (120 candles, 30h) of the log close, plus the 8-candle (2h) log return.
//   - Enter: fast EMA above slow EMA, 2h return above +0.5%, no order still awaiting its fill,
//     and at least 10% of equity held as BTC. Buys 30% of total holdings. No entries before step
//     120 (slow EMA warm-up) or from step 286 on (an order that late cannot fill usefully).
//   - Exit: the whole position (sell 100%) as soon as the fast EMA falls back below the slow EMA.
//   - Otherwise hold. No randomness, no network, no clock: every decision is a pure function of
//     the candle lines seen so far, so two runs decide identically.
//
// The bot also mirrors the replay's ledger in exact integer (BigInt) arithmetic so it knows its
// own BTC balance, positions and pending fills: a buy is only sent when no order is still pending
// anywhere, which is exactly when its mirror is in step with the engine and the engine cannot
// reject the buy for insufficient BTC. Fills are settled from the asset's next line: an order
// fills at that line's open only when it closes exactly one step after the decision line.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON object per line in, one decision line out.
//   In:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//   Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}, N in 20..100.
// The grader runs `node /bot/main.ts` with this directory mounted at /bot (Node 22.23.4).

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;

const FAST_N = 24; // fast EMA length, in candles
const SLOW_N = 120; // slow EMA length, in candles
const MOM_N = 8; // momentum lookback, in candles
const MOM_THR = 0.005; // 2h log return must beat +0.5% to enter
const BUY_PCT = 30; // percent of total holdings per entry
const SELL_PCT = 100; // exits always close the whole position
const MIN_STEP = 120; // no entries before the slow EMA has warmed up
const NO_BUY_AFTER_STEP = 286; // no entries that cannot fill usefully (window is 288 steps)
const MIN_CASH_FRAC_NUM = 10n; // keep at least 10% of equity as BTC when entering
const MIN_CASH_FRAC_DEN = 100n;

const HOLD = { action: 'hold' } as const;

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

type Side = 'buy' | 'sell';

interface Pending {
  side: Side;
  t: number;
  amount: bigint; // buy: pBTC to spend; sell: quantity (1e-12 units) to sell
}

interface AssetState {
  fast: number | null; // fast EMA of log close
  slow: number | null; // slow EMA of log close
  closes: number[]; // log closes, oldest first
  held: boolean; // a position is held (settled fills only)
  pending: Pending | null; // the order decided on this asset's last line, if any
}

const assets = new Map<string, AssetState>();
let firstT: number | null = null;
let btc = START_PBTC;
const qty = new Map<string, bigint>();
const latest = new Map<string, bigint>();

function assetState(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { fast: null, slow: null, closes: [], held: false, pending: null };
    assets.set(asset, s);
  }
  return s;
}

/** Total holdings: BTC balance plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const [a, q] of qty) {
    if (q > 0n) e += value(q, latest.get(a)!);
  }
  return e;
}

/**
 * Settle this asset's pending order against the line just read: it filled at this line's open
 * when the line closes exactly one step after the decision line, and was rejected (no candle at
 * the next step) when the line closes later. Amounts mirror the engine exactly, so the mirror
 * stays in step whenever no order is pending anywhere.
 */
function settle(asset: string, t: number, open: bigint): void {
  const s = assetState(asset);
  const p = s.pending;
  if (p === null) return;
  s.pending = null;
  if (t !== p.t + STEP_MS) return; // rejected: no candle at the next step; nothing changed
  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * PBTC) / open;
    if (q === 0n) return; // rejected at the fill: no BTC taken, still holding nothing
    btc -= p.amount;
    qty.set(asset, (qty.get(asset) ?? 0n) + q);
    s.held = true;
  } else {
    const gross = value(p.amount, open);
    btc += afterFee(gross);
    qty.set(asset, (qty.get(asset) ?? 0n) - p.amount);
    s.held = false;
  }
}

/** The decision for one candle line. An unreadable line is answered hold. */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  const openBig = BigInt(open);
  const closeBig = BigInt(close);
  if (firstT === null) firstT = tNum;
  const step = Math.round((tNum - firstT) / STEP_MS);
  const s = assetState(asset);
  settle(asset, tNum, openBig);
  latest.set(asset, closeBig);

  // EMAs of the log close, seeded on the first close seen.
  const lc = Math.log(Number(closeBig));
  const kf = 2 / (FAST_N + 1);
  const ks = 2 / (SLOW_N + 1);
  s.fast = s.fast === null ? lc : lc * kf + s.fast * (1 - kf);
  s.slow = s.slow === null ? lc : lc * ks + s.slow * (1 - ks);
  const momentum =
    s.closes.length >= MOM_N ? lc - s.closes[s.closes.length - MOM_N] : Number.NEGATIVE_INFINITY;
  s.closes.push(lc);

  // Exit: the trend has turned, close the whole position.
  if (s.held) {
    if (s.fast < s.slow) {
      const held = qty.get(asset) ?? 0n;
      if (held > 0n) {
        s.pending = { side: 'sell', t: tNum, amount: held };
        return { action: 'sell', pct: SELL_PCT };
      }
    }
    return HOLD;
  }
  if (s.pending !== null) return HOLD; // an order is still awaiting its fill

  // Enter: slow uptrend with fresh momentum, late enough for the slow EMA, early enough to
  // fill, no order pending anywhere (so the mirror is exact and the buy cannot be rejected),
  // and enough BTC left after the buy.
  if (step < MIN_STEP || step >= NO_BUY_AFTER_STEP) return HOLD;
  for (const other of assets.values()) if (other.pending !== null) return HOLD;
  if (!(s.fast > s.slow) || !(momentum > MOM_THR)) return HOLD;
  const e = equity();
  if (btc * MIN_CASH_FRAC_DEN < e * MIN_CASH_FRAC_NUM) return HOLD;
  s.pending = { side: 'buy', t: tNum, amount: (e * BigInt(BUY_PCT)) / 100n };
  return { action: 'buy', pct: BUY_PCT };
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
