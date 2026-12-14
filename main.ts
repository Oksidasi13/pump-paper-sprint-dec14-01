// Pump.fun 6H Paper Sprint (Dec 14) — deterministic paper-trading bot.
//
// Protocol: agent-fun/replay/v2. The harness sends one `hello`, then a
// `batch` of pump.fun bonding-curve events per slot; this program replies
// with paper `orders` on stdout. Paper money only: no keys, no signing,
// no network, no real funds. Slots are the only clock and there is no
// randomness, so two runs over the same replay are byte-identical.
//
// Design (the graded window is six hours that do not exist yet, so every
// rule favours robustness over fitting the dev tape):
//
//   Two timeframes must agree. A coin is only bought when its ~10-minute
//   drift and its ~100-second flow point the same way: gentle long rise,
//   buy-leaning but not euphoric short flow, many distinct buyers, no
//   single wallet dominating either side, creator still holding, price
//   not collapsed off its peak. That is the CORE sleeve, the profit
//   engine. A younger, hotter variant (IGNITION) is allowed only in
//   small size: minutes old, already several SOL of real reserves from
//   a broad buyer base with almost no selling.
//
//   Sizing is risk-based, not fixed: ticket scales with signal quality,
//   is capped by curve impact (a fraction of real reserves, well inside
//   the harness cap), shrinks when the coin's print-to-print volatility
//   is high, and is throttled portfolio-wide by a heat cap and an
//   equity-drawdown brake.
//
//   Exits are staged and mechanical: bank part of the position into
//   strength, move the stop to roughly breakeven, trail the remainder,
//   and leave immediately on creator selling, reserve drain, a flow
//   flip to mostly sells, staleness, or a time stop. One shot per mint.
//
//   Guardrail pacing: the bar is a >=0.01 SOL round trip on >=20 coins
//   with drawdown <=50%. Distinct coins are paced against elapsed
//   slots toward a 26-coin buffer; only when pacing falls behind do
//   tiny QUALIFIER tickets on looser (never rug-blind) filters feed
//   the count. Once the buffer is banked, qualifiers switch off.

import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000;

// ---- windows (slots; ~2.5 slots/second) ----------------------------------
const SHORT_SLOTS = 240; // ~100 seconds of flow
const LONG_SLOTS = 1500; // ~10 minutes of drift
const KEEP_SLOTS = LONG_SLOTS + 900; // tape retention per mint
const FRESH_SLOTS = 300; // candidate must have traded this recently
const STALE_SLOTS = 700; // held coin silent this long: leave

// ---- portfolio risk --------------------------------------------------------
const CASH_FLOOR_SOL = 1.25; // last paper SOL stays uncommitted
const HEAT_CAP_SOL = 2.2; // max summed cost of open positions
const MAX_BUYS_PER_BATCH = 2; // no correlated burst entries
const MAX_IGNITION_OPEN = 1;
const MIN_TICKET_SOL = 0.015; // below this, fees eat the trade
const IMPACT_CAP = 0.009; // ticket <= 0.9% of real reserves (cap is 1%)

// ---- sleeves ----------------------------------------------------------------
type Sleeve = "core" | "ignition" | "qualifier";

interface SleeveRules {
  baseTicket: number;
  maxTicket: number;
  partialAt: number; // return that banks PARTIAL_FRACTION
  hardTakeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailGiveback: number;
  timeStopSlots: number;
  buySlippageBps: number;
}

const PARTIAL_FRACTION = 0.35;
const RULES: Record<Sleeve, SleeveRules> = {
  core: {
    baseTicket: 0.5, maxTicket: 0.55, partialAt: 0.55,
    hardTakeProfit: 0.85, stopLoss: -0.1, trailArm: 0.25,
    trailGiveback: 0.15, timeStopSlots: 3000, buySlippageBps: 700,
  },
  ignition: {
    baseTicket: 0.05, maxTicket: 0.08, partialAt: 0.7,
    hardTakeProfit: 1.2, stopLoss: -0.16, trailArm: 0.3,
    trailGiveback: 0.17, timeStopSlots: 650, buySlippageBps: 900,
  },
  qualifier: {
    baseTicket: 0.022, maxTicket: 0.03, partialAt: 0.3,
    hardTakeProfit: 0.8, stopLoss: -0.14, trailArm: 0.2,
    trailGiveback: 0.16, timeStopSlots: 900, buySlippageBps: 900,
  },
};

// ---- guardrail pacing ---------------------------------------------------------
const PACE_TARGET_COINS = 26;
const PACE_SLOTS_PER_COIN = 1750; // buffer banked by ~45k slots, inside 6h

interface Print {
  slot: number;
  price: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface Tape {
  prints: Print[];
  creator: string;
  creatorSold: boolean;
  peakPrice: number;
  lastSlot: number;
  entries: number;
  graduated: boolean;
}

interface Holding {
  sleeve: Sleeve;
  entrySlot: number;
  entryPrice: number;
  entryReserveSol: number;
  peakPrice: number;
  banked: boolean; // partial take-profit already sent/filled
  pendingSell: "partial" | "full" | null;
}

const tapes = new Map<string, Tape>();
const holdings = new Map<string, Holding>();
const roundTripMints = new Set<string>();
let firstSlot = -1;
let peakEquitySol = 0;
let ordersSent = 0;
let lastBuySlot = -10_000;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number((virtualQuote * 1_000_000_000_000n) / virtualToken) / 1e12;
}

function tapeFor(mint: string, slot: number): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = {
      prints: [], creator: "", creatorSold: false, peakPrice: 0,
      lastSlot: slot, entries: 0, graduated: false,
    };
    tapes.set(mint, t);
  }
  return t;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      tapeFor(e.mint, e.slot).creator = e.creator;
    } else if (e.event === "TradeEvent") {
      const t = tapeFor(e.mint, e.slot);
      if (!t.creator && e.creator) t.creator = e.creator;
      const price = priceOf(
        BigInt(e.virtual_quote_reserves),
        BigInt(e.virtual_token_reserves),
      );
      t.prints.push({
        slot: e.slot,
        price,
        sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
        buy: e.is_buy,
        user: e.user,
      });
      if (price > t.peakPrice) t.peakPrice = price;
      if (!e.is_buy && t.creator && e.user === t.creator) {
        t.creatorSold = true;
      }
      t.lastSlot = e.slot;
      const cutoff = e.slot - KEEP_SLOTS;
      while (t.prints.length > 2 && t.prints[0].slot < cutoff) {
        t.prints.shift();
      }
      if (t.prints.length > 600) t.prints.splice(0, t.prints.length - 600);
    } else if (e.event === "CompleteEvent") {
      tapeFor(e.mint, e.slot).graduated = true;
    }
  }
}

interface WindowStats {
  ret: number; // price change across the window
  buyShare: number; // buy SOL / total SOL
  buySol: number;
  sellSol: number;
  trades: number;
  buyers: number;
  sellers: number;
  topBuyerShare: number; // biggest buyer / buy SOL (bundle/wash smell)
  topSellerShare: number; // biggest seller / sell SOL (dump smell)
  volatility: number; // mean |log return| between prints
}

function windowStats(t: Tape, slot: number, span: number): WindowStats {
  const from = slot - span;
  let anchor = 0;
  let last = 0;
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  let volSum = 0;
  let volCount = 0;
  let prevPrice = 0;
  const byBuyer = new Map<string, number>();
  const bySeller = new Map<string, number>();
  for (const p of t.prints) {
    if (p.slot < from) {
      if (p.price > 0) anchor = p.price;
      continue;
    }
    if (anchor === 0 && p.price > 0) anchor = p.price;
    if (p.price > 0) {
      if (prevPrice > 0) {
        volSum += Math.abs(Math.log(p.price / prevPrice));
        volCount++;
      }
      prevPrice = p.price;
      last = p.price;
    }
    trades++;
    if (p.buy) {
      buySol += p.sol;
      byBuyer.set(p.user, (byBuyer.get(p.user) ?? 0) + p.sol);
    } else {
      sellSol += p.sol;
      bySeller.set(p.user, (bySeller.get(p.user) ?? 0) + p.sol);
    }
  }
  let topBuyer = 0;
  for (const v of byBuyer.values()) topBuyer = Math.max(topBuyer, v);
  let topSeller = 0;
  for (const v of bySeller.values()) topSeller = Math.max(topSeller, v);
  const total = buySol + sellSol;
  return {
    ret: anchor > 0 && last > 0 ? last / anchor - 1 : 0,
    buyShare: total > 0 ? buySol / total : 0,
    buySol,
    sellSol,
    trades,
    buyers: byBuyer.size,
    sellers: bySeller.size,
    topBuyerShare: buySol > 0 ? topBuyer / buySol : 0,
    topSellerShare: sellSol > 0 ? topSeller / sellSol : 0,
    volatility: volCount > 0 ? volSum / volCount : 0,
  };
}

// 0 = on pace, 1 = behind, 2 = well behind (qualifiers may loosen).
function pacingPressure(slot: number): number {
  if (firstSlot < 0 || roundTripMints.size >= PACE_TARGET_COINS) return 0;
  const elapsed = slot - firstSlot;
  const expected = Math.min(
    PACE_TARGET_COINS,
    Math.floor(elapsed / PACE_SLOTS_PER_COIN),
  );
  const behind = expected - roundTripMints.size;
  // Late in a ~54k-slot window with the bar still unmet, press harder.
  if (elapsed > 40_000 && roundTripMints.size < 22) return 2;
  if (behind >= 6) return 2;
  if (behind >= 3) return 1;
  return 0;
}

// Mark-to-market equity estimate for the drawdown brake.
function equitySol(state: BotState): number {
  let equity = Number(state.cash) / LAMPORTS;
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    const held = holdings.get(mint);
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    if (!curve || !held || held.entryPrice <= 0) {
      equity += cost;
      continue;
    }
    const price = priceOf(
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
    );
    equity += price > 0 ? cost * (price / held.entryPrice) : cost;
  }
  return equity;
}

function hasPending(state: BotState, mint: string, side: "buy" | "sell"): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === side && p.order.mint === mint) return true;
  }
  return false;
}

// Returns "full", "partial", or null for a held position this batch.
function exitAction(
  mint: string,
  held: Holding,
  price: number,
  reserveSol: number,
  slot: number,
): "full" | "partial" | null {
  if (price <= 0) return "full";
  const rules = RULES[held.sleeve];
  const ret = price / held.entryPrice - 1;
  const t = tapes.get(mint);

  // Hard exits first: capital preservation beats banking a partial.
  if (ret >= rules.hardTakeProfit) return "full";
  // After banking a partial, the stub rides at breakeven or better:
  // a banked winner must not round-trip into a net loser.
  const stop = held.banked ? Math.max(rules.stopLoss, 0) : rules.stopLoss;
  if (ret <= stop) return "full";
  if (held.peakPrice > held.entryPrice * (1 + rules.trailArm)) {
    if (price <= held.peakPrice * (1 - rules.trailGiveback)) return "full";
  }
  if (slot - held.entrySlot >= rules.timeStopSlots) return "full";
  if (t) {
    if (slot - t.lastSlot >= STALE_SLOTS) return "full";
    // Creator selling into us: out, unless already deep in profit and
    // the trail is close behind.
    if (t.creatorSold && ret < 0.25) return "full";
    const short = windowStats(t, slot, SHORT_SLOTS);
    if (short.trades >= 6 && short.buyShare <= 0.3 && ret < 0.08) {
      return "full";
    }
  }
  // Liquidity drain: reserves collapsing under the position.
  if (held.entryReserveSol > 0 && reserveSol < held.entryReserveSol * 0.6) {
    return "full";
  }
  // Bank part into strength once; the rest rides the trail.
  if (!held.banked && ret >= rules.partialAt) return "partial";
  return null;
}

interface Candidate {
  mint: string;
  sleeve: Sleeve;
  score: number;
  ticketSol: number;
  price: number;
  reserveSol: number;
}

function evaluate(
  mint: string,
  state: BotState,
  slot: number,
  pressure: number,
  brake: number,
): Candidate | null {
  const curve = state.curves.get(mint);
  const t = tapes.get(mint);
  if (!curve || !t || curve.complete || t.graduated) return null;
  if (t.entries >= 1 || t.creatorSold) return null; // one shot, creator in
  if (slot - t.lastSlot > FRESH_SLOTS) return null;

  const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0 || reserveSol <= 0) return null;
  const fromPeak = t.peakPrice > 0 ? price / t.peakPrice - 1 : 0;
  const age = curve.created_slot === null ? null : slot - curve.created_slot;

  const short = windowStats(t, slot, SHORT_SLOTS);
  const long = windowStats(t, slot, LONG_SLOTS);

  // Rug / manipulation filters that never relax, qualifier included:
  // one wallet dumping, one wallet wash-buying, or a collapsed price.
  if (long.trades >= 8 && long.topSellerShare > 0.42) return null;
  if (long.trades >= 8 && long.topBuyerShare > 0.55) return null;
  if (fromPeak < -0.38) return null;

  const coreOk =
    reserveSol >= 8 && reserveSol <= 60 &&
    long.ret >= 0 && long.ret <= 0.16 &&
    short.ret >= -0.03 && short.ret <= 0.14 &&
    long.buyShare >= 0.58 && long.buyShare <= 0.75 &&
    short.buyShare >= 0.52 &&
    long.buyers >= 8 && long.trades >= 14 &&
    long.buySol >= Math.max(0.8, reserveSol * 0.05);
  // Ignition is guardrail fuel or an exceptional print, never a
  // standing sleeve: always-on young-curve buying is fee drag.
  const ignitionOk =
    age !== null && age <= 500 &&
    reserveSol >= 2.5 && reserveSol <= 10 &&
    long.buyShare >= 0.84 && short.buyShare >= 0.72 &&
    long.buyers >= 10 && long.trades >= 12 &&
    long.ret >= 0.02 && long.ret <= 0.45 && short.ret >= -0.03 &&
    (pressure >= 2);
  const qualifierOk =
    pressure >= 1 &&
    reserveSol >= 3 && reserveSol <= 60 &&
    long.buyShare >= (pressure >= 2 ? 0.58 : 0.63) &&
    long.buyers >= (pressure >= 2 ? 4 : 6) &&
    long.trades >= 8 &&
    long.ret >= -0.06 && long.ret <= 0.35 && short.ret >= -0.08;

  let sleeve: Sleeve | null = null;
  let score = 0;
  if (coreOk) {
    sleeve = "core";
    // Best core coin: mid-band drift, balanced flow, broad buyers,
    // deep reserves, near its peak, calm prints.
    score =
      3 -
      Math.abs(long.ret - 0.06) * 5 -
      Math.abs(long.buyShare - 0.66) * 3 -
      Math.abs(short.ret - 0.03) * 3 +
      Math.min(long.buyers, 30) / 40 +
      Math.min(reserveSol, 45) / 90 +
      fromPeak * 0.8 -
      Math.min(long.volatility, 0.08) * 6;
  } else if (ignitionOk) {
    sleeve = "ignition";
    score =
      2 +
      (long.buyShare - 0.8) * 2.5 +
      Math.min(long.buyers, 25) / 45 +
      Math.min(reserveSol, 12) / 40 -
      Math.max(0, long.ret - 0.3) * 1.5 -
      Math.min(long.volatility, 0.1) * 4;
  } else if (qualifierOk) {
    sleeve = "qualifier";
    score =
      1 +
      (long.buyShare - 0.6) * 2 +
      Math.min(long.buyers, 20) / 60 +
      Math.min(reserveSol, 30) / 120 -
      Math.max(0, long.ret - 0.15);
  }
  if (!sleeve) return null;

  // Risk-based ticket: quality up, volatility down, impact capped,
  // drawdown brake applied, harness cap respected with headroom.
  const rules = RULES[sleeve];
  const quality = sleeve === "core"
    ? Math.min(1.2, Math.max(0.7, score / 2.6))
    : 1;
  const calm = 1 / (1 + Math.min(long.volatility, 0.12) * 3);
  const harnessCap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
  let ticket = rules.baseTicket * quality * calm * brake;
  ticket = Math.min(
    ticket,
    rules.maxTicket,
    reserveSol * IMPACT_CAP,
    harnessCap * 0.95,
  );
  if (ticket < MIN_TICKET_SOL) return null;
  return { mint, sleeve, score, ticketSol: ticket, price, reserveSol };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  ingest(batch);

  // Reconcile fills: a filled buy banks a distinct coin toward the bar;
  // a failed/rejected sell re-arms the exit for a later batch.
  for (const f of batch.fills) {
    if (f.side === "buy" && f.status === "filled") roundTripMints.add(f.mint);
    if (f.side === "sell" && f.status !== "filled") {
      const held = holdings.get(f.mint);
      if (held) {
        if (held.pendingSell === "partial") held.banked = false;
        held.pendingSell = null;
      }
    }
    if (f.side === "sell" && f.status === "filled") {
      const held = holdings.get(f.mint);
      if (held) held.pendingSell = null;
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!state.positions.has(mint) && !hasPending(state, mint, "buy")) {
      holdings.delete(mint); // exited, graduated, or buy never filled
    }
  }

  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // Exits before entries: a freed slot is worth more than a new idea.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
    let held = holdings.get(mint);
    if (!held) {
      held = {
        sleeve: "core", entrySlot: batch.slot,
        entryPrice: price > 0 ? price : 1, entryReserveSol: reserveSol,
        peakPrice: price, banked: false, pendingSell: null,
      };
      holdings.set(mint, held);
    }
    if (price > held.peakPrice) held.peakPrice = price;
    if (held.pendingSell || hasPending(state, mint, "sell")) continue;
    const action = exitAction(mint, held, price, reserveSol, batch.slot);
    if (!action) continue;
    held.pendingSell = action;
    if (action === "partial") held.banked = true;
    const tokens = action === "partial"
      ? (pos.token_amount * BigInt(Math.round(PARTIAL_FRACTION * 100))) / 100n
      : pos.token_amount;
    if (tokens <= 0n) continue;
    ordersSent++;
    orders.push({
      side: "sell",
      mint,
      token_amount: tokens,
      max_slippage_bps: action === "full" ? 1500 : 1000,
    });
  }

  // Drawdown brake: halve size after a 12% equity dip, quarter after
  // 20%, qualifiers only after 30% (the guardrail bar is 50%).
  const equity = equitySol(state);
  if (equity > peakEquitySol) peakEquitySol = equity;
  const drawdown = peakEquitySol > 0 ? 1 - equity / peakEquitySol : 0;
  const brake = drawdown > 0.3 ? 0 : drawdown > 0.2 ? 0.25 : drawdown > 0.12 ? 0.5 : 1;

  const room = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (room <= 0 || orders.length >= maxOrders) return orders;
  const spendable = Number(state.freeCashLamports()) / LAMPORTS - CASH_FLOOR_SOL;
  if (spendable < MIN_TICKET_SOL) return orders;

  let heat = 0;
  let ignitionOpen = 0;
  for (const [mint, pos] of state.positions) {
    heat += Number(pos.cost_lamports) / LAMPORTS;
    if (holdings.get(mint)?.sleeve === "ignition") ignitionOpen++;
  }
  if (heat >= HEAT_CAP_SOL) return orders;

  const pressure = pacingPressure(batch.slot);
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== "TradeEvent" || seen.has(e.mint)) continue;
    seen.add(e.mint);
    if (state.positions.has(e.mint) || holdings.has(e.mint)) continue;
    if (hasPending(state, e.mint, "buy")) continue;
    const c = evaluate(e.mint, state, batch.slot, pressure, Math.max(brake, 0.25));
    if (!c) continue;
    // Selectivity over activity: fees punish churn, so core entries
    // need a real score, a gap since the last buy, and a higher bar
    // once plenty of coins are already banked.
    if (c.sleeve === "core" && c.score < 2.3) continue;
    if (roundTripMints.size >= 34 && c.sleeve === "core" && c.score < 2.85) continue;
    if (batch.slot - lastBuySlot < 250 && pressure < 2) continue;
    if (brake === 0 && c.sleeve !== "qualifier") continue;
    // Hard kill-switch: past 40% equity drawdown even qualifier
    // tickets stop — protecting the 50% guardrail bar matters more
    // than feeding the distinct-coin count.
    if (drawdown > 0.4) continue;
    if (c.sleeve === "ignition" && ignitionOpen >= MAX_IGNITION_OPEN) continue;
    candidates.push(c);
  }
  candidates.sort((a, b) =>
    b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
  );

  let budget = Math.min(spendable, HEAT_CAP_SOL - heat + MIN_TICKET_SOL);
  let buys = 0;
  for (const c of candidates) {
    if (orders.length >= maxOrders || buys >= Math.min(room, MAX_BUYS_PER_BATCH)) break;
    if (c.sleeve === "ignition" && ignitionOpen >= MAX_IGNITION_OPEN) continue;
    const ticket = Math.min(c.ticketSol, budget);
    if (ticket < MIN_TICKET_SOL) continue;
    budget -= ticket;
    buys++;
    lastBuySlot = batch.slot;
    if (c.sleeve === "ignition") ignitionOpen++;
    tapeFor(c.mint, batch.slot).entries++;
    holdings.set(c.mint, {
      sleeve: c.sleeve, entrySlot: batch.slot, entryPrice: c.price,
      entryReserveSol: c.reserveSol, peakPrice: c.price,
      banked: false, pendingSell: null,
    });
    ordersSent++;
    orders.push({
      side: "buy",
      mint: c.mint,
      quote_lamports: BigInt(Math.floor(ticket * LAMPORTS)),
      max_slippage_bps: RULES[c.sleeve].buySlippageBps,
    });
  }

  pruneTapes(batch.slot);
  return orders;
}

function pruneTapes(slot: number): void {
  // Bound memory over a long replay; purely slot-driven, so the two
  // graded runs still agree byte for byte.
  if (tapes.size < 5000) return;
  for (const [mint, t] of tapes) {
    if (holdings.has(mint)) continue;
    if (slot - t.lastSlot > 25_000) tapes.delete(mint);
    if (tapes.size < 4000) break;
  }
}

await runBot({
  onBatch,
  onDone(state) {
    console.error(
      `done: cash=${state.cash} distinct=${roundTripMints.size} orders=${ordersSent}`,
    );
  },
});
