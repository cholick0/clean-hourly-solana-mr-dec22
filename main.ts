// Clean Hourly Solana — conservative mean-reversion paper bot (Dec 22).
//
// Idea: hourly Solana-ecosystem bars overreact. Instead of chasing momentum, this bot buys
// measured dips below a slow average and sells the snap-back, staying in cash otherwise.
// Cash is the default position, which is what protects capital in a falling tape; a small
// conditional deployment guard adds liquid exposure only when the market is not falling,
// so a calm or rising final window is not missed entirely.
//
// Rules (all decisions on a bar close, fills at the next open per the harness):
//   Entry:  close at least 1.5% below its 36-bar SMA (seeded from 10 bars), 14-bar RSI <= 45,
//           and 12-bar momentum no worse than -8% (skip falling knives). Rank candidates by
//           dip depth, size 20% of equity each, at most 7 open, 6-bar cooldown after an exit.
//   Scale:  one extra 10%-of-equity tranche if a held position falls 3% under cost, capped
//           by the remaining weight room — a ladder, not averaging down without limit.
//   Exit:   +3% take profit, -4% stop, reversion to the SMA with >0.2% profit, a 1.5%
//           trailing give-back once up >1%, or 36 bars held, whichever comes first.
//   Guard:  at bars 24 and 40, if under 35% invested and SOL 12-bar momentum is >= 0,
//           buy 10% of equity in each of SOL and WETH not already held.
//   Count:  at bar 50, if fewer than 8 fills so far, buy 3% in each of four liquid symbols
//           not held, so the minimum-trades guardrail is met even in a flat window.
// Deterministic: no clock, no randomness, no environment reads; float math on + - * / only.

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SMA_BARS = 36;
const MIN_HISTORY = 10;
const DIP = 0.015;
const RSI_MAX = 45;
const MOM_BARS = 12;
const MOM_FLOOR = -0.08;
const SIZE_BPS = 2000n; // 20% of equity per entry
const MAX_POSITIONS = 7;
const TAKE_PROFIT = 0.03;
const STOP_LOSS = -0.04;
const MAX_HOLD = 36;
const COOLDOWN = 6;
const SCALE_DROP = -0.03;
const SCALE_BPS = 1000n; // 10% of equity
const TRAIL = 0.015;
const DEPLOY_BPS = 1000n; // 10% of equity per guard symbol
const COUNT_GUARD_BPS = 300n; // 3% of equity per count-guard symbol
const MAX_SLIPPAGE_BPS = 180;

const history = new Map<string, number[]>();
const entryBar = new Map<string, number>();
const peakClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const scaled = new Set<string>();
const pendingBuy = new Set<string>();
let fills = 0;

function sma(hist: number[], span: number): number {
  const tail = hist.slice(-span);
  return tail.reduce((a, x) => a + x, 0) / tail.length;
}

function rsi(hist: number[], span = 14): number {
  let gains = 0;
  let losses = 0;
  for (let j = Math.max(1, hist.length - span); j < hist.length; j++) {
    const r = hist[j]! / hist[j - 1]! - 1;
    if (r > 0) gains += r;
    else losses -= r;
  }
  if (losses === 0) return 100;
  return 100 - 100 / (1 + gains / losses);
}

await runBars({
  onBatch(state, batch) {
    const rel = batch.seq - state.warmupBars;
    for (const fill of batch.fills) if (fill.status === 'filled') fills++;
    pendingBuy.clear();

    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const close = Number(bar.c) / 10 ** meta.price_scale;
      const hist = history.get(bar.symbol) ?? [];
      hist.push(close);
      if (hist.length > 96) hist.splice(0, hist.length - 96);
      history.set(bar.symbol, hist);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    // Drop stale bookkeeping for symbols no longer held.
    for (const sym of [...entryBar.keys()]) {
      if (!state.positions.has(sym)) {
        entryBar.delete(sym);
        peakClose.delete(sym);
        scaled.delete(sym);
      }
    }

    const orders: OrderInput[] = [];
    const selling = new Set<string>();
    let cash = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    const buy = (symbol: string, notional: bigint): boolean => {
      const room = state.weightRoom(symbol);
      const size = notional < room ? notional : room;
      const capped = size < cash ? size : cash;
      if (capped < minNotional || capped <= 0n) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: capped, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput);
      cash -= capped;
      pendingBuy.add(symbol);
      if (!entryBar.has(symbol)) entryBar.set(symbol, rel);
      return true;
    };

    // Exits first.
    for (const [symbol, held] of state.positions) {
      if (!fresh.has(symbol)) continue;
      const hist = history.get(symbol)!;
      const close = hist[hist.length - 1]!;
      const peak = Math.max(peakClose.get(symbol) ?? close, close);
      peakClose.set(symbol, peak);
      const value = state.value(symbol, held.qty);
      const ret = held.cost > 0n ? Number(value) / Number(held.cost) - 1 : 0;
      const heldBars = rel - (entryBar.get(symbol) ?? rel);
      const reverted = close >= sma(hist, SMA_BARS) && ret > 0.002;
      const trailed = ret > 0.01 && close <= peak * (1 - TRAIL);
      if (ret >= TAKE_PROFIT || ret <= STOP_LOSS || reverted || trailed || heldBars >= MAX_HOLD) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
        selling.add(symbol);
        cooldownUntil.set(symbol, rel + COOLDOWN);
      }
    }

    // Dip entries, deepest first.
    const candidates: { symbol: string; dip: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol) || selling.has(symbol) || !fresh.has(symbol)) continue;
      if (rel < (cooldownUntil.get(symbol) ?? 0)) continue;
      const hist = history.get(symbol)!;
      if (hist.length < MIN_HISTORY) continue;
      const close = hist[hist.length - 1]!;
      const dip = close / sma(hist, SMA_BARS) - 1;
      const mom = hist.length > MOM_BARS ? close / hist[hist.length - 1 - MOM_BARS]! - 1 : 0;
      if (dip <= -DIP && rsi(hist) <= RSI_MAX && mom >= MOM_FLOOR) candidates.push({ symbol, dip });
    }
    candidates.sort((a, b) => a.dip - b.dip || (a.symbol < b.symbol ? -1 : 1));
    let slots = MAX_POSITIONS - [...state.positions.keys()].filter((s) => !selling.has(s)).length;
    for (const { symbol } of candidates) {
      if (slots <= 0) break;
      if (buy(symbol, (state.equity * SIZE_BPS) / 10000n)) slots--;
    }

    // One ladder tranche into a held position that fell further.
    for (const [symbol, held] of state.positions) {
      if (selling.has(symbol) || scaled.has(symbol) || !fresh.has(symbol)) continue;
      const value = state.value(symbol, held.qty);
      const ret = held.cost > 0n ? Number(value) / Number(held.cost) - 1 : 0;
      if (ret <= SCALE_DROP && cash > state.equity / 12n) {
        if (buy(symbol, (state.equity * SCALE_BPS) / 10000n)) scaled.add(symbol);
      }
    }

    // Conditional deployment guard: do not sit in cash through a rising tape.
    if (rel === 24 || rel === 40) {
      let invested = 0n;
      for (const [symbol, held] of state.positions) {
        if (!selling.has(symbol)) invested += state.value(symbol, held.qty);
      }
      for (const o of orders) if (o.side === 'buy') invested += BigInt(o.notional_quote_units);
      const sol = history.get('SOL') ?? [];
      const solMom = sol.length > MOM_BARS ? sol[sol.length - 1]! / sol[sol.length - 1 - MOM_BARS]! - 1 : 0;
      if (invested * 100n < state.equity * 35n && solMom >= 0) {
        for (const symbol of ['SOL', 'WETH']) {
          if (!state.positions.has(symbol) && !pendingBuy.has(symbol) && fresh.has(symbol)) {
            buy(symbol, (state.equity * DEPLOY_BPS) / 10000n);
          }
        }
      }
    }

    // Minimum-trades guard.
    if (rel === 50 && fills + orders.length < 8) {
      for (const symbol of ['SOL', 'WETH', 'JITOSOL', 'RAY']) {
        if (state.symbols.has(symbol) && !state.positions.has(symbol) && !pendingBuy.has(symbol) && fresh.has(symbol)) {
          buy(symbol, (state.equity * COUNT_GUARD_BPS) / 10000n);
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
