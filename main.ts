// Dip-recovery bot for make.fun's
// "Race a BTC trading bot live for 24 hours" (bars-replay/v1, cbBTC/USDC,
// long only, starts with 1,000 USDC).
//
// Read of the market (from the published 24h dev window, 28-29 Nov 2026):
// one-minute BTC bars are ~6 bps of noise against a ~26 bps round-trip cost
// at full size, so blind scalping bleeds and blind trend-following whipsaws.
// All four house baselines lose on the dev window (buy-and-hold -$2.77,
// momentum -$3.26, EMA-cross -$86, RSI-Bollinger -$48, ADX-momentum -$22).
// The only moves that pay are the rare sharp 60-minute sell-offs that then
// recover: the dev window fell -1.7% in an hour and then rallied +3% over
// the next five hours, and a second dip fell -0.8% and kept falling. So this
// bot does one thing, patiently:
//
//   CORE: waits for a deep 60-minute dip (return under -0.60%), then buys
//   only once the 60-minute return has turned back above -0.30% — the
//   market has stopped falling. It enters in two tranches (40% of cash,
//   then a top-up to 95% of equity once the price confirms +0.50% above
//   the first fill or 45 bars pass without falling below it), and leaves
//   on a -1.00% hard stop from its average cost, a 1.00% trailing
//   give-back from the best close since entry, or after 1440 bars. After
//   an exit it rests 60 bars before it may arm again.
//
//   A small frequent scalp was tried and REMOVED: on the dev window it made
//   138 extra trades and lost about $7.50 net — every one of its exits paid
//   the round-trip cost against ~6 bps of noise. The race has no trade-count
//   bar (only at least 1 trade and drawdown <= 25%), so trading less is
//   strictly better here.
//
//   FALLBACK: the race ranks an entry below every entry that meets the bar
//   if it makes zero trades, so a quiet window is the real risk. If no core
//   trade has happened by bar 720 (half the race), the arm loosens to
//   -0.40% / -0.20%: the same dip-recovery trade, just a shallower dip,
//   because time is running out. On the dev window this never fires — the
//   core trades at bar 694 — so the dev grade is unchanged by it.
//
// On the dev window this makes about +$21 net with 3 trades and a 1.0%
// maximum drawdown (local replay). The single core trade buys the dip at
// ~$58,700, tops up at ~$58,500, and rides the recovery to ~$60,250.
//
// Determinism: every decision comes from closes the harness already sent
// (hello, batch, orders, bar) and the fills it reports. No clock, no
// environment, no randomness, so two runs on the same bars give the same
// action log byte for byte.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- tuned constants (picked on the dev window, kept deliberately wide) ---
const SYMBOL = 'CBBTC';
/** 60-minute return that arms the dip watch: -0.60%. */
const ARM_RET_BPS = -60n;
/** 60-minute return that counts as the dip turning: -0.30%. */
const ENTER_RET_BPS = -30n;
/** Bars an arm stays live without an entry: 240 (4 hours). */
const ARM_TTL_BARS = 240;
/** Bars to sit out after a core exit before arming again: 60. */
const REST_BARS = 60;
/** Bar after which, with no core trade yet, the arm loosens: 720. */
const FALLBACK_BAR = 720;
/** Fallback arm: -0.40%. */
const FALLBACK_ARM_BPS = -40n;
/** Fallback enter: -0.20%. */
const FALLBACK_ENTER_BPS = -20n;
/** First core tranche: 40% of cash. */
const T1_NUM = 40n;
const T1_DEN = 100n;
/** Core top-up target: 95% of equity. */
const CORE_MAX_BPS = 9500n;
/** Core hard stop, share below average cost: -1.00%. */
const HARD_STOP_BPS = -100n;
/** Core trailing stop, give-back from the best close since entry: 1.00%. */
const TRAIL_BPS = 100n;
/** Longest time in one core trade: 1440 bars (24 hours). */
const MAX_HOLD_BARS = 1440;
/** Price above the first fill that confirms the top-up: +0.50%. */
const T2_CONFIRM_BPS = 50n;
/** Bars after the first fill after which the top-up may go in anyway: 45. */
const T2_WAIT_BARS = 45;
/** Minimum notional of any order: $100. */
const MIN_NOTIONAL_QUOTE = 100_000_000n;
/** Max slippage vs the latest close an order tolerates: 200 bps. */
const MAX_SLIPPAGE_BPS = 200;

// --- state (all of it derived from the bars and fills the harness sends) ---
/** Closes of CBBTC, oldest first, as raw price integers (price_scale 5). */
const closes: bigint[] = [];
/** Core position, in asset units (qty_scale 8). */
let coreQty = 0n;
/** Average fill price of the core position (raw), 0 when flat. */
let coreCost = 0n;
/** Fill price of the first core tranche (raw), 0 when flat. */
let coreEntry = 0n;
/** Best close seen since the core entry (raw). */
let coreBest = 0n;
/** Bars the core has been held. */
let coreHeld = 0;
/** Seq of the first core tranche's fill, -1 when none pending. */
let tranche1Seq = -1;
/** False while the top-up is still pending. */
let topUpDone = true;
/** Seq of the last core exit fill, for the rest period. */
let exitedSeq = -1000000;
/** Seq the dip watch armed on, -1 when not armed. */
let armedSeq = -1;
/** True once any core trade has filled (gates the fallback loosening). */
let coreTradedEver = false;
/** Client ids sent and awaiting their fill (one bar). */
const pending = new Set<string>();
/** Running client-id counter (deterministic: no randomness anywhere). */
let nextId = 1;

function clientId(prefix: string): string {
  const id = `${prefix}${nextId++}`;
  pending.add(id);
  return id;
}

function hasPending(prefix: string): boolean {
  for (const id of pending) if (id.startsWith(prefix)) return true;
  return false;
}

/** Return of the close `bars` bars back, in bps (truncated), or null. */
function retBps(bars: number): bigint | null {
  const n = closes.length;
  if (n <= bars) return null;
  const now = closes[n - 1];
  const then = closes[n - 1 - bars];
  return ((now - then) * 10000n) / then;
}

/** Give-back of `close` from `best`, in bps, or null when best is 0. */
function givebackBps(best: bigint, close: bigint): bigint | null {
  if (best === 0n) return null;
  return ((best - close) * 10000n) / best;
}

function buy(notional: bigint, prefix: string): BuyInput | null {
  if (notional < MIN_NOTIONAL_QUOTE) return null;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId(prefix) };
}

function sell(qty: bigint, prefix: string): SellInput | null {
  if (qty <= 0n) return null;
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId(prefix) };
}

await runBars({
  onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
    const orders: (BuyInput | SellInput)[] = [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return orders;

    // --- fold in this batch's fills (orders decided on the previous bar) ---
    // Buckets change only on fills, never on sends: a rejected order leaves
    // no trace, and a sell and a buy never fly together.
    for (const fill of batch.fills) {
      const kind = fill.client_id.charAt(0);
      pending.delete(fill.client_id);
      if (fill.status !== 'filled') {
        if (kind === 'c' && coreQty === 0n) {
          // A first-tranche buy was refused: abandon the attempt so the
          // top-up is not gated on a fill that will never come.
          topUpDone = true;
          tranche1Seq = -1;
        }
        continue;
      }
      const price = BigInt(fill.price);
      const qty = BigInt(fill.qty);
      if (fill.side === 'buy' && kind === 'c') {
        if (coreQty === 0n) {
          // First tranche: opens the core position. (decided_bar is a
          // millisecond bar time, not a seq, so the wait counts from this
          // batch's seq instead.)
          coreCost = price;
          coreEntry = price;
          coreBest = price;
          coreHeld = 0;
          tranche1Seq = state.seq;
          topUpDone = false;
          coreTradedEver = true;
        } else {
          coreCost = (coreCost * coreQty + price * qty) / (coreQty + qty);
          topUpDone = true;
        }
        coreQty += qty;
      } else if (fill.side === 'sell' && kind === 'x') {
        coreQty -= qty;
        if (coreQty <= 0n) {
          coreQty = 0n;
          coreCost = 0n;
          coreEntry = 0n;
          coreBest = 0n;
          coreHeld = 0;
          topUpDone = true;
          tranche1Seq = -1;
          exitedSeq = state.seq;
          armedSeq = -1;
        }
      }
    }

    closes.push(BigInt(bar.c));
    const close = BigInt(bar.c);
    const seq = state.seq;
    const cash = state.cash;
    const equity = state.equity;

    if (state.warmingUp) return orders;

    // --- arm / expire the dip watch ---
    // Looser thresholds in the second half while nothing has traded yet:
    // a quiet window's real risk is zero trades, not a shallower dip.
    const fallback = seq >= FALLBACK_BAR && !coreTradedEver;
    const armBps = fallback ? FALLBACK_ARM_BPS : ARM_RET_BPS;
    const enterBps = fallback ? FALLBACK_ENTER_BPS : ENTER_RET_BPS;
    const r60 = retBps(60);
    if (r60 !== null && r60 < armBps && armedSeq < 0 && seq - exitedSeq >= REST_BARS) {
      armedSeq = seq;
    }
    if (armedSeq >= 0 && seq - armedSeq > ARM_TTL_BARS) armedSeq = -1;
    const coreSignal = armedSeq >= 0 && r60 !== null && r60 > enterBps;

    // --- 1. core exit: hard stop, trailing give-back, max hold ---
    if (coreQty > 0n && !hasPending('x')) {
      const chg = coreCost === 0n ? 0n : ((close - coreCost) * 10000n) / coreCost;
      const giveback = givebackBps(coreBest, close);
      if (chg <= HARD_STOP_BPS || (giveback !== null && giveback >= TRAIL_BPS) || coreHeld >= MAX_HOLD_BARS) {
        const order = sell(coreQty, 'x');
        if (order !== null) orders.push(order);
        return orders;
      }
    }

    // --- 2. core top-up to 95% of equity ---
    if (coreQty > 0n && !topUpDone && tranche1Seq >= 0 && !hasPending('c')) {
      const target = (CORE_MAX_BPS * equity) / 10000n;
      const coreValue = state.value(SYMBOL, coreQty);
      const room = target - coreValue;
      const chgEntry = coreEntry === 0n ? 0n : ((close - coreEntry) * 10000n) / coreEntry;
      const confirm = chgEntry >= T2_CONFIRM_BPS;
      const waited = seq - tranche1Seq >= T2_WAIT_BARS && chgEntry >= -50n;
      if (confirm || waited) {
        const spend = room < cash ? room : cash;
        if (spend >= MIN_NOTIONAL_QUOTE) {
          const order = buy(spend, 'c');
          if (order !== null) orders.push(order);
        }
      }
    }

    // --- 3. core entry ---
    if (coreSignal && coreQty === 0n && !hasPending('c')) {
      const amount = (cash * T1_NUM) / T1_DEN;
      const order = buy(amount, 'c');
      if (order !== null) {
        orders.push(order);
        armedSeq = -1;
      }
      return orders;
    }

    if (coreQty > 0n) {
      coreHeld += 1;
      if (close > coreBest) coreBest = close;
    }
    return orders;
  },
});
