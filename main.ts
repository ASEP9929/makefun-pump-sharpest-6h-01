// Pump.fun Paper Sprint bot — agent-fun/replay/v2, written from the protocol schema.
// Wire: harness sends hello, then batch messages (each with a slot, events, marks,
// fills, account); we answer every batch with one reply echoing its seq and carrying
// our orders. Fully deterministic: no clock, no randomness, no environment reads —
// every decision is a pure function of the hello/batch stream seen so far.
//
// Strategy sketch (6h sprint, 10 SOL paper, fees ~1.25% a side):
//  - Score each coin that traded this slot on recent demand: net SOL inflow,
//    unique buyers, buy/sell imbalance, medium momentum, and a dip discount
//    versus its peak (buy strength that has cooled, not the vertical candle).
//  - Size by score, up to the harness cap of 100bps of real reserve; pyramid
//    into positions that are already working while flow stays strong.
//  - Exit fast on creator sells, hard stop-loss, staged take-profits, a
//    trailing stop once a trade has run, flow reversal, and a time stop.
//  - Pace entries so at least 20 distinct coins round-trip >= 0.01 SOL
//    (the guardrail) without spraying fees on weak coins late in the window.

interface HelloMsg {
  type: "hello";
  protocol: string;
  seed: string;
  capital: { lamports: string };
  caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number };
  latency_slots: number;
  fees: { protocol_bps_fallback: number; creator_bps_fallback: number; base_fee_lamports: string; priority_fee_lamports: string };
}
interface TradeEv {
  event: "TradeEvent"; mint: string; sol_amount: string; is_buy: boolean; user: string;
  creator: string; virtual_quote_reserves: string; virtual_token_reserves: string;
  real_quote_reserves: string; slot: number;
}
interface CreateEv {
  event: "CreateEvent"; mint: string; creator: string; user: string;
  virtual_quote_reserves: string; virtual_token_reserves: string; slot: number;
}
interface CompleteEv { event: "CompleteEvent"; mint: string; slot: number }
type Ev = TradeEv | CreateEv | CompleteEv;
interface FillMsg {
  client_id: string; mint: string; side: string; status: string;
  quote_lamports: string; token_amount: string;
}
interface BatchMsg {
  type: "batch"; seq: number; slot: number; events: Ev[];
  marks: { mint: string; slot: number; virtual_token_reserves: string; virtual_quote_reserves: string; real_token_reserves: string; real_quote_reserves: string }[];
  fills: FillMsg[];
  account: { cash_lamports: string; positions: { mint: string; token_amount: string; cost_lamports: string }[] };
}
interface Order { side: string; client_id: string; mint: string; quote_lamports?: string; token_amount?: string; max_slippage_bps: number }

const SOL = 1_000_000_000;
const FEE_KEEP = 0.9875; // ~95bps protocol + ~30bps creator, each side

// ---- tunables -------------------------------------------------------------
const P = {
  minRealSol: 4.0,          // below this the 1%-of-reserve cap is dust
  maxRealSol: 70,           // near graduation (~85) the curve life ends
  minTrades: 8,
  minBuyers: 10,
  scoreBar: 64,             // entry threshold on the 0..100 demand score
  probeBar: 42,             // relaxed bar when behind guardrail pace
  stopLoss: -0.11,
  takeHalf: 0.60,           // sell half here
  takeMore: 1.40,           // sell half of the rest here
  trailArm: 0.35,           // trailing stop arms after this gain
  trailGiveBack: 0.18,      // ...and exits on this fall from peak gain
  softHoldSlots: 650,      // ~7 min: leave if it has not worked
  maxHoldSlots: 1900,       // ~17 min hard time stop
  addGain: 0.20,            // pyramid only into winners
  maxCostPerMint: 0.50,     // SOL, all adds included
  maxEntries: 42,
  buySlippageBps: 700,
  sellSlippageBps: 1000,
  panicSlippageBps: 2500,
};

interface RecentTrade { slot: number; sol: number; buy: boolean; user: string }
interface Coin {
  mint: string; creator: string; createdSlot: number; complete: boolean;
  vQuote: number; vToken: number; realSol: number;
  price: number; firstPrice: number; peakPrice: number; peakSlot: number;
  trades: number; buys: number; sells: number;
  buyers: Set<string>; creatorSold: boolean; creatorSellSlot: number;
  lastTradeSlot: number; recent: RecentTrade[];
  priceHist: { slot: number; price: number }[];
  entries: number; cooldownUntil: number;
}
interface PosMeta {
  entrySlot: number; peakGain: number; stage: number; adds: number; lastAddSlot: number;
}

let hello: HelloMsg | null = null;
let cash = 10 * SOL;
let firstSlot = -1;
let orderSeq = 0;
let totalEntries = 0;
const coins = new Map<string, Coin>();
const positions = new Map<string, { tokens: bigint; cost: bigint }>();
const meta = new Map<string, PosMeta>();
const pending = new Map<string, { mint: string; side: string; slot: number }>();
const boughtDistinct = new Set<string>();
const soldDistinct = new Set<string>();

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, creator: "", createdSlot: -1, complete: false,
      vQuote: 0, vToken: 0, realSol: 0, price: 0, firstPrice: 0,
      peakPrice: 0, peakSlot: slot, trades: 0, buys: 0, sells: 0,
      buyers: new Set(), creatorSold: false, creatorSellSlot: -1,
      lastTradeSlot: slot, recent: [], priceHist: [], entries: 0, cooldownUntil: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function setReserves(c: Coin, vQuote: string, vToken: string, realQuote: string, slot: number): void {
  c.vQuote = Number(BigInt(vQuote)) / SOL;
  c.vToken = Number(BigInt(vToken));
  c.realSol = Number(BigInt(realQuote)) / SOL;
  if (c.vToken > 0 && c.vQuote > 0) {
    c.price = c.vQuote / c.vToken;
    if (c.firstPrice === 0) c.firstPrice = c.price;
    if (c.price > c.peakPrice) { c.peakPrice = c.price; c.peakSlot = slot; }
    const h = c.priceHist;
    if (h.length === 0 || h[h.length - 1].slot !== slot) h.push({ slot, price: c.price });
    else h[h.length - 1].price = c.price;
    while (h.length > 2 && h[0].slot < slot - 1600) h.shift();
  }
}

// Price change over the last `lookback` slots (0 when history is too short).
function priceChange(c: Coin, slot: number, lookback: number): number {
  const h = c.priceHist;
  if (h.length < 2 || c.price === 0) return 0;
  let base = h[0].price;
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i].slot <= slot - lookback) { base = h[i].price; break; }
    base = h[i].price;
  }
  return base > 0 ? c.price / base - 1 : 0;
}

interface Flow { net: number; buySol: number; sellSol: number; buyers: number; trades: number; biggestBuy: number }
function flow(c: Coin, slot: number, window: number): Flow {
  let net = 0, buySol = 0, sellSol = 0, trades = 0, biggestBuy = 0;
  const buyers = new Set<string>();
  for (const t of c.recent) {
    if (t.slot < slot - window) continue;
    trades++;
    if (t.buy) { buySol += t.sol; net += t.sol; buyers.add(t.user); if (t.sol > biggestBuy) biggestBuy = t.sol; }
    else { sellSol += t.sol; net -= t.sol; }
  }
  return { net, buySol, sellSol, buyers: buyers.size, trades, biggestBuy };
}

// Demand score 0..100. Pure function of the coin's observed history.
function score(c: Coin, slot: number): number {
  const f150 = flow(c, slot, 150);   // ~1 minute
  const f600 = flow(c, slot, 600);   // ~4 minutes
  let s = 0;
  // Net inflow velocity relative to pool size: the core demand signal.
  const vel = f150.net / Math.max(1, c.realSol);
  s += 34 * Math.max(0, Math.min(1, vel / 0.14));
  const vel6 = f600.net / Math.max(1, c.realSol);
  s += 14 * Math.max(0, Math.min(1, vel6 / 0.30));
  // Breadth: many distinct buyers beats one whale.
  s += 16 * Math.min(1, f600.buyers / 14);
  // Imbalance: buyers dominating sellers.
  const imb = f150.buySol / Math.max(0.01, f150.buySol + f150.sellSol);
  s += 12 * Math.max(0, (imb - 0.5) * 2);
  // Medium momentum, capped so a vertical candle is not chased.
  const mom = priceChange(c, slot, 300);
  s += 12 * Math.max(0, Math.min(1, mom / 0.45));
  // Dip discount: 4-22% below peak after a real run is the entry we want.
  const dip = c.peakPrice > 0 ? 1 - c.price / c.peakPrice : 0;
  if (dip >= 0.04 && dip <= 0.22) s += 8;
  else if (dip > 0.4) s -= 14; // broken chart
  // Reserve sweet spot: enough liquidity for size, room left to run.
  if (c.realSol >= 4 && c.realSol <= 45) s += 6;
  // Concentration penalty: one buyer is most of the flow.
  if (f150.buySol > 0 && f150.biggestBuy / f150.buySol > 0.55) s -= 10;
  // Already many multiples above first sight: late.
  if (c.firstPrice > 0 && c.price / c.firstPrice > 4.5) s -= 10;
  if (c.creatorSold) s -= 40;
  return s;
}

function estSellSol(c: Coin, tokens: bigint): number {
  if (c.vToken <= 0 || tokens <= 0n) return 0;
  const t = Number(tokens);
  return (c.vQuote * t) / (c.vToken + t) * FEE_KEEP;
}

function hasPending(mint: string, side: string): boolean {
  for (const p of pending.values()) if (p.mint === mint && p.side === side) return true;
  return false;
}

function decide(batch: BatchMsg): Order[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;
  const orders: Order[] = [];
  const changed = new Set<string>();
  const creatorSellNow = new Set<string>();

  // --- fold fills / account ---
  for (const f of batch.fills) {
    pending.delete(f.client_id);
    if (f.status === "filled" && f.side === "buy" && BigInt(f.quote_lamports) >= 10_000_000n) boughtDistinct.add(f.mint);
    if (f.status === "filled" && f.side === "sell") {
      soldDistinct.add(f.mint);
      const c = coins.get(f.mint);
      if (c) c.cooldownUntil = slot + 350;
    }
  }
  cash = Number(BigInt(batch.account.cash_lamports));
  const seenPos = new Set<string>();
  for (const p of batch.account.positions) {
    const tokens = BigInt(p.token_amount);
    if (tokens <= 0n) continue;
    seenPos.add(p.mint);
    positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
    if (!meta.has(p.mint)) meta.set(p.mint, { entrySlot: slot, peakGain: 0, stage: 0, adds: 0, lastAddSlot: slot });
  }
  for (const mint of [...positions.keys()]) {
    if (!seenPos.has(mint)) { positions.delete(mint); meta.delete(mint); }
  }
  for (const m of batch.marks) {
    const c = getCoin(m.mint, m.slot);
    setReserves(c, m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves, m.slot);
  }

  // --- fold events ---
  for (const e of batch.events) {
    const c = getCoin(e.mint, e.slot);
    changed.add(e.mint);
    if (e.event === "CreateEvent") {
      c.creator = e.creator; c.createdSlot = e.slot;
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, "0", e.slot);
    } else if (e.event === "CompleteEvent") {
      c.complete = true;
    } else {
      if (!c.creator) c.creator = e.creator;
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves, e.slot);
      const sol = Number(BigInt(e.sol_amount)) / SOL;
      c.trades++; c.lastTradeSlot = e.slot;
      if (e.is_buy) { c.buys++; c.buyers.add(e.user); } else c.sells++;
      if (!e.is_buy && c.creator && e.user === c.creator && sol > 0.02) {
        c.creatorSold = true; c.creatorSellSlot = e.slot; creatorSellNow.add(e.mint);
      }
      c.recent.push({ slot: e.slot, sol, buy: e.is_buy, user: e.user });
      while (c.recent.length > 0 && c.recent[0].slot < slot - 900) c.recent.shift();
    }
  }

  const maxOrders = hello ? hello.caps.max_orders_per_batch : 16;
  const maxPos = hello ? hello.caps.max_open_positions : 5;
  const endgame = elapsed > 58_000;       // late window: stop opening
  const flatten = elapsed > 61_000;       // close everything ourselves before the harness does

  const pushSell = (mint: string, tokens: bigint, bps: number): void => {
    if (tokens <= 0n || orders.length >= maxOrders) return;
    const id = `s${++orderSeq}`;
    orders.push({ side: "sell", client_id: id, mint, token_amount: tokens.toString(), max_slippage_bps: bps });
    pending.set(id, { mint, side: "sell", slot });
  };

  // --- exits first: they free slots and cash for entries ---
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    const m = meta.get(mint);
    if (!c || !m || c.complete || hasPending(mint, "sell")) continue;
    const costSol = Number(pos.cost) / SOL;
    const value = estSellSol(c, pos.tokens);
    const gain = costSol > 0 ? value / costSol - 1 : 0;
    if (gain > m.peakGain) m.peakGain = gain;
    const held = slot - m.entrySlot;
    const f150 = flow(c, slot, 150);

    if (flatten || creatorSellNow.has(mint)) { pushSell(mint, pos.tokens, P.panicSlippageBps); continue; }
    if (gain <= P.stopLoss) { pushSell(mint, pos.tokens, P.panicSlippageBps); continue; }
    // Flow reversal: sellers took over hard while we hold.
    if (held > 40 && f150.sellSol > 0.6 && f150.net < -0.35 * Math.max(1, c.realSol) * 0.1 && gain < 0.1) {
      pushSell(mint, pos.tokens, P.sellSlippageBps); continue;
    }
    if (m.stage === 0 && gain >= P.takeHalf) {
      pushSell(mint, pos.tokens / 2n, P.sellSlippageBps); m.stage = 1; continue;
    }
    if (m.stage === 1 && gain >= P.takeMore) {
      pushSell(mint, pos.tokens / 2n, P.sellSlippageBps); m.stage = 2; continue;
    }
    if (m.peakGain >= P.trailArm && gain <= m.peakGain - P.trailGiveBack) {
      pushSell(mint, pos.tokens, P.sellSlippageBps); continue;
    }
    if (held >= P.maxHoldSlots && gain < 0.35) { pushSell(mint, pos.tokens, P.sellSlippageBps); continue; }
    // Probes are guardrail filler: recycle their slot quickly.
    if (costSol < 0.035 && held >= 400 && gain < 0.05) { pushSell(mint, pos.tokens, P.sellSlippageBps); continue; }
    if (held >= P.softHoldSlots && gain < 0.04 && f150.net <= 0) {
      pushSell(mint, pos.tokens, P.sellSlippageBps); continue;
    }
  }

  if (endgame || totalEntries >= P.maxEntries) return orders;

  // --- entries / adds ---
  // Guardrail pacing: aim for ~24 distinct coins; relax the bar when behind.
  const paceTarget = Math.min(24, elapsed / 350);
  const behind = paceTarget - boughtDistinct.size;
  const lateShortfall = elapsed > 38_000 && boughtDistinct.size < 20;
  // Probe mode: behind guardrail pace, so small cheap entries on looser
  // filters are allowed; quality entries keep the full bar and full size.
  // Probes wait until the quality book has had its chance: filling slots
  // early with weak coins blocks the few big winners that pay for everything.
  const probing = elapsed > 24_000 && (behind > 1 || lateShortfall) && boughtDistinct.size < 22;
  let bar = P.scoreBar;
  if (probing) bar = P.probeBar;
  if (lateShortfall) bar = 32;

  const committed = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === "buy") committed.add(p.mint);

  interface Cand { c: Coin; s: number; add: boolean }
  const cands: Cand[] = [];
  for (const mint of changed) {
    const c = coins.get(mint);
    if (!c || c.complete || c.price === 0 || hasPending(mint, "buy") || hasPending(mint, "sell")) continue;
    const held = positions.has(mint);
    if (!held) {
      if (committed.size >= maxPos) continue;
      if (slot < c.cooldownUntil || c.entries >= 1) continue;
      if (c.realSol < (probing ? 1.8 : P.minRealSol) || c.realSol > P.maxRealSol) continue;
      if (c.trades < (probing ? 5 : P.minTrades) || c.buyers.size < (probing ? 5 : P.minBuyers)) continue;
      if (c.createdSlot >= 0 && slot - c.createdSlot < (probing ? 25 : 75)) continue; // let the first candle print
      if (c.creatorSold) continue;
    } else {
      const m = meta.get(mint);
      const pos = positions.get(mint);
      if (!m || !pos || m.adds >= 2 || slot - m.lastAddSlot < 70) continue;
      const costSol = Number(pos.cost) / SOL;
      if (costSol >= P.maxCostPerMint) continue;
      const gain = costSol > 0 ? estSellSol(c, pos.tokens) / costSol - 1 : 0;
      if (gain < P.addGain) continue;
    }
    if (!held) {
      // Anti-chase: skip vertical candles and one-minute wonders. Demand must
      // be sustained over ~4 minutes, not a single burst we would buy the top of.
      const f150 = flow(c, slot, 150);
      const f600 = flow(c, slot, 600);
      if (probing ? (f150.net <= -0.05 && f600.net <= 0) : (f150.net <= 0 || f600.net <= 0)) continue;
      if (f600.buyers < (probing ? 3 : 8)) continue;
      if (f150.buySol / Math.max(0.01, f150.buySol + f150.sellSol) < (probing ? 0.45 : 0.58)) continue;
      if (priceChange(c, slot, 150) > (probing ? 0.80 : 0.35)) continue;
      if (c.peakPrice > 0 && 1 - c.price / c.peakPrice > (probing ? 0.45 : 0.30)) continue;
    }
    const s = score(c, slot);
    if (s >= (held ? bar + 6 : bar)) cands.push({ c, s, add: held });
  }
  cands.sort((a, b) => (b.s - a.s) || (a.c.mint < b.c.mint ? -1 : 1));

  let buysThisBatch = 0;
  for (const { c, s, add } of cands) {
    if (orders.length >= maxOrders || buysThisBatch >= 2) break;
    if (!add && committed.size >= maxPos) continue;
    // A probe never takes a slot a quality entry might need, unless the
    // guardrail shortfall is late and urgent.
    if (!add && s < P.scoreBar && committed.size > 2 && elapsed < 42_000) continue;
    const capSol = c.realSol * 0.01 * 0.97; // harness cap: 100bps of real reserve
    if (capSol < 0.012) continue;
    // Score-tiered sizing; strong demand uses the full cap, probes stay small.
    let want = s >= 82 ? 0.32 : s >= 74 ? 0.22 : s >= 66 ? 0.13 : 0.06;
    if (probing && !add && s < P.scoreBar) want = 0.022; // guardrail probe: cheap, still >= 0.01 round trip
    if (add) want = Math.min(want, P.maxCostPerMint - Number(positions.get(c.mint)?.cost ?? 0n) / SOL);
    const spend = Math.min(want, capSol, (cash / SOL) * 0.25);
    if (spend < 0.012) continue;
    const lamports = BigInt(Math.floor(spend * SOL));
    const id = `b${++orderSeq}`;
    orders.push({ side: "buy", client_id: id, mint: c.mint, quote_lamports: lamports.toString(), max_slippage_bps: P.buySlippageBps });
    pending.set(id, { mint: c.mint, side: "buy", slot });
    cash -= Number(lamports);
    buysThisBatch++;
    if (add) {
      const m = meta.get(c.mint);
      if (m) { m.adds++; m.lastAddSlot = slot; }
    } else {
      committed.add(c.mint);
      c.entries++;
      totalEntries++;
    }
  }
  return orders;
}

// ---- wire loop: one JSON line in, one reply line out per batch -------------
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl = buf.indexOf("\n");
  while (nl >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    nl = buf.indexOf("\n");
    if (!line) continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === "hello") {
      hello = msg as unknown as HelloMsg;
      cash = Number(BigInt(hello.capital.lamports));
    } else if (msg.type === "batch") {
      const batch = msg as unknown as BatchMsg;
      let orders: Order[] = [];
      try { orders = decide(batch); } catch { orders = []; }
      process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
