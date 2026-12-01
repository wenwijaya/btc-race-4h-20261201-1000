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
//   is at least 0.25% below the highest close of the last 15 bars, buy a
//   $120 lot; sell the oldest lot when the close is at least 0.55% above
//   that lot's buy price, or when the lot has been held 50 bars without
//   hitting its target (a lot bought into a falling market would otherwise
//   sit underwater for hundreds of bars with its cash stranded below the
//   $100 minimum). Every sell is at least $105 at the decision close, so
//   it stays above the $100 minimum notional even if the fill lands a
//   little below the decision close. The satellite is what produces the
//   trade count, while the core supplies the PnL. The parameters were
//   chosen from a sweep over the dev window with a faithful local replay
//   (same fill model as the harness): 50 bars / 0.25% / 15 bars / 0.55%
//   was the combination whose worst 240-bar block still cleared 20
//   trades while keeping the PnL comfortably positive; shorter holds and
//   smaller dips churned the PnL away, longer holds stalled the count.
//
//   No stops, no core exits: on this data every fast exit rule I tested
//   whipsawed away more than it saved. Maximum drawdown on the dev window
//   is ~3.3%, far under the 25% guardrail.
//
//   Deterministic: every decision is integer math on the bars and fills
//   received; no clock, no environment, no randomness. max_slippage_bps is
//   300 on every order (1-minute open-vs-close moves are ~3 bps sd, so
//   fills are never rejected for slippage, and the cap cannot distort a
//   fill).
//
// Dev grade (kit grade-local, process driver): net PnL +$23.11, 37 trades,
// max drawdown 3.05%, fees $2.11, 0 rejected, regrade reproduced byte for
// byte — that was the earlier version without the satellite time exit.
// The time exit plus the retuned parameters were validated with the local
// replay first: 141 trades, every 240-bar block 21-27 trades, replay net
// PnL +$9.03, max drawdown 3.29%. The final grade-local numbers for this
// commit are in RUN_LOG.md.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Core target: 70% of equity, bought in $100 tranches.
const CORE_TARGET_BPS = 7000n;
const CORE_TRANCHE_QUOTE = 100_000_000n; // $100 in micro-USDC
const CORE_MIN_GAP_QUOTE = 50_000_000n; // $50: only top up when this far under target
const START_BARS = 3; // core starts once 3 closes have been seen

// Satellite: $120 lots, at most $360 held, dip 0.25% off the 15-bar high,
// sell at +0.55% over the oldest lot's buy price, never below $105 held.
const SAT_LOT_QUOTE = 120_000_000n; // $120
const SAT_CAP_QUOTE = 360_000_000n; // $360
const SAT_MIN_SELL_QUOTE = 105_000_000n; // $105
const DIP_BPS = 25; // 0.25%
const SELL_BPS = 55; // 0.55%
const LOOKBACK_BARS = 15; // highest close of the last 15 bars, current included
// A satellite lot that has not bounced to its target within this many bars
// is sold anyway: without a time exit a lot bought into a falling market
// can sit underwater for hundreds of bars, its cash stranded below the
// $100 minimum and the satellite stalled (on the dev window two lots
// bought at bar 178 never sold again for 780 bars). The exit costs a
// little when it fires, but it keeps the satellite cycling and the trade
// count up in every regime.
const SAT_MAX_HOLD_BARS = 50;

const MAX_SLIPPAGE_BPS = 300;

// Everything is tracked from the fills the harness reports, so the bot's
// books always match the replay's. The core never sells, so only the
// satellite needs lot tracking: satLots is a queue of the satellite's lots
// in buy order, each with its fill quantity, fill price and fill bar. A
// sell always disposes of the oldest lot first, so the queue is exact and
// no partial-lot stub can ever block a later sell.
let coreQty = 0n;
const satLots: { qty: bigint; px: bigint; seq: number }[] = [];
let coreSeq = 0;
let satSeq = 0;
let sellSeq = 0;
const closes: bigint[] = [];
let barsSeen = 0;

function satQty(): bigint {
  let total = 0n;
  for (const lot of satLots) total += lot.qty;
  return total;
}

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
        // The lot's buy bar is this batch's seq: the harness reports a
        // fill in the batch of the bar at whose open it filled, so
        // batch.seq IS the fill bar's index. Do NOT use fill.fill_bar
        // here: the protocol carries it as a BarTime (the bar's close
        // timestamp in ms, ~1.8e12), so batch.seq - fill.fill_bar would
        // be hugely negative and the hold-age check below would never
        // fire — that is exactly how the first version of this bot
        // stalled in the real harness while the local replay (which fed
        // fill_bar as the bar index) showed the exit working.
        satLots.push({ qty, px: price, seq: batch.seq });
      } else if (fill.client_id.startsWith('x')) {
        // A satellite sell: consume the oldest lots first.
        let left = qty;
        while (left > 0n && satLots.length > 0) {
          const first = satLots[0] as { qty: bigint; px: bigint; seq: number };
          if (first.qty <= left) {
            left -= first.qty;
            satLots.shift();
          } else {
            first.qty -= left;
            left = 0n;
          }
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

    // ---- Satellite: dip-buy / bounce-sell. Sell the oldest lot when its
    // target is hit or when it has been held too long; otherwise a dip can
    // still add a lot while one is held. ----
    const heldQty = satQty();
    const satVal = state.value(SYMBOL, heldQty, close);
    let sold = false;
    if (closes.length >= LOOKBACK_BARS && satLots.length > 0 && satVal >= SAT_MIN_SELL_QUOTE) {
      const oldest = satLots[0] as { qty: bigint; px: bigint; seq: number };
      const ripe = close * 10_000n >= oldest.px * BigInt(10_000 + SELL_BPS);
      const stale = batch.seq - oldest.seq >= SAT_MAX_HOLD_BARS;
      if (ripe || stale) {
        // Sell whole lots from the front until the sale is worth at least
        // $105. Selling a fixed $120 worth instead would leave a stub
        // behind whenever the price moved (the lot holds a fixed quantity,
        // not a fixed value), and a stub under $100 can never be sold on
        // its own, so it would block every later sale.
        let qty = 0n;
        for (const lot of satLots) {
          qty += lot.qty;
          if (state.value(SYMBOL, qty, close) >= SAT_MIN_SELL_QUOTE) break;
        }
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
