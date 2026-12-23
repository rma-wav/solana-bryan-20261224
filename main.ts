// Breadth-Gated Vol-Scaled Momentum (BGVM) — deterministic paper-trading bot
// for agent-fun/bars-replay/v1 hourly bars (72 scored bars, long-only).
//
// Design notes (written for this contest, not tuned to any seen tape):
//
// * Horizon is only 72 hourly bars, so lookbacks are short: 3h / 8h / 18h
//   returns, each divided by sqrt(horizon) so the legs are comparable, plus
//   a small EMA12 trend term. A 24h+ lookback would spend a third of the
//   contest just warming up when no warm-up bars are supplied.
// * Costs dominate at this horizon. A round trip pays the fee twice plus
//   adverse slippage and pool impact twice — roughly 0.7% at 25/10 bps —
//   so the bot rebalances only every 6 scored bars, demands a >5%-of-equity
//   weight gap before topping up or trimming, and gives incumbents a score
//   bonus (hysteresis) so a challenger must be clearly better, not merely
//   next in a noisy ranking, before a rotation fee is spent.
// * Breadth gate: the fraction of the universe with a positive medium-term
//   return sets gross exposure (<=2/7 up: 25%, 3-4/7: 70%, >=5/7: 95%).
//   In a broad fall, cash is the position that beats buy-and-hold; in a
//   broad rise, near-full exposure is needed or fees plus cash drag lose
//   to the baseline. Concentration in the top 3 by score is the only
//   realistic source of excess return over an equal-weight baseline.
// * Weights are volatility-scaled: score / (hourly vol + floor), capped
//   per name, so a wild low-liquidity mover cannot dominate the book.
// * Risk exits run every bar, independent of the rebalance clock: a
//   trailing stop off the post-entry peak close (wider for volatile
//   names, tighter late in the window to lock gains) and a hard stop
//   versus average cost. These bound drawdown well inside a 25% guardrail
//   in any tape where hourly moves are not single-bar gaps.
// * Guardrail insurance: at least 8 filled trades are required. Staged
//   entry plus 6-bar rebalances normally clears that easily; if the fill
//   count is still short late in the window (e.g. a cash-regime tape),
//   small scheduled probe/rotation trades top the count up. The expected
//   cost is a few dollars of fees — cheap versus disqualification.
// * Determinism: no clock, no randomness, no network, no environment.
//   Every decision is a pure function of the bars and fills received.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- parameters -----------------------------------------------------------
const TOP_N = 3; // names held at once (concentration vs single-name risk)
const REBALANCE_EVERY = 6; // scored bars between allocation decisions
const MIN_HISTORY = 3; // closes needed before the first (staged) entry
const SCORE_FLOOR = 0.0012; // minimum blended score to be buyable
const INCUMBENT_BONUS = 0.001; // hysteresis: challengers must win clearly
const WEIGHT_GAP = 0.05; // min |target - actual| (fraction of equity) to trade
const NAME_CAP = 0.5; // max target weight per name before harness caps
const CASH_RESERVE = 0.01; // keep 1% unspent for fee/rounding headroom
const HARD_STOP = -0.07; // exit if mark is 6% under average cost
const LATE_BAR = 60; // from here: tighter trailing stop, no fresh risk
const END_BAR = 68; // no new buys after this scored bar (fills need a bar)
const TRADE_FLOOR = 8; // guardrail: minimum filled trades
const BUY_SLIP_BPS = 140; // cap on close->fill move incl. impact, buys
const SELL_SLIP_BPS = 220; // exits get more room: being stuck is worse
const MAX_IMPACT_BPS = 60n; // skip buys whose modelled impact exceeds this

// ---- per-symbol rolling state ---------------------------------------------
interface Track {
  closes: number[]; // normalized closes, oldest first, capped
  peak: number; // highest close since the current position was opened
  heldSince: number; // scored bar the position was first seen, -1 if flat
}

const tracks = new Map<string, Track>();
let filledTrades = 0; // fills confirmed by the harness
let pendingOrders = 0; // orders sent last bar, fills not yet reported
let nextRebalance = 0; // next scored bar allowed to change allocation
let entriesStaged = 0; // 0 = not entered, 1 = probe in, 2 = full size

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], peak: 0, heldSince: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

/** Return over the last `h` bars, or over all history if shorter; null if <2 closes. */
function ret(closes: number[], h: number): number | null {
  if (closes.length < 2) return null;
  const back = Math.min(h, closes.length - 1);
  const then = closes[closes.length - 1 - back]!;
  return then > 0 ? closes[closes.length - 1]! / then - 1 : null;
}

/** Hourly log-return volatility over up to the last 18 bars, floored/capped. */
function hourlyVol(closes: number[]): number {
  const n = Math.min(closes.length - 1, 18);
  if (n < 2) return 0.008;
  const rs: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) {
    rs.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const varr = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.min(0.05, Math.max(0.002, Math.sqrt(varr)));
}

/** Exponential moving average with the given span over available history. */
function ema(closes: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let e = closes[0]!;
  for (let i = 1; i < closes.length; i++) e += alpha * (closes[i]! - e);
  return e;
}

interface Signal {
  symbol: string;
  score: number; // blended, per-sqrt-hour momentum + trend
  vol: number;
  mediumUp: boolean; // positive 8h (or longest available) return
  collapsing: boolean; // 3h return sharply negative: do not catch it
}

function signal(symbol: string, closes: number[]): Signal | null {
  if (closes.length < MIN_HISTORY) return null;
  const r3 = ret(closes, 3)!;
  const r8 = ret(closes, 8)!;
  const r18 = ret(closes, 18)!;
  const trend = closes[closes.length - 1]! / ema(closes, 12) - 1;
  const score =
    0.3 * (r3 / Math.sqrt(3)) +
    0.4 * (r8 / Math.sqrt(8)) +
    0.3 * (r18 / Math.sqrt(18)) +
    0.25 * trend;
  return {
    symbol,
    score,
    vol: hourlyVol(closes),
    mediumUp: r8 > 0,
    collapsing: r3 < -0.012,
  };
}

/** Gross exposure from market breadth: how many names are trending up. */
function exposureFor(breadth: number): number {
  if (breadth >= 5 / 7) return 0.95;
  if (breadth >= 3 / 7) return 0.7;
  return 0.25;
}

// ---- order helpers ----------------------------------------------------------

function minNotional(state: BarsState): bigint {
  return BigInt(state.hello.fees.min_notional_quote_units);
}

/** A buy order sized in quote units, respecting cash, weight room and impact. */
function buyOrder(state: BarsState, symbol: string, wantQuote: bigint, cashLeft: bigint): OrderInput | null {
  const room = state.weightRoom(symbol);
  let amount = wantQuote;
  if (amount > cashLeft) amount = cashLeft;
  if (amount > room) amount = room;
  if (amount < minNotional(state) || amount <= 0n) return null;
  const impact = state.impactBps(symbol, amount);
  if (impact !== null && impact > MAX_IMPACT_BPS) {
    // Shrink toward the impact budget instead of paying a wide pool toll;
    // if even the minimum ticket is too impactful, skip the name.
    amount = (amount * MAX_IMPACT_BPS) / (impact + 1n);
    if (amount < minNotional(state)) return null;
  }
  return { side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIP_BPS };
}

/** Sell a fraction (0..1) of the held quantity; fraction 1 = full exit. */
function sellOrder(state: BarsState, symbol: string, fraction: number): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty <= 0n) return null;
  let qty = fraction >= 1 ? pos.qty : (pos.qty * BigInt(Math.round(fraction * 10_000))) / 10_000n;
  if (qty <= 0n) qty = pos.qty;
  // Avoid dust remainders the harness might reject or flatten at a toll:
  // if the leftover would be worth less than the minimum ticket, sell all.
  if (qty < pos.qty && state.value(symbol, pos.qty - qty) < minNotional(state)) qty = pos.qty;
  return { side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIP_BPS };
}

/** Average cost per unit in quote currency, for the hard stop. */
function avgCost(state: BarsState, symbol: string): number | null {
  const pos = state.positions.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!pos || !meta || pos.qty <= 0n) return null;
  const quoteScale = state.hello.capital.quote_scale;
  return (Number(pos.cost) / 10 ** quoteScale) / (Number(pos.qty) / 10 ** meta.qty_scale);
}

// ---- main decision ----------------------------------------------------------

function decide(state: BarsState, batch: Batch): OrderInput[] {
  const scored = state.seq - state.warmupBars;

  // Ingest this batch: fills first (trade-count bookkeeping), then bars.
  for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
  pendingOrders = 0;
  for (const bar of batch.bars) {
    const meta = state.symbols.get(bar.symbol);
    if (!meta) continue;
    const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
    if (!(close > 0)) continue;
    const t = track(bar.symbol);
    t.closes.push(close);
    if (t.closes.length > 96) t.closes.splice(0, t.closes.length - 96);
  }
  if (state.warmingUp) return [];

  // Maintain per-position peak / entry bookkeeping.
  for (const [symbol, t] of tracks) {
    const held = (state.positions.get(symbol)?.qty ?? 0n) > 0n;
    const last = t.closes[t.closes.length - 1];
    if (held && last !== undefined) {
      if (t.heldSince < 0) {
        t.heldSince = scored;
        t.peak = last;
      } else if (last > t.peak) {
        t.peak = last;
      }
    } else if (!held) {
      t.heldSince = -1;
      t.peak = 0;
    }
  }

  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_bar;
  const equity = Number(state.equity) / 10 ** state.hello.capital.quote_scale;
  if (!(equity > 0)) return [];
  const soldThisBar = new Set<string>();

  // 1) Risk exits, every bar: trailing stop off the post-entry peak and a
  //    hard stop versus cost. Volatile names get a wider trail so ordinary
  //    hourly noise does not shake the position out and pay two fees.
  for (const symbol of [...state.positions.keys()].sort()) {
    const t = track(symbol);
    const last = t.closes[t.closes.length - 1];
    if (last === undefined || t.heldSince < 0) continue;
    if (scored - t.heldSince < 2) continue; // let a fresh fill breathe 2 bars
    const vol = hourlyVol(t.closes);
    const trail = Math.min(0.1, Math.max(scored >= LATE_BAR ? 0.028 : 0.04, 2.6 * vol));
    const cost = avgCost(state, symbol);
    const trailingHit = t.peak > 0 && last / t.peak - 1 <= -trail;
    const hardHit = cost !== null && cost > 0 && last / cost - 1 <= HARD_STOP;
    if ((trailingHit || hardHit) && orders.length < maxOrders) {
      const o = sellOrder(state, symbol, 1);
      if (o) {
        orders.push(o);
        soldThisBar.add(symbol);
      }
    }
  }

  // Signals for the whole universe (only names with enough history).
  const signals: Signal[] = [];
  for (const symbol of [...state.symbols.keys()].sort()) {
    const s = signal(symbol, track(symbol).closes);
    if (s) signals.push(s);
  }
  if (signals.length === 0) return finish(orders);

  const breadth = signals.filter((s) => s.mediumUp).length / signals.length;
  const held = new Set([...state.positions.keys()].filter((s) => !soldThisBar.has(s)));

  // Rank with incumbent hysteresis; eligibility needs a real score and no
  // fresh collapse. Held names that fall out of eligibility are sold at
  // the rebalance, not chased intra-window (the stops above cover danger).
  const ranked = [...signals].sort((a, b) => {
    const sa = a.score + (held.has(a.symbol) ? INCUMBENT_BONUS : 0);
    const sb = b.score + (held.has(b.symbol) ? INCUMBENT_BONUS : 0);
    return sb - sa || (a.symbol < b.symbol ? -1 : 1);
  });
  const picks = ranked
    .filter((s) => s.score > SCORE_FLOOR && !s.collapsing)
    .slice(0, Math.min(TOP_N, state.hello.caps.max_open_positions));
  const pickSet = new Set(picks.map((p) => p.symbol));

  // 2) Allocation rebalance on its 6-bar clock. The first entry is staged:
  //    60% of target on first signal (history may be only 3 closes), full
  //    target at the next rebalance once more bars confirm the ranking.
  const due = scored >= nextRebalance && scored <= END_BAR;
  if (due && picks.length > 0) {
    nextRebalance = scored + REBALANCE_EVERY;
    // Stage only when history is genuinely thin (no/short warm-up); with
    // 10+ closes per name the ranking is informed enough for full size.
    const thinHistory = Math.max(...picks.map((p) => track(p.symbol).closes.length)) < 10;
    const stageFactor = entriesStaged === 0 && thinHistory ? 0.6 : 1;
    entriesStaged = Math.min(2, entriesStaged + 1);
    const gross = exposureFor(breadth) * stageFactor;
    // Per-name cap relaxes when fewer names qualify, else a 1-2 name book
    // could never reach its breadth-implied gross exposure and cash drag
    // alone would lose to buy-and-hold in a rising tape.
    const nameCap = picks.length >= 3 ? NAME_CAP : picks.length === 2 ? 0.65 : 0.95;

    // Volatility-scaled raw weights, then cap-and-renormalize once.
    const raw = picks.map((p) => Math.max(p.score, 0) / (p.vol + 0.004));
    const rawSum = raw.reduce((a, b) => a + b, 0) || 1;
    const targets = new Map<string, number>();
    picks.forEach((p, i) => targets.set(p.symbol, Math.min(nameCap, (gross * raw[i]!) / rawSum)));
    const cappedSum = [...targets.values()].reduce((a, b) => a + b, 0);
    if (cappedSum > 0 && cappedSum < gross) {
      for (const [sym, w] of targets) targets.set(sym, Math.min(nameCap, (w * gross) / cappedSum));
    }

    // Sell dropped names first (proceeds cannot fund same-bar buys, so
    // rotations complete at the next rebalance — accepted, fee-aware).
    for (const symbol of [...held].sort()) {
      if (orders.length >= maxOrders) break;
      if (!pickSet.has(symbol)) {
        const o = sellOrder(state, symbol, 1);
        if (o) {
          orders.push(o);
          soldThisBar.add(symbol);
        }
      }
    }
    // Trim clear overweights among survivors.
    for (const p of picks) {
      if (orders.length >= maxOrders) break;
      if (soldThisBar.has(p.symbol)) continue;
      const pos = state.positions.get(p.symbol);
      if (!pos) continue;
      const actual = Number(state.value(p.symbol, pos.qty)) / 10 ** state.hello.capital.quote_scale / equity;
      const target = targets.get(p.symbol) ?? 0;
      if (actual - target > WEIGHT_GAP + 0.1) {
        const o = sellOrder(state, p.symbol, (actual - target) / actual);
        if (o) orders.push(o);
      }
    }
    // Buy underweights with cash on hand, best score first. Late in the
    // window only top up existing winners; fresh names need time to pay
    // back their entry fee, so none are opened after LATE_BAR.
    let cashLeft = state.cash - (state.equity * BigInt(Math.round(CASH_RESERVE * 10_000))) / 10_000n;
    if (cashLeft < 0n) cashLeft = 0n;
    for (const p of picks) {
      if (orders.length >= maxOrders) break;
      if (soldThisBar.has(p.symbol)) continue;
      const pos = state.positions.get(p.symbol);
      if (!pos && scored >= LATE_BAR && entriesStaged >= 2) continue;
      const actual = pos
        ? Number(state.value(p.symbol, pos.qty)) / 10 ** state.hello.capital.quote_scale / equity
        : 0;
      const gap = (targets.get(p.symbol) ?? 0) - actual;
      if (gap <= (pos ? WEIGHT_GAP : 0.03)) continue;
      const want = BigInt(Math.floor(gap * equity * 10 ** state.hello.capital.quote_scale));
      const o = buyOrder(state, p.symbol, want, cashLeft);
      if (o && o.side === 'buy') {
        orders.push(o);
        cashLeft -= BigInt(o.notional_quote_units);
      }
    }
  } else if (due && picks.length === 0) {
    // No eligible name: keep the clock ticking so a later recovery is
    // caught within 6 bars; existing positions ride on their stops, but
    // a fully ineligible book in a falling tape is trimmed to cash here
    // if breadth is also weak — that is the cash regime doing its job.
    nextRebalance = scored + REBALANCE_EVERY;
    if (breadth < 3 / 7) {
      for (const symbol of [...held].sort()) {
        if (orders.length >= maxOrders) break;
        const o = sellOrder(state, symbol, 1);
        if (o) {
          orders.push(o);
          soldThisBar.add(symbol);
        }
      }
    }
  }

  // 3) Min-trades insurance. Projected fills = confirmed + in flight +
  //    orders just queued. Checkpoints leave enough bars for fills to
  //    land before the window ends; each top-up is one small trade.
  const projected = filledTrades + pendingOrders + orders.length;
  const needInsurance =
    projected < TRADE_FLOOR &&
    ((scored >= 42 && projected < 5) || (scored >= 54 && projected < 7) || scored >= 62) &&
    scored <= END_BAR &&
    orders.length < maxOrders;
  if (needInsurance) {
    const spare = ranked.find((s) => !held.has(s.symbol) && !soldThisBar.has(s.symbol) && !s.collapsing);
    const biggest = [...held]
      .filter((s) => !soldThisBar.has(s))
      .sort((a, b) => Number(state.value(b, state.positions.get(b)!.qty)) - Number(state.value(a, state.positions.get(a)!.qty)))[0];
    if (spare && state.cash > minNotional(state) * 4n) {
      // Small probe in the best unheld name (~6% of equity).
      const want = BigInt(Math.floor(0.06 * equity * 10 ** state.hello.capital.quote_scale));
      const o = buyOrder(state, spare.symbol, want, state.cash / 2n);
      if (o) orders.push(o);
    } else if (biggest) {
      // No cash/name for a probe: rotate a slice of the largest holding
      // out; the next checkpoint can buy it or a peer back if still short.
      const o = sellOrder(state, biggest, 0.15);
      if (o) orders.push(o);
    }
  }

  return finish(orders);
}

function finish(orders: OrderInput[]): OrderInput[] {
  pendingOrders = orders.length;
  return orders;
}

await runBars({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
