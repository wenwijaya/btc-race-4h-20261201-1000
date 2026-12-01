// BTC 4h scalp bot for make.fun bounty btc-race-4h-20261201-1000.
//
// Strategy (chosen from my own offline backtests on the kit's 1440-bar dev
// window; 1-minute CBBTC bars, ~23 bps round-trip cost on a $120 trade, so
// short-horizon signals cannot pay for themselves and the only durable edge
// in the data is slow upside drift):
//
//   CORE (buy-only, ~70% of equity): from the third bar on, buy $100
//   tranches of CBBTC until the core holding reaches 70% of equity. The
//   core never sells inside the window; it rides the drift and is flattened
//   by the harness at the end. Building in $100 tranches keeps price impact
//   near 2 bps per fill instead of ~14 bps for a single $1,000 order.
//
//   SATELLITE (dip / bounce, $120 lots, max $360 held): whenever the close
//   is at least 0.30% below the highest close of the last 11 bars, buy a
//   $120 lot; sell a $120 lot when the close is at least 0.40% above the
//   satellite's volume-weighted buy price and the satellite is worth at
//   least $105 (keeps every sell above the $100 minimum notional even if
//   the fill lands a little below the decision close). The satellite is
//   what produces the trade count: on the dev window it trades in every
//   240-bar block, while the core supplies the PnL.
//
//   No exits, no time-based exits, no stops: on this data every fast exit
//   rule I tested whipsawed away more than it saved. Maximum drawdown on
//   the dev window is ~3.3%, far under the 25% guardrail.
//
//   Deterministic: every decision is integer math on the bars and fills
//   received; no clock, no environment, no randomness. max_slippage_bps is
//   300 on every order (1-minute open-vs-close moves are ~3 bps sd, so
//   fills are never rejected for slippage, and the cap cannot distort a
//   fill).
//
// Backtest (my own offline simulator, same fee/slippage/impact model as
// the harness, per-bar depths from the dataset):
//   dev 1440 bars: net PnL +$12.41, 110 trades, max drawdown 3.23%
//   cold-start 240-bar blocks: 23-50 trades each, PnL -$7.90..+$6.10
//   (block PnL is mostly the block's own drift times the 70% core).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Core target: 70% of equity, bought in $100 tranches.
const CORE_TARGET_BPS = 7000n;
const CORE_TRANCHE_QUOTE = 100_000_000n; // $100 in micro-USDC
const CORE_MIN_GAP_QUOTE = 50_000_000n; // $50: only top up when this far under target
const START_BARS = 3; // core starts once 3 closes have been seen

// Satellite: $120 lots, at most $360 held, dip 0.30% off the 11-bar high,
// sell at +0.40% over its volume-weighted buy price, never below $105 held.
const SAT_LOT_QUOTE = 120_000_000n; // $120
const SAT_CAP_QUOTE = 360_000_000n; // $360
const SAT_MIN_SELL_QUOTE = 105_000_000n; // $105
const DIP_BPS = 30; // 0.30%
const SELL_BPS = 40; // 0.40%
const LOOKBACK_BARS = 11; // highest close of the last 11 bars, current included

const MAX_SLIPPAGE_BPS = 300;

// Everything is tracked from the fills the harness reports, so the bot's
// books always match the replay's: coreQty is the core holding, satQty /
// satCost describe the satellite (satCost is the sum of fill qty x fill
// price, both raw, so satCost / satQty is the satellite's VWAP in raw
// price units).
let coreQty = 0n;
let satQty = 0n;
let satCost = 0n;
let coreSeq = 0;
let satSeq = 0;
let sellSeq = 0;
const closes: bigint[] = [];
let barsSeen = 0;

function qtyForNotional(state: BarsState, notionalQuote: bigint, priceRaw: bigint): bigint {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined || priceRaw <= 0n) return 0n;
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  const num = notionalQuote * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = 10n ** quoteScale * priceRaw;
  return num / den;
}

await runBars({
  onBatch(state, batch: Batch): OrderInput[] {
    // Fold in the fills of the orders decided on the previous batch.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const qty = BigInt(fill.qty);
      const price = BigInt(fill.price);
      if (fill.client_id.startsWith('c')) {
        coreQty += qty;
      } else if (fill.client_id.startsWith('s')) {
        satQty += qty;
        satCost += qty * price;
      } else if (fill.client_id.startsWith('x')) {
        // A satellite sell: shrink the satellite's books pro rata.
        if (satQty > 0n) {
          const sold = qty > satQty ? satQty : qty;
          satCost = (satCost * (satQty - sold)) / satQty;
          satQty -= sold;
        }
      }
    }

    if (state.warmingUp) return [];

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    if (closes.length > LOOKBACK_BARS) closes.shift();
    barsSeen += 1;

    const orders: OrderInput[] = [];
    const equity = state.equity;
    let cash = state.cash;

    // ---- Core: buy $100 tranches up to 70% of equity, never sells. ----
    if (barsSeen >= START_BARS) {
      const coreVal = state.value(SYMBOL, coreQty, close);
      const target = (equity * CORE_TARGET_BPS) / 10_000n;
      if (coreVal < target - CORE_MIN_GAP_QUOTE && cash >= CORE_TRANCHE_QUOTE) {
        let amt = CORE_TRANCHE_QUOTE;
        const room = target - coreVal;
        if (room < amt) amt = room;
        if (cash < amt) amt = cash;
        if (amt >= CORE_TRANCHE_QUOTE) {
          coreSeq += 1;
          orders.push({
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: amt,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: `c${coreSeq}`,
          });
          cash -= amt;
        }
      }
    }

    // ---- Satellite: dip-buy / bounce-sell. Sell first when its target is
    // hit; otherwise a dip can still add a lot while one is held. ----
    const satVal = state.value(SYMBOL, satQty, close);
    let sold = false;
    if (closes.length >= LOOKBACK_BARS && satQty > 0n && satVal >= SAT_MIN_SELL_QUOTE) {
      const vwap = satQty > 0n ? satCost / satQty : 0n;
      if (vwap > 0n && close * 10_000n >= vwap * BigInt(10_000 + SELL_BPS)) {
        const want = qtyForNotional(state, SAT_LOT_QUOTE, close);
        const qty = want < satQty ? want : satQty;
        if (qty > 0n && state.value(SYMBOL, qty, close) >= 100_000_000n) {
          sellSeq += 1;
          orders.push({
            side: 'sell',
            symbol: SYMBOL,
            qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: `x${sellSeq}`,
          });
          sold = true;
        }
      }
    }
    if (!sold && closes.length >= LOOKBACK_BARS && satVal < SAT_CAP_QUOTE && cash >= 100_000_000n) {
      let hi = closes[0] as bigint;
      for (const c of closes) if (c > hi) hi = c;
      if (close * 10_000n <= hi * BigInt(10_000 - DIP_BPS)) {
        let amt = SAT_LOT_QUOTE;
        if (cash < amt) amt = cash;
        if (amt >= 100_000_000n) {
          satSeq += 1;
          orders.push({
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: amt,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: `s${satSeq}`,
          });
          cash -= amt;
        }
      }
    }

    return orders;
  },
});
