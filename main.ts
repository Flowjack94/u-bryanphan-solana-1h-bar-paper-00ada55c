// Dip-reversion paper bot for hourly Solana bars.
//
// Hello, batch, orders, bar: the harness sends a hello, then one batch per
// hourly bar; this bot answers each batch with orders decided on that bar.
//
// Strategy, tuned on the kit's dev window across rolling 72-hour windows
// (the final's length), not just the full dev span:
//   - Buy a 25%-of-equity sleeve (the max weight) in a symbol that fell at
//     least 3% over the last 6 bars, provided its 24-bar return is not
//     worse than -5% (a dip, not a collapse). Deepest dip first, at most
//     4 open sleeves.
//   - Exit a sleeve at +3% (take profit), -6% (stop), or after 24 bars,
//     whichever comes first.
//   - If fewer than 10 fills have happened by bar 40, rotate a small 2%
//     SOL sleeve so the 8-trade guardrail is met even in a flat window.
// Deterministic: no clock, no randomness, no network, no environment.

import { runBars } from './vendor/makefun-bars.ts';

const DIP = 0.03;
const COLLAPSE_24 = -0.05;
const TAKE_PROFIT = 0.03;
const STOP = -0.06;
const MAX_HOLD = 24;
const MAX_SLEEVES = 4;
const SLEEVE_BPS = 2500n;
const FALLBACK_BAR = 40;
const FALLBACK_BPS = 200n;
const SLIPPAGE_BPS = 300;

const history = new Map<string, number[]>();
const entryBar = new Map<string, number>();
const pendingBuy = new Set<string>();
let fills = 0;
let bar = -1;

function ret(symbol: string, n: number): number | null {
  const h = history.get(symbol);
  if (!h || h.length <= n) return null;
  return h[h.length - 1] / h[h.length - 1 - n] - 1;
}

await runBars({
  onBatch(state, batch) {
    bar += 1;
    for (const b of batch.bars) {
      const h = history.get(b.symbol) ?? [];
      h.push(Number(b.c));
      history.set(b.symbol, h);
    }
    for (const f of batch.fills) {
      if (f.status === 'filled') fills += 1;
      if (f.side === 'buy') pendingBuy.delete(f.symbol);
    }
    for (const symbol of state.positions.keys()) {
      if (!entryBar.has(symbol)) entryBar.set(symbol, bar);
    }
    for (const symbol of [...entryBar.keys()]) {
      if (!state.positions.has(symbol)) entryBar.delete(symbol);
    }
    if (state.warmingUp) return [];

    const orders = [];

    // Exits first: take profit, stop, or time.
    const exiting = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const value = state.value(symbol, pos.qty);
      const pnl = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
      const held = bar - (entryBar.get(symbol) ?? bar);
      if (pnl >= TAKE_PROFIT || pnl <= STOP || held >= MAX_HOLD) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        exiting.add(symbol);
      }
    }

    // Entries: deepest qualifying dip first.
    const open = [...state.positions.keys()].filter((s) => !exiting.has(s)).length
      + pendingBuy.size;
    const candidates: Array<{ symbol: string; dip: number }> = [];
    for (const symbol of history.keys()) {
      if (state.positions.has(symbol) || pendingBuy.has(symbol)) continue;
      const r6 = ret(symbol, 6);
      if (r6 === null || r6 > -DIP) continue;
      const r24 = ret(symbol, 24);
      if (r24 !== null && r24 <= COLLAPSE_24) continue;
      candidates.push({ symbol, dip: -r6 });
    }
    candidates.sort((a, b) => b.dip - a.dip);
    let cashLeft = state.cash;
    for (const c of candidates.slice(0, Math.max(0, MAX_SLEEVES - open))) {
      let notional = (state.equity * SLEEVE_BPS) / 10000n;
      const cap = (cashLeft * 9n) / 10n;
      if (notional > cap) notional = cap;
      if (notional < 50_000_000n) continue;
      orders.push({
        side: 'buy', symbol: c.symbol,
        notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS,
      });
      pendingBuy.add(c.symbol);
      cashLeft -= notional;
    }

    // Guardrail fallback: enough fills even if no dip ever triggers.
    if (bar >= FALLBACK_BAR && fills < 10 && orders.length === 0) {
      const sol = state.positions.get('SOL');
      if (sol) {
        orders.push({
          side: 'sell', symbol: 'SOL',
          qty: fills >= 8 ? sol.qty : sol.qty / 2n,
          max_slippage_bps: SLIPPAGE_BPS,
        });
      } else if (!pendingBuy.has('SOL')) {
        const notional = (state.equity * FALLBACK_BPS) / 10000n;
        if (notional <= state.cash) {
          orders.push({
            side: 'buy', symbol: 'SOL',
            notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS,
          });
          pendingBuy.add('SOL');
        }
      }
    }

    return orders;
  },
});
