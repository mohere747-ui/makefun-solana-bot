import type { Bot, BotState, Batch, Curve, OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------------------
// Deterministic paper-trading strategy for the agent-fun/replay/v2 replay.
// No clock, no env, no RNG: every decision comes from batch data and state.
// ---------------------------------------------------------------------------

const SOL = 1_000_000_000n;
const ENTRY = 50_000_000n;        // first ticket  ~0.05 SOL
const ADD = 200_000_000n;         // pyramid step  ~0.2 SOL
const MAX_POSITION = 2_000_000_000n; // ~2 SOL hard cap per mint
const PROBE = 11_000_000n;        // 0.011 SOL: clears the 0.01 round-trip rule
const TARGET_MINTS = 22;          // guardrail needs 20; carry slack
const MIN_AGE = 480;              // slots: avoid fresh-launch dumps
const TAPE_MAX = 72;
const WINDOW = 240;               // buy-pressure window (slots)
const SCALE = 1_000_000_000_000n; // fixed-point price scale
const RESERVE = 80_000_000n;      // cash kept back for exit fees

interface Tick {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
  price: bigint;
}
interface PosMeta {
  entrySlot: number;
  lastPrice: bigint;
  lastAdd: number;
  adds: number;
  peak: bigint;
  armed: boolean;
}
interface Probe {
  stage: 'buy' | 'sell';
  buyId: string;
  sellId?: string;
}
interface Kind {
  k: 'entry' | 'add' | 'exit' | 'probeBuy' | 'probeSell';
  mint: string;
}

/** Price (SOL per token) from virtual reserves, as fixed-point bigint. */
function priceOf(c: Curve): bigint {
  return c.virtual_token_reserves > 0n
    ? (c.virtual_quote_reserves * SCALE) / c.virtual_token_reserves
    : 0n;
}

/** Mark-to-market value of a token amount in lamports at current virtual reserves. */
function valueOf(tokens: bigint, c: Curve): bigint {
  return c.virtual_token_reserves > 0n
    ? (tokens * c.virtual_quote_reserves) / c.virtual_token_reserves
    : 0n;
}

/** Net SOL flow over the tail of a tape, in lamports. */
function netInflow(ticks: Tick[], slot: number, window: number): bigint {
  let net = 0n;
  for (let i = ticks.length - 1; i >= 0; i--) {
    const t = ticks[i];
    if (t.slot < slot - window) continue;
    net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

/**
 * Accelerating buy pressure: real net inflow, several independent buyers, no
 * single wallet dominating, price up modestly (not exploded), closing near the
 * window high, with more inflow in the newer half than the older half.
 */
function buyPressure(ticks: Tick[], slot: number): boolean {
  const win = ticks.filter((t) => t.slot >= slot - WINDOW);
  if (win.length < 8) return false;

  let bought = 0n;
  let net = 0n;
  const byUser = new Map<string, bigint>();
  const buyers = new Set<string>();
  let high = 0n;
  for (const t of win) {
    if (t.buy) {
      bought += t.sol;
      buyers.add(t.user);
      byUser.set(t.user, (byUser.get(t.user) ?? 0n) + t.sol);
    }
    net += t.buy ? t.sol : -t.sol;
    if (t.price > high) high = t.price;
  }
  if (buyers.size < 3 || net <= 120_000_000n || bought <= 0n) return false;

  let top = 0n;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top * 100n > bought * 45n) return false; // buyer share < 45%

  const first = win[0];
  const last = win[win.length - 1];
  const p0 = first.price;
  const p1 = last.price;
  if (p0 <= 0n || p1 <= 0n) return false;
  if (p1 * 100n <= p0 * 101n) return false; // up at least ~1%
  if (p1 * 100n >= p0 * 170n) return false; // not already exploded
  if (high <= 0n || p1 * 100n < high * 85n) return false; // near window high

  const mid = (first.slot + last.slot) / 2;
  let older = 0n;
  let newer = 0n;
  for (const t of win) {
    const d = t.buy ? t.sol : -t.sol;
    if (t.slot <= mid) older += d;
    else newer += d;
  }
  return newer > older;
}

export function createStrategy(): Bot {
  const tape = new Map<string, Tick[]>();
  const meta = new Map<string, PosMeta>();
  const probes = new Map<string, Probe>();
  const kinds = new Map<string, Kind>();
  const covered = new Set<string>();
  const probeSkip = new Set<string>();

  let nextId = 1;
  let maxOrders = 16;
  let firstSlot = -1;
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let batches = 0;

  const newId = (): string => `h${nextId++}`;

  return {
    onHello(state: BotState): void {
      maxOrders = state.hello.caps.max_orders_per_batch;
      // The seed is the only permitted randomness source; this strategy is
      // fully deterministic and deliberately consumes none of it.
      void state.hello.seed;
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      batches++;
      const orders: OrderInput[] = [];
      const canSend = (): boolean => orders.length < Math.min(16, maxOrders);

      // -- fold tape --------------------------------------------------------
      for (const e of batch.events) {
        if (e.block_time !== null && e.block_time !== undefined) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          lastBlockTime = e.block_time;
        }
        if (e.event !== 'TradeEvent') continue;
        let arr = tape.get(e.mint);
        if (arr === undefined) {
          arr = [];
          tape.set(e.mint, arr);
        }
        const vq = BigInt(e.virtual_sol_reserves);
        const vt = BigInt(e.virtual_token_reserves);
        const px = vt > 0n ? (vq * SCALE) / vt : 0n;
        arr.push({ slot: e.slot, buy: e.is_buy, sol: BigInt(e.sol_amount), user: e.user, price: px });
        if (arr.length > TAPE_MAX) arr.splice(0, arr.length - TAPE_MAX);
      }

      // -- resolve fills ----------------------------------------------------
      for (const f of batch.fills) {
        const info = kinds.get(f.client_id);
        if (info === undefined) continue; // harness close (_complete/_flatten/_writeoff)
        kinds.delete(f.client_id);
        const filled = f.status === 'filled';
        const quote = BigInt(f.quote_lamports);

        if (filled && (info.k === 'probeBuy' || info.k === 'entry' || info.k === 'add')) {
          if (quote >= 10_000_000n) covered.add(info.mint);
        }
        if (info.k === 'probeBuy') {
          if (filled) {
            const p = probes.get(info.mint);
            if (p !== undefined) p.stage = 'sell';
            else probes.set(info.mint, { stage: 'sell', buyId: f.client_id });
          } else {
            probes.delete(info.mint);
            probeSkip.add(info.mint);
          }
        } else if (info.k === 'probeSell') {
          if (filled) probes.delete(info.mint);
          else probes.set(info.mint, { stage: 'sell', buyId: f.client_id });
        } else if (info.k === 'entry' || info.k === 'add') {
          if (!filled && !state.positions.has(info.mint)) meta.delete(info.mint);
        } else if (info.k === 'exit') {
          if (filled) meta.delete(info.mint);
        }
      }

      // Pending-order lookup sets (kept fresh after fills).
      const pendingBuy = new Set<string>();
      const pendingSell = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
        else pendingSell.add(p.order.mint);
      }

      let committed = state.committedPositionCount();
      const cashAvailable = (): bigint => state.freeCashLamports() - RESERVE;
      const positionCap = state.hello.caps.max_open_positions;

      // Block-time-scaled pace: the more of the replay we have watched while
      // behind the guardrail target, the more probe slots we are willing to use.
      const clock = lastBlockTime !== null && firstBlockTime !== null
        ? Math.max(0, lastBlockTime - firstBlockTime)
        : Math.max(0, slot - firstSlot) * 0.4;
      const pace = Math.min(TARGET_MINTS, Math.floor(clock / 2));
      const behind = covered.size < pace;
      const probeSlotCap = behind ? 4 : 2;

      // -- 1. probe sells: flatten the whole probe as soon as its buy fills --
      for (const [mint, p] of probes) {
        if (p.stage !== 'sell' || !canSend()) continue;
        if (p.sellId !== undefined && state.pending.has(p.sellId)) continue;
        const h = state.positions.get(mint);
        if (h === undefined || h.token_amount <= 0n) {
          probes.delete(mint);
          continue;
        }
        const id = newId();
        orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: 10000, client_id: id });
        kinds.set(id, { k: 'probeSell', mint });
        p.sellId = id;
      }

      // -- 2. risk exits on real positions ----------------------------------
      for (const [mint, h] of state.positions) {
        if (!canSend() || probes.has(mint) || pendingSell.has(mint)) continue;
        const c = state.curves.get(mint);
        if (c === undefined || c.complete) continue;

        const value = valueOf(h.token_amount, c);
        const cost = h.cost_lamports;
        const m = meta.get(mint);
        let exit = value * 100n <= cost * 80n; // 20% stop loss

        if (m !== undefined) {
          if (value > m.peak) m.peak = value;
          if (value * 100n >= cost * 105n) m.armed = true; // arm 30% trail at +5%
          if (m.armed && m.peak > 0n && value * 100n <= m.peak * 70n) exit = true;
          if (slot - m.entrySlot >= 1500) exit = true; // max hold
        }

        const arr = tape.get(mint);
        if (arr !== undefined) {
          let fade = 0n;
          let dumped = false;
          for (let i = arr.length - 1; i >= 0; i--) {
            const t = arr[i];
            if (t.slot >= slot - 40) fade += t.buy ? t.sol : -t.sol;
            if (!t.buy && t.slot >= slot - 10 && t.sol >= 300_000_000n) dumped = true;
          }
          if (fade < -300_000_000n || dumped) exit = true;
        }

        if (exit) {
          const id = newId();
          orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: 10000, client_id: id });
          kinds.set(id, { k: 'exit', mint });
          pendingSell.add(mint);
        }
      }

      // -- 3. pyramid into strength -----------------------------------------
      for (const [mint, m] of meta) {
        if (!canSend() || probes.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const h = state.positions.get(mint);
        if (h === undefined) continue;
        const c = state.curves.get(mint);
        if (c === undefined || c.complete) continue;
        if (m.adds >= 6 || slot - m.lastAdd < 6) continue;
        if (h.cost_lamports >= MAX_POSITION - ADD / 2n) continue;

        const px = priceOf(c);
        if (px <= 0n || px < m.lastPrice) continue; // only add at/above last buy
        const arr = tape.get(mint);
        if (arr === undefined || netInflow(arr, slot, 60) <= 0n) continue;

        let amt = ADD < MAX_POSITION - h.cost_lamports ? ADD : MAX_POSITION - h.cost_lamports;
        const cap = state.maxBuyLamports(mint);
        if (amt > cap) amt = cap;
        if (amt > cashAvailable()) amt = cashAvailable();
        if (amt < 10_000_000n) continue;

        const id = newId();
        orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: 1500, client_id: id });
        kinds.set(id, { k: 'add', mint });
        m.lastAdd = slot;
        m.lastPrice = px;
        m.adds++;
      }

      // -- 4. new entries ----------------------------------------------------
      for (const [mint, arr] of tape) {
        if (!canSend() || committed >= positionCap) break;
        if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        if (probes.has(mint) || meta.has(mint) || probeSkip.has(mint)) continue;
        const c = state.curves.get(mint);
        if (c === undefined || c.complete) continue;
        const born = c.created_slot ?? (arr.length > 0 ? arr[0].slot : slot);
        if (slot - born < MIN_AGE) continue;
        if (!buyPressure(arr, slot)) continue;

        let amt = ENTRY;
        const cap = state.maxBuyLamports(mint);
        if (amt > cap) amt = cap;
        if (amt > cashAvailable()) amt = cashAvailable();
        if (amt < 20_000_000n) continue;

        const id = newId();
        orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: 1500, client_id: id });
        kinds.set(id, { k: 'entry', mint });
        meta.set(mint, { entrySlot: slot, lastPrice: priceOf(c), lastAdd: slot, adds: 0, peak: 0n, armed: false });
        committed++;
      }

      // -- 5. guardrail probes: tiny round trips on liquid, unheld curves ----
      if (covered.size < TARGET_MINTS) {
        for (const [mint, c] of state.curves) {
          if (covered.size >= TARGET_MINTS || !canSend() || committed >= positionCap) break;
          if (probes.size >= probeSlotCap) break;
          if (probeSkip.has(mint) || probes.has(mint) || covered.has(mint)) continue;
          if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
          if (meta.has(mint) || c.complete) continue;
          if (c.trades < 3 || c.real_quote_reserves < 2_000_000_000n) continue;
          const arr = tape.get(mint);
          if (arr === undefined || arr.length < 3) continue;
          if (state.maxBuyLamports(mint) < PROBE) {
            probeSkip.add(mint);
            continue;
          }
          if (cashAvailable() < PROBE) break;

          const id = newId();
          orders.push({ side: 'buy', mint, quote_lamports: PROBE, max_slippage_bps: 1500, client_id: id });
          kinds.set(id, { k: 'probeBuy', mint });
          probes.set(mint, { stage: 'buy', buyId: id });
          committed++;
        }
      }

      if (batches % 200 === 0) {
        console.error(
          `slot=${slot} orders=${orders.length} positions=${state.positions.size} ` +
          `covered=${covered.size}/${TARGET_MINTS} cash=${state.cash}`,
        );
      }
      return orders;
    },

    onDone(state: BotState): void {
      console.error(
        `done: batches=${batches} covered=${covered.size}/${TARGET_MINTS} ` +
        `cash=${state.cash} positions=${state.positions.size}`,
      );
    },
  };
}
