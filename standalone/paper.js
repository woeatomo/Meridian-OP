// Paper trading for shadow mode: virtual SOL balance, virtual positions,
// live pool prices, the same deterministic exit rules, and a PnL ledger.
//
// Enabled when shadowMode is on and paperBalanceSol > 0. Nothing here signs
// or sends a transaction; the real wallet may be empty.
//
// Position model (single-sided SOL, like the live deploy): SOL is spread over
// `bins_below + 1` bins from the entry price downward (bid_ask = more SOL in
// the lower bins). A bin the price has fallen through is token bought at that
// bin's price; a bin still above the price is SOL. Fees are an ESTIMATE from
// the pool's fee/active-TVL rate while the position is in range.
//
// Ledger: paper-trades.json (ignored by git). Report: `node cli.js paper-report`.

import fs from "node:fs";
import { config } from "../config.js";
import { repoPath } from "../repo-root.js";

const MIN = 60_000;
const DAY = 1440 * MIN;
const MAX_FEE_GAP_MS = 10 * MIN; // no fee accrual across long gaps (daemon down)
const r2 = n => Math.round(n * 100) / 100;
const r4 = n => Math.round(n * 1e4) / 1e4;

// ─── Position model (pure) ──────────────────────────────────────────────────

export function buildBins({ entry_price, amount_sol, bin_step, bins_below, shape = "bid_ask" }) {
  const r = 1 + bin_step / 1e4;
  const bins = [];
  let wsum = 0;
  for (let i = 0; i <= bins_below; i++) {
    const w = shape === "spot" ? 1 : shape === "curve" ? bins_below + 1 - i : i + 1;
    bins.push({ p: entry_price * r ** -i, w });
    wsum += w;
  }
  for (const b of bins) b.sol = (amount_sol * b.w) / wsum;
  return { bins, top: entry_price * r, bottom: bins[bins.length - 1].p };
}

/** { sol, tokens, value } of the position at price P (fees excluded). */
export function valueAt(pos, P) {
  const { bins } = buildBins(pos);
  let sol = 0, tokens = 0;
  for (const b of bins) {
    if (P > b.p) sol += b.sol;
    else tokens += b.sol / b.p;
  }
  return { sol, tokens, value: sol + tokens * P };
}

/** "left" = below the range (all token), "right" = above it (all SOL), null = in range. */
export function sideAt(pos, P) {
  const { top, bottom } = buildBins(pos);
  if (P < bottom) return "left";
  if (P >= top) return "right";
  return null;
}

/**
 * Advance one position to `now` at price P. feePctPerDay is the pool's fee
 * yield (% of active TVL per day). Mutates and returns the position.
 */
export function markPosition(pos, { price, feePctPerDay, now = Date.now(), mgmt = config.management, feeMult = config.paper.feeMult }) {
  if (!(price > 0)) return pos;
  const side = sideAt(pos, price);
  const { value } = valueAt(pos, price);
  const dt = Math.min(MAX_FEE_GAP_MS, Math.max(0, now - (pos.last_mark_at ?? pos.opened_at)));
  if (side === null && feePctPerDay > 0) {
    pos.fees_sol = (pos.fees_sol ?? 0) + value * (feePctPerDay / 100) * (dt / DAY) * feeMult;
  }
  pos.last_mark_at = now;
  pos.last_price = price;
  pos.value_sol = r4(value);
  pos.fee_per_tvl_24h = Number.isFinite(feePctPerDay) ? r2(feePctPerDay) : null;
  pos.pnl_pct = r2(((value + (pos.fees_sol ?? 0)) / pos.amount_sol - 1) * 100);
  pos.peak_pnl_pct = Math.max(pos.peak_pnl_pct ?? 0, pos.pnl_pct);
  if (mgmt.trailingTakeProfit && pos.peak_pnl_pct >= mgmt.trailingTriggerPct) pos.trailing_active = true;
  if (side && pos.oor_side !== side) pos.oor_since = now; // new excursion or flipped side
  if (!side) pos.oor_since = null;
  pos.oor_side = side;
  return pos;
}

/**
 * Same rules and order as the live bot (state.js#updatePnlAndCheckExits then
 * exit-rules.js#getDeterministicCloseRule). Returns a reason string or null.
 */
export function evaluateExit(pos, mgmt = config.management, now = Date.now()) {
  const pnl = pos.pnl_pct;
  if (pnl == null) return null;
  const oorMin = pos.oor_since ? Math.floor((now - pos.oor_since) / MIN) : 0;
  const age = Math.floor((now - pos.opened_at) / MIN);
  if (mgmt.stopLossPct != null && pnl <= mgmt.stopLossPct) return `stop loss (${pnl}% <= ${mgmt.stopLossPct}%)`;
  if (pos.trailing_active && pos.peak_pnl_pct - pnl >= mgmt.trailingDropPct) {
    return `trailing TP (peak ${pos.peak_pnl_pct}% → ${pnl}%)`;
  }
  if (pos.oor_side === "left" && oorMin >= mgmt.outOfRangeWaitMinutes) return `OOR left (${oorMin}m)`;
  if (mgmt.takeProfitPct != null && pnl >= mgmt.takeProfitPct) return `take profit (${pnl}%)`;
  if (pos.oor_side === "right" && oorMin >= (mgmt.oorRightWaitMinutes ?? 60)) return `OOR right (${oorMin}m)`;
  if (pos.fee_per_tvl_24h != null && mgmt.minFeePerTvl24h != null && pos.fee_per_tvl_24h < mgmt.minFeePerTvl24h
    && age >= (mgmt.minAgeBeforeYieldCheck ?? 60)) {
    return `low yield (${pos.fee_per_tvl_24h}% < ${mgmt.minFeePerTvl24h}%)`;
  }
  return null;
}

// ─── Ledger (persisted) ─────────────────────────────────────────────────────

export class PaperBook {
  constructor(file = repoPath("paper-trades.json"), cfg = config.paper) {
    this.file = file;
    this.cfg = cfg;
  }

  fresh() {
    return { version: 1, started_at: Date.now(), start_balance: this.cfg.balanceSol, balance: this.cfg.balanceSol, open: [], closed: [] };
  }

  // Load on every operation so `paper-reset` from the CLI applies to a running daemon.
  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (Array.isArray(data.open) && Array.isArray(data.closed) && Number.isFinite(data.balance)) return data;
    } catch { /* missing or unreadable → a new ledger, written on the first change */ }
    return this.fresh();
  }

  save(data) {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  reset() { const data = this.fresh(); this.save(data); return data; }
  balance() { return this.load().balance; }
  openPositions() { return this.load().open; }

  open({ mint, pool, pair = null, amount_sol, entry_price, bin_step, bins_below, shape = "bid_ask", label = null, now = Date.now() }) {
    const data = this.load();
    if (!(amount_sol > 0) || amount_sol > data.balance + 1e-9) throw new Error(`paper balance ${r4(data.balance)} SOL cannot cover ${amount_sol} SOL`);
    if (!(entry_price > 0) || !(bin_step > 0) || !(bins_below > 0)) throw new Error("paper entry needs price, bin step and range");
    const pos = {
      id: `paper-${now}-${mint.slice(0, 6)}`, mint, pool, pair, label,
      opened_at: now, amount_sol, entry_price, bin_step, bins_below, shape,
      fees_sol: 0, last_mark_at: now, last_price: entry_price, value_sol: amount_sol,
      pnl_pct: 0, peak_pnl_pct: 0, trailing_active: false, oor_side: null, oor_since: null, fee_per_tvl_24h: null,
    };
    data.balance = r4(data.balance - amount_sol);
    data.open.push(pos);
    this.save(data);
    return pos;
  }

  /** Persist marked copies of open positions (matched by id). */
  update(positions) {
    const data = this.load();
    const byId = new Map(positions.map(p => [p.id, p]));
    data.open = data.open.map(p => byId.get(p.id) ?? p);
    this.save(data);
  }

  close(id, reason, { now = Date.now(), swapCostPct = this.cfg.swapCostPct } = {}) {
    const data = this.load();
    const i = data.open.findIndex(p => p.id === id);
    if (i < 0) return null;
    const pos = data.open[i];
    const { sol, tokens } = valueAt(pos, pos.last_price);
    const tokenSol = tokens * pos.last_price * (1 - swapCostPct / 100);
    const realized = sol + tokenSol + (pos.fees_sol ?? 0);
    const trade = {
      ...pos, closed_at: now, reason,
      exit_price: pos.last_price,
      hold_min: Math.round((now - pos.opened_at) / MIN),
      price_change_pct: r2((pos.last_price / pos.entry_price - 1) * 100),
      fees_sol: r4(pos.fees_sol ?? 0),
      realized_sol: r4(realized),
      pnl_sol: r4(realized - pos.amount_sol),
      realized_pnl_pct: r2((realized / pos.amount_sol - 1) * 100),
    };
    data.open.splice(i, 1);
    data.closed.push(trade);
    data.balance = r4(data.balance + realized);
    this.save(data);
    return trade;
  }
}

// ─── Report (pure) ──────────────────────────────────────────────────────────

export function summarizePaper(data, now = Date.now()) {
  const closed = data.closed ?? [];
  const wins = closed.filter(t => t.pnl_sol > 0);
  const sum = (list, k) => list.reduce((s, t) => s + (Number(t[k]) || 0), 0);
  const realizedPnl = sum(closed, "pnl_sol");
  const openCost = sum(data.open ?? [], "amount_sol");
  const openMark = (data.open ?? []).reduce((s, p) => s + (p.value_sol ?? p.amount_sol) + (p.fees_sol ?? 0), 0);
  const equity = data.balance + openMark;
  const byReason = {};
  for (const t of closed) {
    const key = String(t.reason).replace(/\s*\(.*$/, "");
    const b = (byReason[key] ??= { trades: 0, pnl_sol: 0 });
    b.trades++; b.pnl_sol = r4(b.pnl_sol + t.pnl_sol);
  }
  const sorted = [...closed].sort((a, b) => a.pnl_sol - b.pnl_sol);
  const pick = t => t && { pair: t.pair ?? t.mint.slice(0, 8), pool: t.pool, pnl_sol: t.pnl_sol, pnl_pct: t.realized_pnl_pct, reason: t.reason, hold_min: t.hold_min };
  return {
    since: new Date(data.started_at).toISOString(),
    days: r2((now - data.started_at) / DAY),
    start_balance: data.start_balance,
    balance_free: r4(data.balance),
    open_positions: (data.open ?? []).length,
    open_cost_sol: r4(openCost),
    equity_sol: r4(equity),
    equity_change_pct: data.start_balance ? r2((equity / data.start_balance - 1) * 100) : null,
    closed_trades: closed.length,
    wins: wins.length,
    win_rate_pct: closed.length ? r2((wins.length / closed.length) * 100) : null,
    realized_pnl_sol: r4(realizedPnl),
    fees_sol: r4(sum(closed, "fees_sol")),
    avg_pnl_pct: closed.length ? r2(sum(closed, "realized_pnl_pct") / closed.length) : null,
    avg_hold_min: closed.length ? Math.round(sum(closed, "hold_min") / closed.length) : null,
    by_reason: byReason,
    best: pick(sorted.at(-1)),
    worst: pick(sorted[0]),
  };
}
