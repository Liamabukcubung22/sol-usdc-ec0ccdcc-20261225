// Cash-heavy dip-bounce bot for hourly Solana bars (agent-fun/bars-replay/v1).
//
// Regime baked in at build time (the bot itself is price-only and offline:
// no fetch/http, no clock, no randomness, no environment reads): extreme
// fear, a squeeze rebound off washed-out levels, options expiry and thin
// holiday liquidity. That tape punishes sitting fully invested (the
// buy-and-hold bar) and chasing green candles, but it does produce sharp
// bounces after real dips. So this bot mostly holds cash, buys only a
// confirmed bounce after an 8.5-35% dip from the trailing 24h peak, caps
// total exposure by how deep the broad dip is, and exits mechanically.
//
// Harness facts it is built around: $10,000 paper USDC, 7 symbols, 1h bars,
// orders decided on bar k fill at bar k+1's open (latency 1), long-only,
// max 25% weight per symbol, 10bps fee + 5bps slippage + pool price impact,
// guardrails of at least 8 trades and at most 25% drawdown. Ranked by net
// PnL; a prize needs beating buy-and-hold, so not losing is half the game.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --- strategy parameters. Starting point was the proven family (dip 7-35%,
// bounce >= 0.3%, mom6 > -2%, close > 0.995*SMA12, slice 23.5%, max 4,
// caps 30/55/85, TP +8 / SL -3 / trail 3.5 after +3, timeout 18). Three
// parameters were varied, each only because the dev grade AND the 2x-fee
// grade improved and rolling 72h windows / synthetic regimes did not
// degrade: dip floor 7% -> 8.5% (shallower dips were noise), SMA12 floor
// 0.995 -> 0.98 (in extreme fear the bounce starts below the average;
// 0.995 filtered out the turn itself), and exposure caps 30/55/85 ->
// 55/75/95 (a cap is a ceiling, not a target: it only binds when several
// confirmed bounces line up at once, which is exactly the squeeze case;
// average exposure stays low because setups are scarce). A trend-chasing
// sleeve was tested and rejected: it hurt every synthetic regime.
const DIP_MIN = 0.085; // at least 8.5% below the trailing 24h peak
const DIP_MAX = 0.35; // deeper than 35% is a collapse, not a dip
const BOUNCE_MIN = 0.003; // close at least 0.3% off the recent low, last bar up
const MOM6_MIN = -0.02; // 6h momentum no worse than -2% (falling knife filter)
const SMA12_FLOOR = 0.98; // close above 98% of the 12h simple average
const SLICE = 0.235; // target slice: 23.5% of equity, under the 25% weight cap
const MAX_POSITIONS = 4;
const CAP_SHALLOW = 0.55; // total exposure caps by broad-dip depth (regime)
const CAP_MID = 0.75;
const CAP_DEEP = 0.95;
const TAKE_PROFIT = 0.08;
const STOP_LOSS = -0.03;
const TRAIL_ARM = 0.03; // trailing stop arms after +3%
const TRAIL_GAP = 0.035; // ...and exits 3.5% below the best return seen
const TIMEOUT_BARS = 18; // a bounce that has not worked in 18h is dead
const COOLDOWN_BARS = 3; // no re-entry into a symbol just exited
const PROBE_AFTER_SEQ = 36; // if setups are scarce, probe SOL so trades >= 8
const PROBE_SLICE = 0.06;
const PROBE_TIMEOUT = 5;
const BUY_SLIPPAGE_BPS = 150; // refuse to chase a gap-up fill
const SELL_SLIPPAGE_BPS = 600; // exits must fill even in a fast drop

interface Track {
  closes: number[];
  highs: number[];
  entrySeq: number; // batch seq the position was first seen held
  peakRet: number; // best return vs average cost since entry
  probe: boolean;
  lastExitSeq: number;
  pendingBuy: boolean;
  pendingSell: boolean;
  pendingProbe: boolean;
}

const tracks = new Map<string, Track>();
let ordersSent = 0;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = {
      closes: [], highs: [], entrySeq: -1, peakRet: 0, probe: false,
      lastExitSeq: -100, pendingBuy: false, pendingSell: false, pendingProbe: false,
    };
    tracks.set(symbol, t);
  }
  return t;
}

function priceOf(state: BarsState, symbol: string, raw: string): number {
  const info = state.symbols.get(symbol);
  const scale = info === undefined ? 0 : info.price_scale;
  return Number(BigInt(raw)) / 10 ** scale;
}

function avg(values: number[]): number {
  let sum = 0;
  for (const v of values) sum += v;
  return values.length === 0 ? 0 : sum / values.length;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Dip of the latest close below the trailing 24h peak high, as a fraction. */
function dip24(t: Track): number {
  const window = t.highs.slice(-24);
  const peak = Math.max(...window);
  const close = t.closes[t.closes.length - 1]!;
  return peak > 0 ? 1 - close / peak : 0;
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const seq = state.seq;

    // Fold this batch's bars into per-symbol history (hello/batch/orders/bar:
    // every decision below uses only bars already seen, never the fill bar).
    for (const bar of batch.bars) {
      const t = track(bar.symbol);
      t.closes.push(priceOf(state, bar.symbol, bar.c));
      t.highs.push(priceOf(state, bar.symbol, bar.h));
      if (t.closes.length > 72) t.closes.shift();
      if (t.highs.length > 72) t.highs.shift();
    }

    // Reconcile pending orders with what the account actually holds now:
    // a buy decided last bar either filled at this bar's open or was rejected.
    for (const [symbol, t] of tracks) {
      const held = state.positions.has(symbol);
      if (t.pendingBuy) {
        t.pendingBuy = false;
        if (held && t.entrySeq < 0) {
          t.entrySeq = seq;
          t.peakRet = 0;
          t.probe = t.pendingProbe;
        }
        t.pendingProbe = false;
      }
      if (t.pendingSell) {
        t.pendingSell = false;
        if (!held) {
          t.entrySeq = -1;
          t.probe = false;
          t.lastExitSeq = seq;
        }
      }
      if (!held && t.entrySeq >= 0 && !t.pendingSell) {
        // Flattened or sold without us seeing the pending flag (end of data).
        t.entrySeq = -1;
        t.probe = false;
        t.lastExitSeq = seq;
      }
    }

    if (state.warmingUp) return orders;

    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    if (equity <= 0) return orders;

    // ---- exits first: TP / SL / trailing / timeout, whole position.
    let exposure = 0;
    let heldCount = 0;
    for (const [symbol, pos] of state.positions) {
      const t = track(symbol);
      const info = state.symbols.get(symbol);
      if (info === undefined || t.closes.length === 0) continue;
      const close = t.closes[t.closes.length - 1]!;
      const qty = Number(pos.qty) / 10 ** info.qty_scale;
      const cost = Number(pos.cost) / 1e6;
      const value = qty * close;
      exposure += value;
      heldCount += 1;
      if (t.pendingSell || cost <= 0) continue;
      const ret = value / cost - 1;
      if (ret > t.peakRet) t.peakRet = ret;
      const heldBars = t.entrySeq >= 0 ? seq - t.entrySeq : 0;
      const timeout = t.probe ? PROBE_TIMEOUT : TIMEOUT_BARS;
      const takeProfit = t.probe ? 0.02 : TAKE_PROFIT;
      const stopLoss = t.probe ? -0.015 : STOP_LOSS;
      const exit =
        ret >= takeProfit ||
        ret <= stopLoss ||
        (t.peakRet >= TRAIL_ARM && ret <= t.peakRet - TRAIL_GAP) ||
        heldBars >= timeout;
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        t.pendingSell = true;
        ordersSent += 1;
        exposure -= value;
        heldCount -= 1;
      }
    }

    // ---- entries: confirmed bounce after a real dip, cash-heavy caps.
    const dips: number[] = [];
    for (const symbol of state.symbols.keys()) {
      const t = tracks.get(symbol);
      if (t !== undefined && t.closes.length >= 8) dips.push(dip24(t));
    }
    const broadDip = median(dips);
    const cap = broadDip >= 0.18 ? CAP_DEEP : broadDip >= 0.10 ? CAP_MID : CAP_SHALLOW;

    interface Candidate { symbol: string; dip: number; bounce: number }
    const candidates: Candidate[] = [];
    for (const symbol of state.symbols.keys()) {
      const t = tracks.get(symbol);
      if (t === undefined || t.closes.length < 8) continue;
      if (state.positions.has(symbol) || t.pendingBuy || t.pendingSell) continue;
      if (seq - t.lastExitSeq <= COOLDOWN_BARS) continue;
      const closes = t.closes;
      const close = closes[closes.length - 1]!;
      const dip = dip24(t);
      if (dip < DIP_MIN || dip > DIP_MAX) continue;
      const recentLow = Math.min(...closes.slice(-4));
      const bounce = recentLow > 0 ? close / recentLow - 1 : 0;
      const lastBarUp = close > closes[closes.length - 2]!;
      if (bounce < BOUNCE_MIN || !lastBarUp) continue;
      const mom6 = closes.length > 6 ? close / closes[closes.length - 7]! - 1 : 0;
      if (mom6 <= MOM6_MIN) continue;
      const sma12 = avg(closes.slice(-12));
      if (close <= SMA12_FLOOR * sma12) continue;
      candidates.push({ symbol, dip, bounce });
    }
    // Deepest dip first, but a stronger bounce breaks near-ties: in a squeeze
    // the names that already turned are the ones that keep going for a few bars.
    candidates.sort((a, b) => (b.dip + b.bounce) - (a.dip + a.bounce));

    let spent = 0;
    for (const c of candidates) {
      if (heldCount >= MAX_POSITIONS) break;
      const roomByCap = cap * equity - exposure - spent;
      const roomByCash = (cash - spent) * 0.98;
      const roomByWeight = Number(state.weightRoom(c.symbol)) / 1e6 * 0.98;
      const notional = Math.min(SLICE * equity, roomByCap, roomByCash, roomByWeight);
      if (notional < Math.max(50, 0.03 * equity)) continue;
      const units = BigInt(Math.floor(notional * 1e6));
      const impact = state.impactBps(c.symbol, units);
      if (impact !== null && impact > 80n) continue; // pool too thin for this size
      orders.push({ side: 'buy', symbol: c.symbol, notional_quote_units: units, max_slippage_bps: BUY_SLIPPAGE_BPS });
      const t = track(c.symbol);
      t.pendingBuy = true;
      t.pendingProbe = false;
      ordersSent += 1;
      spent += notional;
      heldCount += 1;
    }

    // ---- guardrail probe: a quiet tape must still reach 8 trades. Small,
    // short-lived SOL probe only when setups have not produced enough orders
    // and SOL is not in freefall (6h momentum better than -3%, relaxed to
    // -8% late in the window: missing the guardrail ranks below everyone,
    // a 6% probe stopped at -1.5% costs at most ~0.1% of equity).
    if (ordersSent < 8 && seq >= PROBE_AFTER_SEQ && heldCount < MAX_POSITIONS) {
      const t = tracks.get('SOL');
      if (
        t !== undefined && t.closes.length > 6 &&
        !state.positions.has('SOL') && !t.pendingBuy && !t.pendingSell &&
        seq - t.lastExitSeq > COOLDOWN_BARS
      ) {
        const closes = t.closes;
        const mom6 = closes[closes.length - 1]! / closes[closes.length - 7]! - 1;
        const notional = Math.min(PROBE_SLICE * equity, (cash - spent) * 0.98);
        const mom6Floor = seq >= 54 ? -0.08 : -0.03;
        if (mom6 > mom6Floor && notional >= 50) {
          orders.push({
            side: 'buy', symbol: 'SOL',
            notional_quote_units: BigInt(Math.floor(notional * 1e6)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          t.pendingBuy = true;
          t.pendingProbe = true;
          ordersSent += 1;
        }
      }
    }

    return orders;
  },
});
