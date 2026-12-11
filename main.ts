// Sharpest Sprint bot: cheap dispersed probes, proof-sized pyramid, open tail.
//
// Thesis: in a six-hour pump.fun replay the ranking is decided by the right
// tail, so this bot buys many small probes only where demand is already
// dispersed and the creator is neither the market nor exiting, cuts every
// probe that fails to confirm fast (bleed near zero), and then pyramids
// hard -- each add larger than the last, up to a hard per-coin cost cap --
// behind a trailing stop with no fixed take-profit, so a runner is never
// sold early just for being up. One partial scale-out at +300% locks some
// profit while the rest keeps riding.
//
// Wire protocol agent-fun/replay/v2: a hello line, one batch per slot with
// events/marks/fills, one reply of orders per batch, orders filling a few
// slots after the slot that decided them. Deterministic: no clock, no
// randomness, no environment, no network; iteration follows insertion
// order and every tie breaks on the mint string.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- sizing ----
const PROBE_LAMPORTS = 30_000_000n; // 0.03 SOL, usually trimmed by the 1% cap
const ADD_FIRST_SOL = 0.18;
const ADD_GROWTH_SOL = 0.08;
const ADD_CEILING_SOL = 0.65;
const MAX_ADDS = 30;
const ADD_STEP = 0.03; // add k wants price >= probe price * (1 + ADD_STEP*k)
const ADD_GAP_SLOTS = 2;
const COIN_CAP_SOL = 2.5;
// ---- exits ----
const HARD_STOP = 0.16;
const TRAIL_ARM = 0.4;
const TRAIL_LOOSE = 0.3;
const TRAIL_SNUG = 0.24; // once peak gain passes 200%
const CONFIRM_SLOTS = 250;
const CONFIRM_GAIN = 0.4;
const STALE_SLOTS = 1800;
const STALE_GAIN = 1.2;
const WHALE_SELL_SOL = 1.2;
const SCALE_OUT_GAIN = 3.0; // sell 35% once, at +200% over average cost
const SCALE_OUT_SHARE = 0.35;
// ---- entry funnel ----
const FLOW_SLOTS = 250;
const YOUNG_SLOTS = 6_000;
const RESERVE_FLOOR_SOL = 0.8;
const RESERVE_CEIL_SOL = 3.25;
const RESERVE_CEIL_BEHIND_SOL = 5;
const MIN_TRADES = 10;
const MIN_BUYERS = 5;
const TOP_HOLDER_MAX = 0.45;
const BUY_SLIPPAGE_BPS = 2_500;
// ---- guardrail pacing (20 round trips of >= 0.01 SOL inside ~6 hours) ----
const WINDOW_SLOTS = 100_800;
const MIN_ROUNDTRIP_LAMPORTS = 12_000_000n;

interface TapeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CoinBook {
  creator: string;
  bornSlot: number;
  trades: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  creatorBuySol: number;
  creatorSellSol: number;
  netTokens: Map<string, number>;
  tape: TapeTick[];
  peakPrice: number;
  tries: number;
  exitedSlot: number;
  exitedByCut: boolean;
}

interface PositionMeta {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  adds: number;
  lastAddSlot: number;
  scaledOut: boolean;
}

const books = new Map<string, CoinBook>();
const metas = new Map<string, PositionMeta>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const boughtEnough = new Set<string>();
const roundTripped = new Set<string>();
let startSlot = -1;

function spotPrice(quoteReserve: bigint, tokenReserve: bigint): number {
  return tokenReserve > 0n ? Number(quoteReserve) / Number(tokenReserve) : 0;
}

function freshBook(creator: string, slot: number): CoinBook {
  return {
    creator,
    bornSlot: slot,
    trades: 0,
    buyers: new Set<string>(),
    buySol: 0,
    sellSol: 0,
    creatorBuySol: 0,
    creatorSellSol: 0,
    netTokens: new Map<string, number>(),
    tape: [],
    peakPrice: 0,
    tries: 0,
    exitedSlot: -1,
    exitedByCut: false,
  };
}

function tapeStats(book: CoinBook): { net: number; buyShare: number; buyers: number } {
  let buy = 0;
  let sell = 0;
  const who = new Set<string>();
  for (const tick of book.tape) {
    if (tick.buy) {
      buy += tick.sol;
      who.add(tick.user);
    } else {
      sell += tick.sol;
    }
  }
  const total = buy + sell;
  return { net: buy - sell, buyShare: total > 0 ? buy / total : 0, buyers: who.size };
}

await runBot({
  onBatch(state, batch) {
    if (startSlot < 0) startSlot = batch.slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();
    const creatorDump = new Set<string>();
    const whaleDump = new Set<string>();

    for (const fill of batch.fills) {
      if (fill.side === 'buy') pendingBuy.delete(fill.mint);
      else pendingSell.delete(fill.mint);
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= 10_000_000n) {
        boughtEnough.add(fill.mint);
      }
      if (fill.side === 'sell' && boughtEnough.has(fill.mint) && !state.positions.has(fill.mint)) {
        roundTripped.add(fill.mint);
      }
    }

    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        if (!books.has(event.mint)) books.set(event.mint, freshBook(event.creator, event.slot));
        continue;
      }
      if (event.event !== 'TradeEvent') continue;
      let book = books.get(event.mint);
      if (book === undefined) {
        book = freshBook(event.creator, event.slot);
        books.set(event.mint, book);
      }
      const sol = Number(BigInt(event.quote_amount)) / 1e9;
      const tokens = Number(BigInt(event.token_amount));
      book.trades += 1;
      if (event.is_buy) {
        book.buySol += sol;
        book.buyers.add(event.user);
        book.netTokens.set(event.user, (book.netTokens.get(event.user) ?? 0) + tokens);
        if (event.user === book.creator) book.creatorBuySol += sol;
      } else {
        book.sellSol += sol;
        book.netTokens.set(event.user, (book.netTokens.get(event.user) ?? 0) - tokens);
        if (event.user === book.creator) {
          book.creatorSellSol += sol;
          creatorDump.add(event.mint);
        }
        if (sol >= WHALE_SELL_SOL) whaleDump.add(event.mint);
      }
      book.tape.push({ slot: event.slot, buy: event.is_buy, sol, user: event.user });
      while (book.tape.length > 0 && book.tape[0].slot < batch.slot - FLOW_SLOTS) book.tape.shift();
      const curve = state.curves.get(event.mint);
      if (curve !== undefined) {
        const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price > book.peakPrice) book.peakPrice = price;
      }
      touched.add(event.mint);
    }

    const txFee = state.txFeeLamports();
    const orderCap = state.hello.caps.max_orders_per_batch;
    let freeCash = state.freeCashLamports();

    // Held coins first: bleed cuts, confirmation rotation, scale-out, adds.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      let meta = metas.get(mint);
      if (meta === undefined) {
        meta = {
          entrySlot: batch.slot,
          entryPrice: price,
          peakPrice: price,
          adds: 0,
          lastAddSlot: batch.slot,
          scaledOut: false,
        };
        metas.set(mint, meta);
      }
      if (price > meta.peakPrice) meta.peakPrice = price;
      const avgCost = holding.token_amount > 0n
        ? Number(holding.cost_lamports) / Number(holding.token_amount)
        : price;
      const gain = avgCost > 0 ? price / avgCost - 1 : 0;
      const peakGain = avgCost > 0 ? meta.peakPrice / avgCost - 1 : 0;
      const heldSlots = batch.slot - meta.entrySlot;
      const book = books.get(mint);

      let cut = false;
      let rotate = false;
      if (creatorDump.has(mint) && book !== undefined && book.creatorSellSol > 0.03) cut = true;
      if (whaleDump.has(mint)) cut = true;
      if (gain <= -HARD_STOP) cut = true;
      const trail = peakGain >= 2 ? TRAIL_SNUG : TRAIL_LOOSE;
      if (peakGain >= TRAIL_ARM && price < meta.peakPrice * (1 - trail)) rotate = true;
      if (heldSlots > CONFIRM_SLOTS && gain < CONFIRM_GAIN) rotate = true;
      if (heldSlots > STALE_SLOTS && gain < STALE_GAIN) rotate = true;

      if (cut || rotate) {
        if (!pendingSell.has(mint) && orders.length < orderCap) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
          pendingSell.add(mint);
          freeCash -= txFee;
          if (book !== undefined) {
            book.exitedSlot = batch.slot;
            book.exitedByCut = cut;
          }
        }
        continue;
      }

      // One partial scale-out on a triple; the remainder keeps the tail.
      if (!meta.scaledOut && gain >= SCALE_OUT_GAIN && !pendingSell.has(mint) && orders.length < orderCap) {
        const part = (holding.token_amount * BigInt(Math.round(SCALE_OUT_SHARE * 100))) / 100n;
        if (part > 0n) {
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
          pendingSell.add(mint);
          meta.scaledOut = true;
          freeCash -= txFee;
          continue;
        }
      }

      // Pyramid into confirmed strength only, never into net selling.
      const step = meta.adds + 1;
      const costSol = Number(holding.cost_lamports) / 1e9;
      const flow = book !== undefined ? tapeStats(book) : { net: 0, buyShare: 0, buyers: 0 };
      if (
        meta.adds < MAX_ADDS &&
        meta.entryPrice > 0 &&
        gain >= 0 &&
        price >= meta.peakPrice * 0.85 &&
        price >= meta.entryPrice * (1 + ADD_STEP * step) &&
        batch.slot - meta.lastAddSlot >= ADD_GAP_SLOTS &&
        costSol < COIN_CAP_SOL &&
        flow.net > 0.02 &&
        !pendingBuy.has(mint) &&
        !pendingSell.has(mint) &&
        orders.length < orderCap
      ) {
        const wantSol = Math.min(
          ADD_CEILING_SOL,
          ADD_FIRST_SOL + ADD_GROWTH_SOL * meta.adds,
          COIN_CAP_SOL - costSol,
        );
        const want = BigInt(Math.floor(wantSol * 1e9));
        const cap = state.maxBuyLamports(mint);
        const amount = cap < want ? cap : want;
        if (amount >= 10_000_000n && freeCash > amount + txFee) {
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          pendingBuy.add(mint);
          meta.adds += 1;
          meta.lastAddSlot = batch.slot;
          freeCash -= amount + txFee;
        }
      }
    }
    for (const mint of [...metas.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) metas.delete(mint);
    }

    // Probe funnel for the free position slots.
    let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (freeSlots <= 0 || orders.length >= orderCap) return orders;

    const elapsed = batch.slot - startSlot;
    const paceGoal = Math.min(26, Math.floor((elapsed / WINDOW_SLOTS) * 34));
    const behindPace = roundTripped.size + state.committedPositionCount() < paceGoal;
    const reserveCeil = behindPace ? RESERVE_CEIL_BEHIND_SOL : RESERVE_CEIL_SOL;
    const flowBuyersNeeded = behindPace ? 4 : 5;
    const creatorShareMax = behindPace ? 0.35 : 0.25;

    interface Candidate {
      mint: string;
      score: number;
      amount: bigint;
      price: number;
    }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      const book = books.get(mint);
      const curve = state.curves.get(mint);
      if (book === undefined || curve === undefined || curve.complete) continue;
      if (book.tries >= 2 || book.exitedByCut) continue;
      if (book.exitedSlot >= 0 && batch.slot - book.exitedSlot < 500) continue;
      if (batch.slot - book.bornSlot > YOUNG_SLOTS) continue;
      const reserve = Number(curve.real_quote_reserves) / 1e9;
      if (reserve < RESERVE_FLOOR_SOL || reserve > reserveCeil) continue;
      if (book.trades < MIN_TRADES || book.buyers.size < MIN_BUYERS) continue;
      if (book.buySol > 0 && book.creatorBuySol / book.buySol > creatorShareMax) continue;
      if (book.creatorBuySol > 0 && book.creatorSellSol > book.creatorBuySol * 0.4) continue;
      if (book.creatorSellSol > 0.1) continue;
      let heldTotal = 0;
      let heldTop = 0;
      for (const value of book.netTokens.values()) {
        if (value > 0) {
          heldTotal += value;
          if (value > heldTop) heldTop = value;
        }
      }
      if (heldTotal > 0 && heldTop / heldTotal > TOP_HOLDER_MAX) continue;
      const flow = tapeStats(book);
      if (flow.buyers < flowBuyersNeeded) continue;
      if (flow.net <= 0 || flow.buyShare < 0.55) continue;
      const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (book.peakPrice > 0 && price < book.peakPrice * 0.5) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < PROBE_LAMPORTS ? cap : PROBE_LAMPORTS;
      if (amount < MIN_ROUNDTRIP_LAMPORTS) continue;
      const score = flow.net / Math.max(reserve, 0.5) + 0.02 * flow.buyers;
      candidates.push({ mint, score, amount, price });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const candidate of candidates) {
      if (freeSlots <= 0 || orders.length >= orderCap) break;
      if (freeCash <= candidate.amount + txFee) break;
      const book = books.get(candidate.mint);
      if (book !== undefined) book.tries += 1;
      metas.set(candidate.mint, {
        entrySlot: batch.slot,
        entryPrice: candidate.price,
        peakPrice: candidate.price,
        adds: 0,
        lastAddSlot: batch.slot,
        scaledOut: false,
      });
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: candidate.amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pendingBuy.add(candidate.mint);
      freeCash -= candidate.amount + txFee;
      freeSlots -= 1;
    }
    return orders;
  },
});
