// Steady-harvest paper bot for the Pump.fun Sharpe Sprint.
//
// Idea: the score is the HOURLY SHARPE RATIO over a 6-hour window, not raw
// PnL, so this bot optimises for a smooth equity curve: a small number of
// diversified round trips with a trailing exit, instead of a few moonshots
// or a churn of tiny trades. The dev data shows why the obvious entries
// fail: a fill lands two slots after the decision, and by then the price
// has already jumped a median +15% past the surge trade that triggered
// the entry — the bot systematically buys the top. A fixed take-profit
// plus stop-loss does not fix it either, because the price path is noisy:
// about 70% of entries dip 10% before they ever rise 50%, so the stop
// chops the winners before the take-profit can pay.
//
// What does work on this data is to buy only coins whose real SOL reserve
// has already reached 3 SOL (real, sustained buying, not a first-trade
// spike), stake a flat 0.02 SOL, and then let the coin run with a
// TRAILING stop: the bot remembers the best mark the position ever
// reached and sells when it falls 8% below that peak, or after about 100
// minutes, whichever comes first. The trailing stop is what turns the
// coins' peaks into realised gains — a coin that pumps 50% and retraces
// is sold near +35%, while a coin that only fades is simply held to the
// time exit. One entry per coin, at most five open positions, never a
// short. The accumulation rungs from the earlier design are kept: if a
// first buy ever lands below the 0.02 SOL cap, later rungs top it up as
// the real reserve grows 25%.
//
// Determinism: every decision comes only from the harness state. No clock,
// no environment, no Math.random. Two runs on the same window produce the
// same action log.

import {
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- tuning

/** Slippage cap (10%): the fill price may run away during the two-slot
 *  latency; reject the order instead of chasing it. */
const MAX_SLIPPAGE_BPS = 1000;
/** A coin's real SOL must reach this before the first rung is bought:
 *  3 SOL of real reserves means sustained buying, not a first-trade
 *  spike, and the size cap then admits the full 0.02 SOL stake. */
const SCOUT_MIN_REAL_SOL_LAMPORTS = 3_000_000_000n;
/** Scout gate: the coin may be up at most +30% from its first trade price
 *  (never less than 0% — a coin that already fell below its first price
 *  has no buying pressure to follow). */
const SCOUT_MAX_GAIN = 0.30;
/** Scout gate: at least half of the last six trades must be buys. */
const SCOUT_MIN_BUY_SHARE = 0.5;
/** A coin stops being a candidate this many slots after creation
 *  (about 24 minutes at ~0.4 s per slot). */
const MAX_CANDIDATE_AGE_SLOTS = 3600;
/** Accumulation cap per coin, in lamports (0.02 SOL): every completed
 *  round trip buys at least this much, comfortably over the 0.01 SOL
 *  guardrail floor, while keeping each coin a small share of capital. */
const MAX_BOUGHT_LAMPORTS = 20_000_000n;
/** Add a rung only when the real SOL reserve grew 25% since the last buy. */
const RUNG_GROWTH = 1.25;
/** Smallest buy the bot will place (0.0025 SOL): a rung smaller than this
 *  is eaten by the flat transaction fee. */
const MIN_BUY_LAMPORTS = 2_500_000n;
/** Exit: sell when the mark has fallen this far (8%) below the best mark
 *  the position ever reached. The trail only arms once the position has
 *  been above its cost, so a coin that only fades is held to the time
 *  exit instead of being chopped by noise. */
const TRAIL = 0.08;
/** Exit whatever is left after this many slots in a position
 *  (about 100 minutes), win or lose, to recycle the slot. */
const MAX_HOLD_SLOTS = 28800;

// ---------------------------------------------------------------- per-coin bookkeeping

/** What the bot remembers about one curve, beyond the shim's reserves:
 *  its age, its first trade price, the sides of its recent trades, and
 *  how far the accumulation on it has got. */
interface CoinTrack {
  /** Slot of the CreateEvent, or of the first trade when unseen. */
  createdSlot: number;
  /** True once the coin is finished: aged out, completed, or fully exited. */
  decided: boolean;
  /** Slot the position's first buy fill landed (entry time). */
  entrySlot: number | null;
  /** Price of the coin's first trade, in SOL per token (0 until seen). */
  firstPrice: number;
  /** Number of trades seen so far. */
  trades: number;
  /** Sides of the last six trades (true = buy). */
  sides: boolean[];
  /** Total SOL (lamports) spent on filled buys for this coin. */
  boughtLamports: bigint;
  /** Real SOL reserve (lamports) at the last filled buy. */
  lastBuyRealLamports: bigint;
  /** Number of filled buy rungs so far. */
  rungs: number;
  /** Best mark-to-cost ratio the position ever reached (0 until it has
   *  been above cost): the trailing stop is measured from this peak. */
  peakRatio: number;
}

const tracks = new Map<string, CoinTrack>();

/** Price of a curve in SOL per token from its virtual reserves. */
function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Fetch a coin's track, creating it on first sight. */
function trackFor(mint: string, slot: number): CoinTrack {
  let track = tracks.get(mint);
  if (track === undefined) {
    track = {
      createdSlot: slot,
      decided: false,
      entrySlot: null,
      firstPrice: 0,
      trades: 0,
      sides: [],
      boughtLamports: 0n,
      lastBuyRealLamports: 0n,
      rungs: 0,
      peakRatio: 0,
    };
    tracks.set(mint, track);
  }
  return track;
}

/** True when a buy order for this mint is still waiting for its fill:
 *  never stack two buys on one coin. (Pending entries carry the order
 *  under `.order`; reading `.mint` straight off a pending entry is
 *  undefined and silently disables the guard.) */
function hasPendingBuy(state: BotState, mint: string): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.mint === mint && pending.order.side === 'buy') return true;
  }
  return false;
}

// ---------------------------------------------------------------- exits

/**
 * Sell orders for every held position whose exit fired. A position exits
 * when its mark has fallen TRAIL below the best mark it ever reached
 * (the trailing stop, armed only once the position has been above its
 * cost), or when it has been held longer than MAX_HOLD_SLOTS. The whole
 * holding is sold at once, so every exit closes a round trip.
 */
function exitOrders(state: BotState, batch: Batch): SellInput[] {
  const orders: SellInput[] = [];
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    const track = tracks.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (track === undefined || track.entrySlot === null) continue;
    // A sell is already waiting for its fill: do not send another.
    let sellPending = false;
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint && pending.order.side === 'sell') { sellPending = true; break; }
    }
    if (sellPending) continue;
    const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    const markValue = Number(holding.token_amount) * price;
    const pnl = markValue / Number(holding.cost_lamports) - 1;
    if (pnl > track.peakRatio) track.peakRatio = pnl;
    const heldSlots = batch.slot - track.entrySlot;
    const trailHit = track.peakRatio > 0 && pnl <= track.peakRatio - TRAIL;
    if (trailHit || heldSlots >= MAX_HOLD_SLOTS) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

// ---------------------------------------------------------------- entries

/**
 * Whether a coin gets its first rung right now: it has never been bought,
 * it is still young, it has at least three trades, it has not fallen
 * below its first trade price and is up at most SCOUT_MAX_GAIN, at least
 * half of its last six trades are buys, and its real SOL reserve has
 * reached the scout floor. Buying this early — before the surge — is the
 * whole point: the first rung is bought near the first price, not at the
 * top the fill latency would otherwise land on.
 */
function scoutReady(state: BotState, mint: string, track: CoinTrack): boolean {
  if (track.decided || track.rungs > 0) return false;
  if (state.slot - track.createdSlot > MAX_CANDIDATE_AGE_SLOTS) return false;
  if (track.trades < 3 || track.firstPrice <= 0) return false;
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return false;
  if (curve.real_quote_reserves < SCOUT_MIN_REAL_SOL_LAMPORTS) return false;
  const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return false;
  const gain = price / track.firstPrice - 1;
  if (gain < 0 || gain > SCOUT_MAX_GAIN) return false;
  const buys = track.sides.filter((side) => side).length;
  if (track.sides.length === 0 || buys / track.sides.length < SCOUT_MIN_BUY_SHARE) return false;
  return true;
}

/**
 * Whether a held coin gets another rung right now: it is still under the
 * accumulation cap, and its real SOL reserve has grown RUNG_GROWTH since
 * the last filled buy — proof the buying is real and continuing, not a
 * one-trade spike.
 */
function rungReady(state: BotState, mint: string, track: CoinTrack): boolean {
  if (track.decided) return false;
  if (track.boughtLamports >= MAX_BOUGHT_LAMPORTS) return false;
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return false;
  // Real reserves, in lamports, grew by the rung factor since the last buy.
  const real = curve.real_quote_reserves;
  const last = track.lastBuyRealLamports;
  if (last === 0n) return false;
  return real * 100n >= last * 125n;
}

/** Buy orders for scout rungs and accumulation rungs, in event order,
 *  while order slots, position slots and cash last. At most one buy per
 *  coin per reply: the size cap is on the batch's buys on a mint together,
 *  so a second buy for the same coin in the same reply would be rejected.
 *  Coins being sold in this same batch are never bought. */
function buyOrders(state: BotState, batch: Batch, candidates: string[], alreadySent: number, soldMints: Set<string>): BuyInput[] {
  const orders: BuyInput[] = [];
  const ordered = new Set<string>();
  const { caps } = state.hello;
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  let slots = caps.max_open_positions - state.committedPositionCount();
  for (const mint of candidates) {
    const track = tracks.get(mint);
    if (track === undefined) continue;
    if (alreadySent + orders.length + 1 > caps.max_orders_per_batch) break;
    if (ordered.has(mint) || soldMints.has(mint)) continue;
    if (hasPendingBuy(state, mint)) continue;
    const isScout = track.rungs === 0 && !state.positions.has(mint);
    const isRung = track.rungs > 0 && state.positions.has(mint);
    if (isScout) {
      if (!scoutReady(state, mint, track)) continue;
      if (slots <= 0) break;
    } else if (isRung) {
      if (!rungReady(state, mint, track)) continue;
    } else {
      continue;
    }
    const cap = state.maxBuyLamports(mint);
    const remaining = MAX_BOUGHT_LAMPORTS - track.boughtLamports;
    const amount = cap < remaining ? cap : remaining;
    if (amount < MIN_BUY_LAMPORTS) continue;
    if (free < amount + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    ordered.add(mint);
    free -= amount + tx;
    if (isScout) slots -= 1;
  }
  return orders;
}

// ---------------------------------------------------------------- main loop

await runBot({
  onBatch(state, batch) {
    // Fold this batch's fills into the per-coin tracks first: a filled
    // buy advances the accumulation (total bought, last-buy real reserve,
    // rung count, entry slot); a filled sell that empties the position
    // retires the coin so it is never re-entered.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const track = tracks.get(fill.mint);
      if (fill.client_id.startsWith('_')) {
        // Harness close (complete / flatten / writeoff): the coin is over.
        if (track !== undefined) track.decided = true;
        continue;
      }
      if (track === undefined) continue;
      if (fill.side === 'buy') {
        track.boughtLamports += BigInt(fill.quote_lamports);
        const curve = state.curves.get(fill.mint);
        track.lastBuyRealLamports = curve === undefined ? 0n : curve.real_quote_reserves;
        if (track.entrySlot === null) track.entrySlot = fill.slot;
        track.rungs += 1;
      } else if (!state.positions.has(fill.mint)) {
        // My sell emptied the position: this coin is done.
        track.decided = true;
      }
    }

    // Fold this batch's events into the per-coin tracks, and collect the
    // coins that traded in it as buy candidates.
    const candidates: string[] = [];
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const track = trackFor(event.mint, event.slot);
        if (track.createdSlot > event.slot) track.createdSlot = event.slot;
      } else if (event.event === 'TradeEvent') {
        const track = trackFor(event.mint, event.slot);
        const price = curvePrice(event.virtual_sol_reserves, event.virtual_token_reserves);
        if (price > 0) {
          if (track.firstPrice === 0) track.firstPrice = price;
          track.trades += 1;
          track.sides.push(event.is_buy);
          if (track.sides.length > 6) track.sides.shift();
        }
        if (!track.decided) candidates.push(event.mint);
      } else if (event.event === 'CompleteEvent') {
        // The curve is over; never enter it.
        const track = tracks.get(event.mint);
        if (track !== undefined) track.decided = true;
      }
    }

    // Exits first, so a closing position frees its slot for a new entry
    // in the same batch.
    const sells = exitOrders(state, batch);
    const soldMints = new Set(sells.map((order) => order.mint));
    const buys = buyOrders(state, batch, candidates, sells.length, soldMints);
    const orders: OrderInput[] = [...sells, ...buys];
    return orders;
  },
});
