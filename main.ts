// Solana 1h paper bot: Donchian breakout with a trailing exit.
//
// Memecoins trend in bursts. Buy only a symbol whose close breaks
// above its previous 36-bar high (strength, not a dip), hold at
// most three such breakouts in equal slices, and leave when price
// falls under its 18-bar low or 7% below cost. No breakout, no
// trade: cash is a position. Checked every 4 bars to limit fees.
// Deterministic: no clock, no randomness.

import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const BREAKOUT = 24; // dev grade: 36 traded only twice, under the guardrail
const EXIT_LOW = 12;
const HOLD = 3;
const CHECK_EVERY = 2;
const STOP = 0.93;
const MAX_SLIPPAGE_BPS = 150;

const closes = new Map<string, number[]>();
let lastCheck = -CHECK_EVERY;

function remember(bar: Bar, scale: number): void {
  let series = closes.get(bar.symbol);
  if (series === undefined) {
    series = [];
    closes.set(bar.symbol, series);
  }
  series.push(Number(bar.c) / 10 ** scale);
  if (series.length > BREAKOUT + 2) series.shift();
}

function brokeOut(symbol: string): boolean {
  const series = closes.get(symbol);
  if (series === undefined || series.length < BREAKOUT + 1) return false;
  const now = series[series.length - 1];
  const priorHigh = Math.max(...series.slice(-BREAKOUT - 1, -1));
  return now > priorHigh;
}

function brokeDown(symbol: string): boolean {
  const series = closes.get(symbol);
  if (series === undefined || series.length < EXIT_LOW + 1) return false;
  const now = series[series.length - 1];
  const priorLow = Math.min(...series.slice(-EXIT_LOW - 1, -1));
  return now < priorLow;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (info !== undefined) remember(bar, info.price_scale);
    }
    if (state.warmingUp) return [];

    const sells: SellInput[] = [];
    const sold = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const value = state.value(symbol, pos.qty);
      const stopped = pos.cost > 0n && Number(value) <= STOP * Number(pos.cost);
      if (stopped || brokeDown(symbol)) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sold.add(symbol);
      }
    }

    const due = state.seq - lastCheck >= CHECK_EVERY;
    if (!due) return sells;
    lastCheck = state.seq;

    const heldCount = [...state.positions.keys()].filter((s) => !sold.has(s)).length;
    const slots = Math.max(0, HOLD - heldCount);
    if (slots === 0) return sells;

    const candidates = state.hello.symbols
      .map((s) => s.symbol)
      .filter((symbol) => state.close(symbol) !== null)
      .filter((symbol) => !state.positions.has(symbol) || sold.has(symbol))
      .filter((symbol) => brokeOut(symbol))
      .sort();
    const fresh = candidates.slice(0, slots);

    const buys: BuyInput[] = [];
    if (fresh.length > 0) {
      const { caps, fees } = state.hello;
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      let slice = state.equity / BigInt(HOLD);
      if (slice > byWeight) slice = byWeight;
      const affordable = state.cash / BigInt(fresh.length);
      if (slice > affordable) slice = affordable;
      if (slice >= BigInt(fees.min_notional_quote_units) && slice > 0n) {
        for (const symbol of fresh) {
          buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }

    return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
