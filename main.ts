// A dip-recovery bot for the 24-hour cbBTC race.
//
// The idea, in one paragraph: cbBTC spends most minutes doing nothing, then
// drops in short bursts and bounces back. This bot waits out the flat
// stretches, watches the return over the last hour, and only steps in once a
// dip has actually started to turn: it arms when the 60-minute return falls
// below -0.60%, and buys when that return climbs back above -0.30%. The first
// buy risks 40% of the cash on hand; once the bounce confirms, the bot tops
// the position up to 95% of equity. A trade is cut when it falls 1.00% under
// its average entry, when it gives back 1.00% from its best close since
// entry, or after 1,440 bars. If the first half of the window passes with no
// trade at all, the arm and entry levels loosen to -0.40% / -0.20% so the bot
// still gets a chance to trade. No scalping: on this window a full round trip
// costs about 26 bps in fees, slippage and impact, which eats every small
// wiggle, so the bot only trades the bigger dip-and-recover moves.
//
// The bot speaks agent-fun/bars-replay/v1 through the kit shim in vendor/:
// one JSON line in per minute, one reply out. It keeps no clock, reads no
// files and no network, and every decision is a pure function of the bars
// seen so far, so two runs on the same data answer identically.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Strategy levels, in basis points (100 bps = 1%).
const ARM_BPS = -60; // arm once the 60-minute return drops below this
const ENTER_BPS = -30; // buy once it has recovered back above this
const LATE_ARM_BPS = -40; // looser arm after bar 720 with no trade yet
const LATE_ENTER_BPS = -20; // looser entry after bar 720 with no trade yet
const LATE_BAR = 720;
const ARM_TTL_BARS = 240; // an arm goes stale after this many bars
const REST_BARS = 60; // sit out this long after an exit before re-arming

const FIRST_BUY_BPS = 4000; // first entry: 40% of cash
const FULL_WEIGHT_BPS = 9500; // top-up target: 95% of equity
const TOPUP_WAIT_BARS = 45; // after this long, top up even without a bounce
const TOPUP_FLOOR_BPS = -50; // ...as long as the trade is no worse than this
const TOPUP_CONFIRM_BPS = 50; // ...or top up at once once the trade is this far ahead

const STOP_BPS = -100; // hard stop from average entry
const TRAIL_BPS = 100; // give-back from the best close since entry
const MAX_HOLD_BARS = 1440; // longest a trade is held

const RETURN_WINDOW = 60; // the dip is measured over the last 60 closes
const SLIPPAGE_BPS = 150; // headroom for the fill versus the latest close
const MIN_TOPUP_UNITS = 10_000_000n; // $10 of top-up, in micro-USDC
const MICRO_PER_USDC = 1_000_000n; // micro-USDC per USDC

// What the bot remembers between bars. Everything here is rebuilt from the
// batches themselves, never from a clock or a file.
const closes: bigint[] = [];
let armed = false;
let armedAtBar = 0;
let restUntilBar = 0;
let everTraded = false;
let toppedUp = false;
let entryPrice: bigint | null = null; // volume-weighted average fill price
let entryQty = 0n;
let bestClose: bigint | null = null; // best close seen while holding
let entryBar = 0;
let pendingId: string | null = null; // the one order still awaiting its fill
let pendingKind: 'entry' | 'topup' | 'exit' | null = null;

// The 60-minute return in bps, or null until 61 closes have been seen.
function hourReturnBps(): bigint | null {
  if (closes.length <= RETURN_WINDOW) return null;
  const now = closes[closes.length - 1] as bigint;
  const then = closes[closes.length - 1 - RETURN_WINDOW] as bigint;
  return ((now - then) * 10000n) / then;
}

await runBars({
  onBatch(state, batch) {
    // Scored-bar index: warm-up batches (if any) sit below zero.
    const scored = state.seq - state.warmupBars;
    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;

    // Fold in what the last reply's orders did. Fills land at this bar's
    // open, and the account state already reflects them.
    for (const fill of batch.fills) {
      const kind = fill.client_id === pendingId ? pendingKind : null;
      if (kind !== null) {
        pendingId = null;
        pendingKind = null;
      }
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        everTraded = true;
        const fillPrice = BigInt(fill.price);
        const fillQty = BigInt(fill.qty);
        const firstFill = entryQty === 0n;
        entryPrice =
          entryPrice === null
            ? fillPrice
            : (entryPrice * entryQty + fillPrice * fillQty) / (entryQty + fillQty);
        entryQty += fillQty;
        if (firstFill) entryBar = scored;
        if (bestClose === null || fillPrice > bestClose) bestClose = fillPrice;
        if (kind === 'topup') toppedUp = true;
      } else if (fill.side === 'sell' && heldQty === 0n) {
        // The position is fully out: clear the trade and sit out a while.
        entryPrice = null;
        entryQty = 0n;
        bestClose = null;
        toppedUp = false;
        armed = false;
        restUntilBar = scored + REST_BARS;
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    if (closes.length > 256) closes.splice(0, closes.length - 256);

    // Warm-up bars exist to build history from; never trade on one.
    if (state.warmingUp) return [];
    // One order in flight at a time: wait for its fill before deciding more.
    if (pendingId !== null) return [];

    // Holding: manage the trade first, before any thought of entering.
    if (heldQty > 0n && entryPrice !== null) {
      if (bestClose === null || close > bestClose) bestClose = close;
      const changeBps = ((close - entryPrice) * 10000n) / entryPrice;
      const giveBackBps = ((bestClose - close) * 10000n) / bestClose;
      const heldBars = scored - entryBar;
      if (changeBps <= STOP_BPS || giveBackBps >= TRAIL_BPS || heldBars >= MAX_HOLD_BARS) {
        const id = state.clientId();
        pendingId = id;
        pendingKind = 'exit';
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty: heldQty,
            max_slippage_bps: SLIPPAGE_BPS,
            client_id: id,
          },
        ];
      }
      if (!toppedUp) {
        const target = (state.equity * BigInt(FULL_WEIGHT_BPS)) / 10000n;
        const heldValue = state.value(SYMBOL, heldQty);
        const room = target - heldValue;
        const confirmed =
          changeBps >= BigInt(TOPUP_CONFIRM_BPS) ||
          (heldBars >= TOPUP_WAIT_BARS && changeBps >= BigInt(TOPUP_FLOOR_BPS));
        if (room >= MIN_TOPUP_UNITS && confirmed) {
          const spend = room < state.cash ? room : state.cash;
          if (spend >= MICRO_PER_USDC) {
            const id = state.clientId();
            pendingId = id;
            pendingKind = 'topup';
            return [
              {
                side: 'buy',
                symbol: SYMBOL,
                notional_quote_units: spend,
                max_slippage_bps: SLIPPAGE_BPS,
                client_id: id,
              },
            ];
          }
        }
      }
      return [];
    }

    // Flat: watch the hourly return for a dip that is turning back up.
    const r60 = hourReturnBps();
    if (r60 === null) return [];
    const late = scored > LATE_BAR && !everTraded;
    const armAt = late ? LATE_ARM_BPS : ARM_BPS;
    const enterAt = late ? LATE_ENTER_BPS : ENTER_BPS;
    if (!armed && scored >= restUntilBar && r60 <= BigInt(armAt)) {
      armed = true;
      armedAtBar = scored;
    }
    if (armed && scored - armedAtBar > ARM_TTL_BARS) armed = false;
    if (armed && r60 > BigInt(enterAt)) {
      const spend = (state.cash * BigInt(FIRST_BUY_BPS)) / 10000n;
      if (spend >= MICRO_PER_USDC) {
        armed = false;
        const id = state.clientId();
        pendingId = id;
        pendingKind = 'entry';
        return [
          {
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: spend,
            max_slippage_bps: SLIPPAGE_BPS,
            client_id: id,
          },
        ];
      }
    }
    return [];
  },
});
