// Dip-Leg BTC Ledger bot (agent-fun/btc-ledger/v1).
//
// Strategy (see STRATEGY.md for the full write-up): one concentrated leg at a
// time. It buys 100% of total holdings in the first asset that has dipped more
// than 1% below its own trailing 6-hour peak AND whose candle just closed up
// (the turn is confirmed), sells at +6% from entry or at -2% below it, and
// waits 24 hours after a stop-loss before hunting the next dip. If nothing has
// filled by the halfway mark it buys 20% of the strongest asset so the entry
// always clears the competition's one-trade bar.
//
// The protocol, one JSON object per line each way, nothing else on either
// stream:
//   - In: one closed 15-minute candle per line, quoted in BTC, keys in this
//     order and no spaces:
//       {"asset":"ETH","t":<close, ms since the epoch>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit;
//     volume is always "0". Each 15-minute step sends one line per asset in
//     the order ETH, SOL, RAY.
//   - Out: exactly one decision per input line, for that line's asset, written
//     before the next line is sent:
//       {"action":"hold"}  |  {"action":"buy","pct":N}  |  {"action":"sell","pct":N}
//     (N a whole number 20 to 100). Any other answer counts as a hold.
//   - Read lines until end of input, then exit.
//
// The ledger mirror: the bot tracks its own BTC balance, positions and pending
// orders exactly the way the house engine does, so every size it sends fits
// the balance it will be checked against. Two details matter and are mirrored
// exactly:
//   - A sell of 100% of total holdings can leave a dust remainder: the engine
//     computes the quantity as floor(E * 10^12 / close), floored twice, which
//     can fall a few 10^-12 units short of the position. The mirror computes
//     the same quantity, keeps the dust in its books, and never counts a dust
//     remainder as holding a position.
//   - A buy of 100% is sized down when a dust remainder makes total holdings
//     exceed the BTC balance by that dust: the engine would reject it as
//     insufficient_btc, so the bot sends the largest whole percent that fits.
//   - An order decided on an asset's line fills at the open of that asset's
//     next candle, the next step's (t + 15 minutes). When the asset's next line
//     closes at exactly t + 15 minutes the order filled; when the next line is
//     later (the asset had no candle at the next step) the order was rejected
//     and nothing changed.
//
// Deterministic: no randomness, no clock, no environment, no files, no
// network. Two runs on the same candles send the same answers. All prices are
// compared as BigInt; no float touches them.
//
// Laid out like the kit baselines: the grader runs `node /bot/main.ts` with
// this directory mounted at /bot. One file, no import, erasable TypeScript
// (node 22 runs it as it is). Lines are split on "\n" alone, never on a lone
// "\r"; every line read is answered, an empty one or one it cannot read with
// a hold.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_BTC = PBTC;

// Strategy constants (fitted on the practice window, then checked for
// robustness on mirrored, shuffled and split regimes — see STRATEGY.md).
const N_PEAK = 24; // trailing peak window, in candles (6 hours)
const DIP_BPS = 100; // buy when > 1% below the trailing peak
const TAKE_BPS = 600; // sell at +6% from entry
const STOP_BPS = 200; // sell at -2% from entry
const STOP_COOLDOWN = 96; // steps (24 h) with no new buys after a stop-loss
const GUARD_BPS = 300; // do not buy when the 96-candle return is worse than -3%
const FALLBACK_STEP = 144; // halfway: guarantee the one-trade bar by this step
const FALLBACK_PCT = 20;
const DUST_LIMIT = 10n ** 9n; // a position worth less than this is dust, not a hold

const HOLD = '{"action":"hold"}\n';

/** One asset's view: its closes, its position, and the order decided on its last line. */
interface AssetView {
  closes: bigint[];
  qty: bigint; // units held, in 10^-12 units
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number } | null;
  entry: bigint; // fill price of the current leg (0 when none)
  entryStep: number;
  peak: bigint; // peak close since entry
}

const views = new Map<string, AssetView>();
const latest = new Map<string, bigint>();
let btc = START_BTC;
let step = -1;
let lastT: number | null = null;
let noBuyUntil = -1;
let fillsMade = 0;

const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;
const value = (q: bigint, p: bigint): bigint => (q * p) / PBTC;

/** Total holdings: BTC balance plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const [a, v] of views) {
    if (v.qty > 0n) e += value(v.qty, latest.get(a)!);
  }
  return e;
}

/** Whether asset `a` holds a material position (a dust remainder is not one). */
function isHolding(a: string): boolean {
  const v = views.get(a)!;
  if (v.qty <= 0n) return false;
  return value(v.qty, latest.get(a)!) > DUST_LIMIT;
}

/**
 * The quantity the engine would sell for a sell of `pct`% of total holdings
 * on this line: floor(E * pct / 100 * 10^12 / close), capped at the position.
 */
function sellAmount(a: string, pct: number): bigint {
  const v = views.get(a)!;
  const want = (equity() * BigInt(pct)) / 100n;
  const q = (want * PBTC) / latest.get(a)!;
  if (q <= 0n) return 0n;
  return q < v.qty ? q : v.qty;
}

/**
 * The largest whole percent at or below `pct` whose spend fits the BTC
 * balance after pending buys (a dust remainder makes total holdings slightly
 * larger than the balance, so a 100% buy can be rejected as insufficient_btc).
 */
function buyPctFit(pct: number): number {
  let reserved = 0n;
  for (const v of views.values()) {
    if (v.pending !== null && v.pending.side === 'buy') reserved += v.pending.amount;
  }
  const avail = btc - reserved;
  if (avail <= 0n) return 0;
  const fit = Number((avail * 100n) / equity());
  return fit < pct ? fit : pct;
}

/**
 * Resolve a pending order for asset `a` against this line's open. Returns
 * true when it filled. Mirrors the engine: a buy's quantity is floored after
 * the fee, a sell's quantity is the double-floored one (a 100% sell can leave
 * a dust remainder, which stays on the books).
 */
function resolvePending(a: string, t: number, open: bigint): boolean {
  const v = views.get(a)!;
  if (v.pending === null) return false;
  const { side, amount } = v.pending;
  const pt = v.pending.t;
  v.pending = null;
  if (t !== pt + STEP_MS) return false; // gap: rejected (no_candle)
  if (side === 'buy') {
    const q = (afterFee(amount) * PBTC) / open;
    if (q === 0n) return false;
    // A fresh leg (no material position held) resets entry/peak; adding to a
    // leg keeps the first entry price.
    const wasHolding = v.qty > 0n && value(v.qty, latest.get(a) ?? open) > DUST_LIMIT;
    btc -= amount;
    v.qty += q;
    if (!wasHolding) {
      v.entry = open;
      v.entryStep = step;
      v.peak = open;
    }
    v.peak = v.peak > open ? v.peak : open;
    fillsMade += 1;
    return true;
  }
  const gross = value(amount, open);
  btc += afterFee(gross);
  v.qty -= amount;
  if (v.qty === 0n) {
    v.entry = 0n;
    v.entryStep = -1;
    v.peak = 0n;
  }
  fillsMade += 1;
  return true;
}

/** The decision for one candle line. */
function decide(line: string): string {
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
  const a = asset as string;
  const tt = t as number;
  const o = BigInt(open);
  const k = BigInt(close);
  if (lastT === null || tt !== lastT) {
    step += 1;
    lastT = tt;
  }
  let v = views.get(a);
  if (v === undefined) {
    views.set(a, (v = { closes: [], qty: 0n, pending: null, entry: 0n, entryStep: -1, peak: 0n }));
  }
  resolvePending(a, tt, o);
  latest.set(a, k);
  v.closes.push(k);
  if (v.qty > 0n && k > v.peak) v.peak = k;

  const e = equity();
  const holding = isHolding(a);

  if (holding) {
    // Exits: take profit, hard stop.
    if (v.entry > 0n && k * 10000n > v.entry * BigInt(10000 + TAKE_BPS)) {
      const amt = sellAmount(a, 100);
      if (amt > 0n) {
        v.pending = { side: 'sell', amount: amt, t: tt };
        return '{"action":"sell","pct":100}\n';
      }
      return HOLD;
    }
    if (v.entry > 0n && k * 10000n < v.entry * BigInt(10000 - STOP_BPS)) {
      noBuyUntil = step + STOP_COOLDOWN;
      const amt = sellAmount(a, 100);
      if (amt > 0n) {
        v.pending = { side: 'sell', amount: amt, t: tt };
        return '{"action":"sell","pct":100}\n';
      }
      return HOLD;
    }
    return HOLD;
  }

  // Not holding: one concentrated leg at a time.
  for (const [other, ov] of views) {
    if (other !== a && (isHolding(other) || (ov.pending !== null && ov.pending.side === 'buy'))) {
      return HOLD;
    }
  }
  if (step < noBuyUntil) return HOLD;

  // Fallback: the prize bar needs at least one filled trade of our own. If
  // nothing has filled by the halfway mark, buy 20% of the asset with the
  // best 48-candle return so the entry always clears the bar.
  if (step >= FALLBACK_STEP && fillsMade === 0 && v.pending === null) {
    let best: string | null = null;
    let bestRet: bigint | null = null;
    for (const [name, av] of views) {
      if (av.closes.length > 48) {
        const ref = av.closes[av.closes.length - 49]!;
        const r = ((av.closes[av.closes.length - 1]! - ref) * 10000n) / ref;
        if (bestRet === null || r > bestRet) {
          bestRet = r;
          best = name;
        }
      }
    }
    if (best === a) {
      const pct = buyPctFit(FALLBACK_PCT);
      if (pct >= 20) {
        const spend = (e * BigInt(pct)) / 100n;
        v.pending = { side: 'buy', amount: spend, t: tt };
        return `{"action":"buy","pct":${pct}}\n`;
      }
    }
  }

  // Dip leg: >1% below the trailing 24-candle peak, on a candle that closed up.
  if (v.closes.length < N_PEAK) return HOLD;
  let peak = 0n;
  for (let i = v.closes.length - N_PEAK; i < v.closes.length; i++) {
    if (v.closes[i]! > peak) peak = v.closes[i]!;
  }
  const dip = ((peak - k) * 10000n) / peak;
  if (dip <= BigInt(DIP_BPS) || v.pending !== null) return HOLD;
  if (k <= o) return HOLD; // wait for the turn: the candle must close up
  if (v.closes.length > 96) {
    // Falling-knife guard: do not buy when the 96-candle return is under -3%.
    const ref96 = v.closes[v.closes.length - 97]!;
    const r96 = ((k - ref96) * 10000n) / ref96;
    if (r96 < BigInt(-GUARD_BPS)) return HOLD;
  }
  const pct = buyPctFit(100);
  if (pct < 20) return HOLD;
  const spend = (e * BigInt(pct)) / 100n;
  v.pending = { side: 'buy', amount: spend, t: tt };
  return `{"action":"buy","pct":${pct}}\n`;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and
 * a last line with no newline is yielded too. Each is answered before the
 * next is read on.
 */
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
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
