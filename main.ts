// BTC Ledger bot: slow EMA-regime trend follower on ETH, SOL and RAY quoted in BTC.
//
// The bot trades 15-minute alt/BTC ratios with a slow trend behind every entry, because the
// ratios are noisy and each round trip costs 0.6% in fees. Per asset it follows a fast EMA
// (24 candles, 6h) and a slow EMA (120 candles, 30h) of the log close, plus the 8-candle
// (2h) log return as a freshness check:
//   - Enter: buy 30% of total holdings when the fast EMA is above the slow EMA and the 2h
//     return beats +0.5%, once the slow EMA has warmed up (step >= 120) and while the order
//     can still fill usefully (step < 286 of the 288-step window), with no order awaiting a
//     fill anywhere and at least 10% of holdings kept as BTC.
//   - Exit: sell 100% (the whole position) the moment the fast EMA falls back below the slow
//     EMA. Otherwise hold. No pyramiding, no trailing stop.
// On the practice window this makes 7 trades in 288 steps; the house momentum baseline makes
// 440 and loses 23% of the starting BTC to fees alone.
//
// Exactness: a LedgerMirror replays the engine's integer arithmetic (BigInt pBTC) for the BTC
// balance, the quantities held and the pending fills, so the bot knows its own total holdings
// and the cash guard is exact. An order fills at the open of the asset's next candle only
// when that candle closes exactly one step after the decision line; otherwise it was rejected
// and nothing changes. Buys go out only when nothing is pending anywhere, which is exactly
// when the mirror is in step with the engine, so the engine cannot reject a buy.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON object per line in, one decision line out.
//   In:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//   Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}, N in 20..100.
// Run as `node main.ts` (Node 22); reads stdin to EOF, then exits. Deterministic: no
// randomness, no network, no clock — every decision is a pure function of the lines seen.

// ---- tunables (chosen on the practice window, checked against a time-reversed copy) ----
const STEP_MS = 15 * 60_000;
const FAST_LEN = 24; // fast EMA, candles
const SLOW_LEN = 120; // slow EMA, candles
const MOM_LEN = 8; // momentum lookback, candles
const MOM_MIN = 0.005; // 2h log return must beat +0.5% to enter
const BUY_PCT = 30; // percent of total holdings per entry
const WARMUP_STEPS = 120; // no entries before the slow EMA has warmed up
const LAST_BUY_STEP = 285; // no entries from step 286 on (window is 288 steps)
const MIN_CASH_PCT = 10; // keep at least this % of holdings as BTC when entering

// ---- exact integer ledger (pBTC = 1e-12 BTC, quantities in 1e-12 units) ----
const SCALE = 10n ** 12n;
const START_BTC = 1_000_000_000_000n;
const FEE_KEPT = 9970n; // 0.3% fee: the fill keeps 9970/10000
const FEE_DEN = 10000n;

const valOf = (qty: bigint, price: bigint): bigint => (qty * price) / SCALE;
const keptAfterFee = (x: bigint): bigint => (x * FEE_KEPT) / FEE_DEN;

type Side = 'buy' | 'sell';
interface Order {
  side: Side;
  decidedAt: number; // t of the line the order was decided on
  amount: bigint; // buy: pBTC to spend; sell: quantity to sell
}

/** Mirrors the replay engine's balances and pending fills in exact integers. */
class LedgerMirror {
  btc = START_BTC;
  private quantities = new Map<string, bigint>();
  private latestClose = new Map<string, bigint>();
  private pending = new Map<string, Order>();

  noteClose(asset: string, close: bigint): void {
    this.latestClose.set(asset, close);
  }

  quantity(asset: string): bigint {
    return this.quantities.get(asset) ?? 0n;
  }

  hasPending(asset?: string): boolean {
    if (asset !== undefined) return this.pending.has(asset);
    return this.pending.size > 0;
  }

  /** Total holdings: BTC plus every position at its latest close, no fee. */
  equity(): bigint {
    let total = this.btc;
    for (const [asset, q] of this.quantities) {
      if (q > 0n) total += valOf(q, this.latestClose.get(asset)!);
    }
    return total;
  }

  place(asset: string, order: Order): void {
    this.pending.set(asset, order);
  }

  /**
   * Settle the asset's pending order against the line just read. Returns true when the
   * order filled (and the position therefore changed). A line closing exactly one step
   * after the decision fills at this line's open; a later line means the order was
   * rejected for want of a candle at the next step.
   */
  settle(asset: string, t: number, open: bigint): boolean {
    const order = this.pending.get(asset);
    if (order === undefined) return false;
    this.pending.delete(asset);
    if (t !== order.decidedAt + STEP_MS) return false;
    if (order.side === 'buy') {
      const bought = (keptAfterFee(order.amount) * SCALE) / open;
      if (bought === 0n) return false; // rejected at the fill: no BTC taken
      this.btc -= order.amount;
      this.quantities.set(asset, this.quantity(asset) + bought);
      return true;
    }
    const proceeds = keptAfterFee(valOf(order.amount, open));
    this.btc += proceeds;
    this.quantities.set(asset, this.quantity(asset) - order.amount);
    return true;
  }
}

// ---- per-asset trend signal ----
class TrendSignal {
  private fast: number | null = null;
  private slow: number | null = null;
  private history: number[] = []; // log closes, oldest first

  /** Feed one close (as a log price) and update both EMAs. */
  observe(logClose: number): void {
    const kf = 2 / (FAST_LEN + 1);
    const ks = 2 / (SLOW_LEN + 1);
    this.fast = this.fast === null ? logClose : logClose * kf + this.fast * (1 - kf);
    this.slow = this.slow === null ? logClose : logClose * ks + this.slow * (1 - ks);
    this.history.push(logClose);
  }

  get uptrend(): boolean {
    return this.fast !== null && this.slow !== null && this.fast > this.slow;
  }

  get downtrend(): boolean {
    return this.fast !== null && this.slow !== null && this.fast < this.slow;
  }

  /** Log return over the last MOM_LEN candles; -Infinity until enough history exists. */
  get momentum(): number {
    if (this.history.length <= MOM_LEN) return Number.NEGATIVE_INFINITY;
    return this.history[this.history.length - 1]! - this.history[this.history.length - 1 - MOM_LEN]!;
  }
}

// ---- the bot ----
class Bot {
  private mirror = new LedgerMirror();
  private signals = new Map<string, TrendSignal>();
  private held = new Set<string>();
  private firstCloseMs: number | null = null;

  private signal(asset: string): TrendSignal {
    let s = this.signals.get(asset);
    if (s === undefined) {
      s = new TrendSignal();
      this.signals.set(asset, s);
    }
    return s;
  }

  decide(line: string): object {
    let candle: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
    try {
      candle = JSON.parse(line);
    } catch {
      return { action: 'hold' };
    }
    if (candle === null || typeof candle !== 'object') return { action: 'hold' };
    const { asset, t, open, close } = candle;
    if (
      typeof asset !== 'string' ||
      !Number.isSafeInteger(t) ||
      typeof open !== 'string' ||
      typeof close !== 'string' ||
      !/^[0-9]{1,20}$/.test(open) ||
      !/^[0-9]{1,20}$/.test(close)
    ) {
      return { action: 'hold' };
    }
    const closeMs = t as number;
    if (this.firstCloseMs === null) this.firstCloseMs = closeMs;
    const step = Math.round((closeMs - this.firstCloseMs) / STEP_MS);
    const openPrice = BigInt(open);
    const closePrice = BigInt(close);

    // The pending order (if any) settles against this line before anything is decided.
    if (this.mirror.settle(asset, closeMs, openPrice)) {
      // A fill changed the position: a buy leaves the asset held, a sell leaves it empty.
      // settle() cannot tell us which, so re-derive from the quantity held.
      if (this.mirror.quantity(asset) > 0n) this.held.add(asset);
      else this.held.delete(asset);
    }
    this.mirror.noteClose(asset, closePrice);

    const signal = this.signal(asset);
    signal.observe(Math.log(Number(closePrice)));

    // Exit first: a turned trend closes the whole position.
    if (this.held.has(asset)) {
      if (signal.downtrend && this.mirror.quantity(asset) > 0n) {
        this.mirror.place(asset, {
          side: 'sell',
          decidedAt: closeMs,
          amount: this.mirror.quantity(asset),
        });
        return { action: 'sell', pct: 100 };
      }
      return { action: 'hold' };
    }
    if (this.mirror.hasPending(asset)) return { action: 'hold' };

    // Enter: slow uptrend, fresh momentum, warmed up, early enough to fill, nothing
    // pending anywhere (the mirror is exact then), and enough BTC left afterwards.
    if (step < WARMUP_STEPS || step > LAST_BUY_STEP) return { action: 'hold' };
    if (this.mirror.hasPending()) return { action: 'hold' };
    if (!signal.uptrend || !(signal.momentum > MOM_MIN)) return { action: 'hold' };
    const holdings = this.mirror.equity();
    if (this.mirror.btc * 100n < holdings * BigInt(MIN_CASH_PCT)) return { action: 'hold' };
    this.mirror.place(asset, {
      side: 'buy',
      decidedAt: closeMs,
      amount: (holdings * BigInt(BUY_PCT)) / 100n,
    });
    return { action: 'buy', pct: BUY_PCT };
  }
}

async function* readLines(): AsyncGenerator<string> {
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

const bot = new Bot();
for await (const line of readLines()) {
  if (!process.stdout.write(`${JSON.stringify(bot.decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
