// Synthetic backtest for the clean-hourly Solana bot.
//
// Spawns `node main.ts` and speaks the real bars-replay/v1 wire protocol:
// hello, then one batch per hourly bar, reading exactly one reply per
// batch. Orders decided on bar k fill at bar k+1's open with a 25 bps fee,
// 10 bps adverse slippage and constant-product impact against a $2M pool
// (SOL/USDC depth). Positions are flattened at the final close. Compared
// against buy-and-hold of the same tape. Deterministic seeded tapes across
// four regimes, with and without a 24-bar warm-up.
//
// Usage: node tools/backtest.ts

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const START_CASH = 10_000; // USDC
const FEE_BPS = 25;
const SLIP_BPS = 10;
const DEPTH = 2_000_000; // USDC pool depth
const BARS = 72; // scored window: 3 days of hourly bars
const PRICE_SCALE = 6;
const QTY_SCALE = 9;

// mulberry32 — tiny deterministic PRNG for tape generation only.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(rand: () => number): number {
  const u = Math.max(rand(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

type Regime = 'rising' | 'falling' | 'chopping' | 'crash-recover';
function makeTape(regime: Regime, seed: number, warmup: number): number[] {
  const rand = rng(seed);
  const total = warmup + BARS;
  const closes: number[] = [];
  let p = 180; // SOL-ish start
  for (let i = 0; i < total; i++) {
    const frac = i / total;
    let drift = 0;
    let vol = 0.008;
    if (regime === 'rising') drift = 0.0022;
    if (regime === 'falling') drift = -0.0022;
    if (regime === 'chopping') {
      drift = 0.004 * Math.sin(i / 5.5);
      vol = 0.009;
    }
    if (regime === 'crash-recover') {
      drift = frac < 0.35 ? -0.006 : 0.0045;
      vol = frac < 0.35 ? 0.016 : 0.01;
    }
    p *= Math.exp(drift + vol * gauss(rand));
    closes.push(p);
  }
  return closes;
}

interface Result {
  pnl: number;
  bhPnl: number;
  trades: number;
  maxDd: number;
  replies: string[];
}

async function runBot(closes: number[], warmup: number): Promise<Result> {
  const child = spawn('node', ['main.ts'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  const iter = lines[Symbol.asyncIterator]();
  const replies: string[] = [];

  const send = (obj: unknown) => child.stdin.write(JSON.stringify(obj) + '\n');
  send({
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '42',
    symbols: [{ symbol: 'SOL', mint: 'So11111111111111111111111111111111111111112', price_scale: PRICE_SCALE, qty_scale: QTY_SCALE }],
    capital: { quote: 'USDC', quote_scale: 6, quote_units: String(START_CASH * 1e6) },
    bar_interval: '1h',
    first_close_ms: 1766534400000,
    caps: { max_open_positions: 4, max_orders_per_bar: 8, max_weight_bps: 10000, shorts: false, leverage: false },
    fees: { fee_bps: FEE_BPS, slippage_bps: SLIP_BPS, min_notional_quote_units: '1000000' },
    latency_bars: 1,
    ...(warmup > 0 ? { warmup_bars: warmup } : {}),
  });

  let cash = START_CASH; // USDC float; raw units only on the wire
  let qty = 0; // SOL float
  let cost = 0;
  let trades = 0;
  let peak = START_CASH;
  let maxDd = 0;
  let pending: { side: string; notional?: number; qty?: number; decided: number }[] = [];

  const raw = (usdc: number) => String(Math.round(usdc * 1e6));
  const rawPrice = (p: number) => String(Math.round(p * 10 ** PRICE_SCALE));
  const rawQty = (q: number) => String(Math.round(q * 10 ** QTY_SCALE));
  const depthRaw = String(DEPTH * 1e6);

  for (let seq = 0; seq < closes.length; seq++) {
    const open = seq === 0 ? closes[0] : closes[seq - 1];
    const close = closes[seq];
    const fills: unknown[] = [];

    // Fill pending orders at this bar's open.
    for (const o of pending) {
      if (seq < warmup || seq === closes.length - 1 && o.decided === seq) {
        // (warmup/after-end handled by rejection below when decided there)
      }
      if (o.side === 'buy' && o.notional !== undefined) {
        const spend = Math.min(o.notional, cash);
        if (spend < 1) {
          fills.push({ client_id: 'x', symbol: 'SOL', side: 'buy', status: 'rejected', reason: 'insufficient_cash', decided_bar: o.decided, fill_bar: seq, price: '0', qty: '0', notional_quote_units: '0', fee_quote_units: '0' });
          continue;
        }
        const fee = (spend * FEE_BPS) / 10_000;
        const impact = 1 + (spend - fee) / DEPTH;
        const px = open * (1 + SLIP_BPS / 10_000) * impact;
        const got = (spend - fee) / px;
        cash -= spend;
        qty += got;
        cost += spend;
        trades++;
        fills.push({ client_id: 'x', symbol: 'SOL', side: 'buy', status: 'filled', reason: null, decided_bar: o.decided, fill_bar: seq, price: rawPrice(px), qty: rawQty(got), notional_quote_units: raw(spend), fee_quote_units: raw(fee) });
      } else if (o.side === 'sell' && o.qty !== undefined) {
        const sellQty = Math.min(o.qty, qty);
        if (sellQty <= 0) {
          fills.push({ client_id: 'x', symbol: 'SOL', side: 'sell', status: 'rejected', reason: 'insufficient_position', decided_bar: o.decided, fill_bar: seq, price: '0', qty: '0', notional_quote_units: '0', fee_quote_units: '0' });
          continue;
        }
        const grossAtOpen = sellQty * open;
        const impact = 1 + grossAtOpen / DEPTH;
        const px = (open * (1 - SLIP_BPS / 10_000)) / impact;
        const gross = sellQty * px;
        const fee = (gross * FEE_BPS) / 10_000;
        cash += gross - fee;
        cost *= qty > 0 ? (qty - sellQty) / qty : 0;
        qty -= sellQty;
        trades++;
        fills.push({ client_id: 'x', symbol: 'SOL', side: 'sell', status: 'filled', reason: null, decided_bar: o.decided, fill_bar: seq, price: rawPrice(px), qty: rawQty(sellQty), notional_quote_units: raw(gross), fee_quote_units: raw(fee) });
      }
    }
    pending = [];

    const equity = cash + qty * close;
    if (seq >= warmup) {
      peak = Math.max(peak, equity);
      maxDd = Math.max(maxDd, 1 - equity / peak);
    }

    send({
      type: 'batch',
      seq,
      t: 1766534400000 + seq * 3_600_000,
      bars: [{
        symbol: 'SOL', t: 1766534400000 + seq * 3_600_000,
        o: rawPrice(open), h: rawPrice(Math.max(open, close) * 1.001),
        l: rawPrice(Math.min(open, close) * 0.999), c: rawPrice(close),
        v: null, o_depth: [depthRaw], c_depth: [depthRaw],
      }],
      fills,
      account: {
        cash_quote_units: raw(cash),
        positions: qty > 1e-9 ? [{ symbol: 'SOL', qty: rawQty(qty), cost_quote_units: raw(cost) }] : [],
        equity_quote_units: raw(equity),
      },
    });

    const { value, done } = await iter.next();
    if (done) throw new Error(`bot exited early at seq ${seq}`);
    replies.push(value as string);
    const reply = JSON.parse(value as string);
    if (reply.seq !== seq) throw new Error(`reply seq ${reply.seq} != ${seq}`);
    if (seq >= warmup && seq < closes.length - 1) {
      for (const o of reply.orders) {
        if (o.side === 'buy') pending.push({ side: 'buy', notional: Number(BigInt(o.notional_quote_units)) / 1e6, decided: seq });
        else pending.push({ side: 'sell', qty: Number(BigInt(o.qty)) / 10 ** QTY_SCALE, decided: seq });
      }
    }
  }

  // Flatten at final close.
  const finalClose = closes[closes.length - 1];
  if (qty > 0) {
    const gross = qty * finalClose * (1 - SLIP_BPS / 10_000);
    cash += gross - (gross * FEE_BPS) / 10_000;
    qty = 0;
  }
  send({
    type: 'done', seq: closes.length, reason: 'end_of_data',
    account: { cash_quote_units: raw(cash), positions: [], equity_quote_units: raw(cash) },
  });
  child.stdin.end();
  await new Promise((r) => child.on('close', r));

  const bhStart = closes[warmup];
  const bhPnl = START_CASH * (finalClose / bhStart - 1);
  return { pnl: cash - START_CASH, bhPnl, trades, maxDd, replies };
}

const regimes: Regime[] = ['rising', 'falling', 'chopping', 'crash-recover'];
let totBot = 0, totBh = 0, minTrades = Infinity, worstDd = 0;
for (const regime of regimes) {
  let bot = 0, bh = 0;
  for (let i = 0; i < 5; i++) {
    const warmup = i % 2 === 0 ? 24 : 0;
    const closes = makeTape(regime, 1000 + i * 77 + regime.length * 131, warmup);
    const r = await runBot(closes, warmup);
    bot += r.pnl; bh += r.bhPnl;
    minTrades = Math.min(minTrades, r.trades);
    worstDd = Math.max(worstDd, r.maxDd);
    console.log(`${regime} tape${i} warmup=${warmup} bot $${r.pnl.toFixed(2)} bh $${r.bhPnl.toFixed(2)} trades ${r.trades} maxDD ${(r.maxDd * 100).toFixed(2)}%`);
  }
  console.log(`== ${regime}: bot $${bot.toFixed(2)} vs BH $${bh.toFixed(2)}`);
  totBot += bot; totBh += bh;
}
console.log(`TOTAL bot $${totBot.toFixed(2)} vs BH $${totBh.toFixed(2)} | min trades ${minTrades} | worst maxDD ${(worstDd * 100).toFixed(2)}%`);

// Determinism: same tape twice, byte-identical replies.
const tape = makeTape('chopping', 4242, 24);
const a = await runBot(tape, 24);
const b = await runBot(tape, 24);
console.log(`determinism: ${JSON.stringify(a.replies) === JSON.stringify(b.replies) ? 'byte-identical' : 'MISMATCH'}`);
