/**
 * Persistent agent state — stored in state.json.
 *
 * Tracks position metadata that isn't available on-chain:
 * - When a position was deployed
 * - Strategy and bin config used
 * - When it first went out of range
 * - Actions taken (claims, rebalances)
 */

import fs from "fs";
import { log } from "./logger.js";
import { repoPath } from "./repo-root.js";

const STATE_FILE = repoPath("state.json");

const MAX_RECENT_EVENTS = 20;
const MAX_INSTRUCTION_LENGTH = 280;

function sanitizeStoredText(text, maxLen = MAX_INSTRUCTION_LENGTH) {
  if (text == null) return null;
  const cleaned = String(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[<>`]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned || null;
}

function load() {
  if (!fs.existsSync(STATE_FILE)) {
    return { positions: {}, recentEvents: [], lastUpdated: null };
  }
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch (err) {
    log("state_error", `Failed to read state.json: ${err.message}`);
    return { positions: {}, lastUpdated: null };
  }
}

function save(state) {
  try {
    state.lastUpdated = new Date().toISOString();
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    log("state_error", `Failed to write state.json: ${err.message}`);
  }
}

// ─── Position Registry ─────────────────────────────────────────

/**
 * Record a newly deployed position.
 */
export function trackPosition({
  position,
  pool,
  pool_name,
  strategy,
  bin_range = {},
  amount_sol,
  amount_x = 0,
  active_bin,
  bin_step,
  volatility,
  fee_tvl_ratio,
  organic_score,
  initial_value_usd,
  signal_snapshot = null,
  entry_mcap = null,
  entry_tvl = null,
  entry_volume = null,
  entry_holders = null,
  cost_basis_sol = null,
  quote_mint = null,     // Meridian-OP: token-USDC pools (null/SOL = classic SOL pair)
  quote_symbol = "SOL",
  amount_quote = null,   // UI amount of the quote deposited (USDC for USDC pools)
}) {
  const state = load();
  state.positions[position] = {
    position,
    pool,
    pool_name,
    strategy,
    bin_range,
    amount_sol,
    amount_x,
    // Meridian-OP: SOL actually committed (single-sided SOL deploy = amount_sol). Basis for our own PnL %.
    cost_basis_sol: cost_basis_sol ?? (Number(amount_x) > 0 ? null : (Number(amount_sol) > 0 ? Number(amount_sol) : null)),
    quote_symbol: quote_symbol || "SOL",
    quote_mint: quote_mint ?? null,
    amount_quote: amount_quote ?? null,
    // Meridian-OP: quote actually committed for non-SOL pairs (USDC). Basis for own PnL % in that quote.
    cost_basis_quote: quote_symbol && quote_symbol !== "SOL" && Number(amount_quote) > 0 ? Number(amount_quote) : null,
    active_bin_at_deploy: active_bin,
    bin_step,
    volatility,
    fee_tvl_ratio,
    initial_fee_tvl_24h: fee_tvl_ratio,
    organic_score,
    initial_value_usd,
    entry_mcap,
    entry_tvl,
    entry_volume,
    entry_holders,
    signal_snapshot: signal_snapshot || null,
    deployed_at: new Date().toISOString(),
    out_of_range_since: null,
    last_claim_at: null,
    total_fees_claimed_usd: 0,
    rebalance_count: 0,
    closed: false,
    closed_at: null,
    notes: [],
    peak_pnl_pct: 0,
    pending_peak_pnl_pct: null,
    pending_peak_confirm_count: 0,
    pending_peak_started_at: null,
    pending_exit_action: null,
    pending_exit_count: 0,
    pending_exit_started_at: null,
    trailing_active: false,
  };
  pushEvent(state, { action: "deploy", position, pool_name: pool_name || pool });
  save(state);
  log("state", `Tracked new position: ${position} in pool ${pool}`);
}

/**
 * Mark a position as out of range (sets timestamp on first detection).
 */
export function markOutOfRange(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  if (!pos.out_of_range_since) {
    pos.out_of_range_since = new Date().toISOString();
    save(state);
    log("state", `Position ${position_address} marked out of range`);
  }
}

/**
 * Mark a position as back in range (clears OOR timestamp).
 */
export function markInRange(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  if (pos.out_of_range_since) {
    pos.out_of_range_since = null;
    save(state);
    log("state", `Position ${position_address} back in range`);
  }
}

/**
 * How many minutes has a position been out of range?
 * Returns 0 if currently in range.
 */
export function minutesOutOfRange(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || !pos.out_of_range_since) return 0;
  const ms = Date.now() - new Date(pos.out_of_range_since).getTime();
  return Math.floor(ms / 60000);
}

/**
 * Record a fee claim event.
 */
export function recordClaim(position_address, fees_usd) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  pos.last_claim_at = new Date().toISOString();
  pos.total_fees_claimed_usd = (pos.total_fees_claimed_usd || 0) + (fees_usd || 0);
  pos.notes.push(`Claimed ~$${fees_usd?.toFixed(2) || "?"} fees at ${pos.last_claim_at}`);
  save(state);
}

/**
 * Append to the recent events log (shown in every prompt).
 */
function pushEvent(state, event) {
  if (!state.recentEvents) state.recentEvents = [];
  state.recentEvents.push({ ts: new Date().toISOString(), ...event });
  if (state.recentEvents.length > MAX_RECENT_EVENTS) {
    state.recentEvents = state.recentEvents.slice(-MAX_RECENT_EVENTS);
  }
}

/**
 * Mark a position as closed.
 */
export function recordClose(position_address, reason) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  pos.closed = true;
  pos.closed_at = new Date().toISOString();
  pos.notes.push(`Closed at ${pos.closed_at}: ${reason}`);
  pushEvent(state, { action: "close", position: position_address, pool_name: pos.pool_name || pos.pool, reason });
  save(state);
  log("state", `Position ${position_address} marked closed: ${reason}`);
}

/**
 * Meridian-OP reshape lineage. Attach lineage to a freshly tracked position and carry
 * over trailing-TP state (peak + trailing flag) from the position it replaced, so the
 * chained PnL keeps its peak instead of re-arming from zero.
 */
/**
 * Meridian-OP in-place (token-only) reshape: same position, so PnL is NOT chained (pnl_factor
 * stays as it was, default 1). Only the reshape bookkeeping moves: count, time, anchor bin.
 */
export function recordInPlaceReshape(position_address, { activeBin, anchorTopBin = null } = {}) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return null;
  const prev = pos.lineage || {};
  pos.lineage = {
    root_position: prev.root_position ?? position_address,
    previous_position: prev.previous_position ?? null,
    initial_value_usd: prev.initial_value_usd ?? pos.initial_value_usd ?? null,
    started_at: prev.started_at ?? pos.deployed_at,
    pnl_factor: Number.isFinite(Number(prev.pnl_factor)) ? Number(prev.pnl_factor) : 1,
    reshape_count: (prev.reshape_count ?? 0) + 1,
    anchor_top_bin: prev.anchor_top_bin ?? anchorTopBin ?? pos.bin_range?.max ?? null,
    last_reshape_at: new Date().toISOString(),
    last_reshape_bin: activeBin ?? null,
  };
  pos.rebalance_count = pos.lineage.reshape_count;
  pushEvent(state, { action: "reshape", position: position_address, pool_name: pos.pool_name || pos.pool, reason: `in-place token reshape #${pos.lineage.reshape_count}` });
  save(state);
  return pos.lineage;
}

/**
 * Meridian-OP: mark which PnL basis a position's peak/trailing state was built on. When the basis
 * changes (e.g. switching to own SOL PnL), old peaks are meaningless — reset them to the current
 * value so a stale / glitched peak can't fire a trailing exit.
 */
export function setPnlBasis(position_address, basis, currentPnlPct) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.pnl_basis === basis) return false;
  pos.pnl_basis = basis;
  pos.peak_pnl_pct = Number.isFinite(Number(currentPnlPct)) ? Math.max(0, Number(currentPnlPct)) : 0;
  pos.trailing_active = false;
  pos.pending_peak_pnl_pct = null;
  pos.pending_peak_confirm_count = 0;
  pos.pending_exit_action = null;
  pos.pending_exit_count = 0;
  save(state);
  log("state", `Position ${position_address} PnL basis → ${basis}; peak reset to ${pos.peak_pnl_pct.toFixed(2)}%`);
  return true;
}

export function setPositionLineage(position_address, lineage, carry = {}) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return false;
  pos.lineage = {
    root_position: lineage.root_position ?? null,
    previous_position: lineage.previous_position ?? null,
    initial_value_usd: lineage.initial_value_usd ?? null,
    started_at: lineage.started_at ?? pos.deployed_at,
    pnl_factor: Number.isFinite(Number(lineage.pnl_factor)) ? Number(lineage.pnl_factor) : 1,
    reshape_count: lineage.reshape_count ?? 1,
    anchor_top_bin: lineage.anchor_top_bin ?? null,
    last_reshape_at: lineage.last_reshape_at ?? new Date().toISOString(),
    last_reshape_bin: lineage.last_reshape_bin ?? null,
    // Own-PnL basis across a full-reshape lineage: original SOL committed + absolute PnL (SOL)
    // already booked by the positions this one replaced.
    cost_basis_sol: Number.isFinite(Number(lineage.cost_basis_sol)) ? Number(lineage.cost_basis_sol) : null,
    carried_pnl_sol: Number.isFinite(Number(lineage.carried_pnl_sol)) ? Number(lineage.carried_pnl_sol) : 0,
  };
  pos.rebalance_count = pos.lineage.reshape_count;
  if (carry.peak_pnl_pct != null) pos.peak_pnl_pct = carry.peak_pnl_pct;
  if (carry.trailing_active != null) pos.trailing_active = !!carry.trailing_active;
  pushEvent(state, { action: "reshape", position: position_address, pool_name: pos.pool_name || pos.pool, reason: `reshape #${pos.lineage.reshape_count}` });
  save(state);
  log("state", `Position ${position_address} lineage set: reshape #${pos.lineage.reshape_count}, pnl_factor ${pos.lineage.pnl_factor.toFixed(4)}`);
  return true;
}

/** Meridian-OP partial TP progress: { tp1_done, tp2_done, withdrawn_fraction, history[] }. */
export function setPartialTpState(position_address, patch) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || !patch) return null;
  const prev = pos.partial_tp || { tp1_done: false, tp2_done: false, withdrawn_fraction: 0, history: [] };
  pos.partial_tp = {
    tp1_done: patch.tp1_done ?? prev.tp1_done,
    tp2_done: patch.tp2_done ?? prev.tp2_done,
    withdrawn_fraction: Number.isFinite(Number(patch.withdrawn_fraction)) ? Number(patch.withdrawn_fraction) : prev.withdrawn_fraction,
    history: Array.isArray(patch.history) ? patch.history.slice(-10) : prev.history,
  };
  save(state);
  return pos.partial_tp;
}

/**
 * Meridian-OP Smart Wallet Exit Watch: the trigger wallets (and THEIR DLMM positions)
 * whose convergence caused this entry. Values are base58 addresses / numeric strings.
 */
export function setTriggerWallets(position_address, triggers) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || !Array.isArray(triggers) || !triggers.length) return false;
  const addr = (v) => (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(v || "")) ? String(v) : null);
  pos.trigger_wallets = triggers
    .map((t) => ({
      wallet: addr(t.wallet),
      position: addr(t.position),
      pool: addr(t.pool),
      shares: /^\d+$/.test(String(t.shares ?? "")) ? String(t.shares) : null,
    }))
    .filter((t) => t.wallet && t.position && t.pool && t.shares)
    .slice(0, 10);
  save(state);
  return pos.trigger_wallets.length > 0;
}

/** v-03 shape selector: remember which shape was chosen/deployed and why (cli.js shapes). */
export function setPositionShape(position_address, shape) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || !shape) return false;
  pos.shape = {
    chosen: shape.chosen === "spot" ? "spot" : "bid_ask",
    deployed: String(shape.deployed || pos.strategy || "bid_ask").slice(0, 20),
    mode: String(shape.mode || "auto").slice(0, 10),
    reason: sanitizeStoredText(shape.reason, 200),
    inputs: shape.inputs ?? null,
    at: shape.at ?? new Date().toISOString(),
  };
  save(state);
  return true;
}

/** Meridian-OP regime gate (log-only): remember that a position was opened in a "bad" regime. */
export function setPositionRegimeFlag(position_address, flag) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || !flag) return false;
  pos.regime_flag = {
    mode: flag.mode ?? "log",
    reason: sanitizeStoredText(flag.reason, 200),
    at: flag.at ?? new Date().toISOString(),
    sol_24h: flag.sol_24h ?? null,
    btc_1h: flag.btc_1h ?? null,
  };
  save(state);
  return true;
}

// ─── Portfolio guard state (Meridian-OP daily loss + kill switch) ──
// { day, day_start_equity, peak_equity, last_equity, last_at, unit,
//   day_blocked, day_blocked_reason, kill_switch_until, kill_switch_reason, alerts: {key: iso} }

export function getPortfolioState() {
  return load().portfolio || {};
}

export function savePortfolioState(patch) {
  const state = load();
  state.portfolio = { ...(state.portfolio || {}), ...patch };
  save(state);
  return state.portfolio;
}

// ─── Pending swaps (Meridian-OP swap guard) ────────────────────
// Base tokens left in the wallet because the swap guard blocked (price impact
// too high) or Jupiter failed. The management cycle retries them.

export function addPendingSwap(mint, reason, outputMint = "SOL") {
  if (!mint) return;
  const state = load();
  state.pendingSwaps = state.pendingSwaps || {};
  const prev = state.pendingSwaps[mint];
  state.pendingSwaps[mint] = {
    reason: sanitizeStoredText(reason, 120),
    first_at: prev?.first_at || new Date().toISOString(),
    last_at: new Date().toISOString(),
    attempts: (prev?.attempts ?? 0) + 1,
    output_mint: outputMint || prev?.output_mint || "SOL", // Meridian-OP: USDC positions sell back to USDC
  };
  save(state);
}

export function clearPendingSwap(mint) {
  const state = load();
  if (!state.pendingSwaps?.[mint]) return;
  delete state.pendingSwaps[mint];
  save(state);
}

export function getPendingSwaps() {
  return load().pendingSwaps || {};
}

/**
 * Set a persistent instruction for a position (e.g. "hold until 5% profit").
 * Overwrites any previous instruction. Pass null to clear.
 */
export function setPositionInstruction(position_address, instruction) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return false;
  pos.instruction = sanitizeStoredText(instruction);
  save(state);
  log("state", `Position ${position_address} instruction set: ${pos.instruction}`);
  return true;
}

/**
 * Raise the confirmed peak PnL only after `confirmTicks` consecutive polls where the
 * candidate stays above the current peak. With the 3s RPC poller this confirms a real
 * high in ~3-6s and prevents a single noisy tick from inflating the peak (which would
 * otherwise arm a false trailing-drop). Replaces the old 15s setTimeout recheck.
 * Returns true when the peak was raised this call.
 */
export function confirmPeak(position_address, candidatePnlPct, confirmTicks = 2) {
  if (candidatePnlPct == null) return false;
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return false;

  const currentPeak = pos.peak_pnl_pct ?? 0;
  // No new high — drop any pending peak candidate.
  if (candidatePnlPct <= currentPeak) {
    if (pos.pending_peak_pnl_pct != null) {
      pos.pending_peak_pnl_pct = null;
      pos.pending_peak_confirm_count = 0;
      save(state);
    }
    return false;
  }

  // Same-or-higher candidate as the pending one → another confirming tick.
  if (pos.pending_peak_pnl_pct != null && candidatePnlPct >= pos.pending_peak_pnl_pct) {
    pos.pending_peak_confirm_count = (pos.pending_peak_confirm_count ?? 1) + 1;
    pos.pending_peak_pnl_pct = candidatePnlPct;
  } else {
    // New / lower-than-pending candidate → start a fresh confirmation streak.
    pos.pending_peak_pnl_pct = candidatePnlPct;
    pos.pending_peak_confirm_count = 1;
    pos.pending_peak_started_at = new Date().toISOString();
  }

  if (pos.pending_peak_confirm_count >= confirmTicks) {
    pos.peak_pnl_pct = Math.max(currentPeak, pos.pending_peak_pnl_pct);
    pos.pending_peak_pnl_pct = null;
    pos.pending_peak_confirm_count = 0;
    pos.pending_peak_started_at = null;
    save(state);
    log("state", `Position ${position_address} peak PnL confirmed at ${pos.peak_pnl_pct.toFixed(2)}% (${confirmTicks} ticks)`);
    return true;
  }

  save(state);
  return false;
}

/**
 * Consecutive-tick confirmation for an exit signal. The fast poller calls this every
 * tick with the exit action string detected this poll (or null when no exit). An exit
 * only fires after `confirmTicks` consecutive polls report the SAME action — so a single
 * noisy tick can't close a position. Streak resets whenever the signal clears or changes.
 * Returns { fire, action, count }.
 */
/**
 * v-03: is the price moving fast right now? Uses the dump-detector annotations on the row:
 * dump_confirmed, bins_down_10m >= dumpBinDrop, price_change_15m_pct <= -dumpPriceDropPct. Pure.
 */
export function isFastMove(p, cfg = {}) {
  if (p?.dump_confirmed === true) return true;
  if (Number(p?.bins_down_10m ?? 0) >= Number(cfg.dumpBinDrop ?? 8)) return true;
  const c = p?.price_change_15m_pct;
  return c != null && Number.isFinite(Number(c)) && Number(c) <= -Number(cfg.dumpPriceDropPct ?? 5);
}

/**
 * Meridian-OP v-03. Exit rugi (SL, Emergency SL, range stop, dump cepat, OOR kiri) digabung jadi satu
 * kunci "LOSS_EXIT" supaya streak konfirmasi tidak reset saat sinyalnya berganti (mis. RULE_0 -> STOP_LOSS),
 * dan cukup `lossExitConfirmTicks` tick (default 1). Sinyal lain (TP, trailing, partial) tidak berubah.
 * Pure. Return { key, ticks, loss }.
 */
const LOSS_SIGNALS = new Set(["STOP_LOSS", "OUT_OF_RANGE", "RULE_0", "RULE_1", "RULE_7", "RULE_8"]);
export function exitConfirmPolicy(signal, confirmTicks = 2, mgmtConfig = {}) {
  if (!signal || !LOSS_SIGNALS.has(signal)) return { key: signal, ticks: confirmTicks, loss: false };
  const t = Number(mgmtConfig.lossExitConfirmTicks ?? 1);
  return { key: "LOSS_EXIT", ticks: Math.max(1, Number.isFinite(t) ? t : 1), loss: true };
}

/** v-03: urutkan posisi supaya yang paling rugi diproses dulu di poller (satu aksi per tick). Pure. */
export function lossFirstOrder(positions) {
  const v = (p) => (p?.pnl_pct == null || !Number.isFinite(Number(p.pnl_pct)) ? 0 : Number(p.pnl_pct));
  return [...(positions || [])].sort((a, b) => v(a) - v(b));
}

export function registerExitSignal(position_address, signal, confirmTicks = 2) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return { fire: false, action: null, count: 0 };

  if (!signal) {
    if (pos.pending_exit_action != null) {
      pos.pending_exit_action = null;
      pos.pending_exit_count = 0;
      save(state);
    }
    return { fire: false, action: null, count: 0 };
  }

  if (pos.pending_exit_action === signal) {
    pos.pending_exit_count = (pos.pending_exit_count ?? 1) + 1;
  } else {
    pos.pending_exit_action = signal;
    pos.pending_exit_count = 1;
    pos.pending_exit_started_at = new Date().toISOString();
  }

  const count = pos.pending_exit_count;
  const fire = count >= confirmTicks;
  if (fire) {
    pos.pending_exit_action = null;
    pos.pending_exit_count = 0;
    pos.pending_exit_started_at = null;
  }
  save(state);
  if (fire) log("state", `Position ${position_address} exit signal "${signal}" confirmed (${confirmTicks} ticks)`);
  return { fire, action: signal, count };
}

/**
 * Get all tracked positions (optionally filter open-only).
 */
export function getTrackedPositions(openOnly = false) {
  const state = load();
  const all = Object.values(state.positions);
  return openOnly ? all.filter((p) => !p.closed) : all;
}

/**
 * Get a single tracked position.
 */
export function getTrackedPosition(position_address) {
  const state = load();
  return state.positions[position_address] || null;
}

/**
 * Summarize state for the agent system prompt.
 */
export function getStateSummary() {
  const state = load();
  const open = Object.values(state.positions).filter((p) => !p.closed);
  const closed = Object.values(state.positions).filter((p) => p.closed);
  const totalFeesClaimed = Object.values(state.positions)
    .reduce((sum, p) => sum + (p.total_fees_claimed_usd || 0), 0);

  return {
    open_positions: open.length,
    closed_positions: closed.length,
    total_fees_claimed_usd: Math.round(totalFeesClaimed * 100) / 100,
    positions: open.map((p) => ({
      position: p.position,
      pool: p.pool,
      strategy: p.strategy,
      deployed_at: p.deployed_at,
      out_of_range_since: p.out_of_range_since,
      minutes_out_of_range: minutesOutOfRange(p.position),
      total_fees_claimed_usd: p.total_fees_claimed_usd,
      initial_fee_tvl_24h: p.initial_fee_tvl_24h,
      rebalance_count: p.rebalance_count,
      instruction: p.instruction || null,
    })),
    last_updated: state.lastUpdated,
    recent_events: (state.recentEvents || []).slice(-10),
  };
}

/**
 * Check all exit conditions for a position (trailing TP, stop loss, OOR, low yield).
 * Updates peak_pnl_pct, trailing_active, and OOR state.
 * @param {string} position_address
 * @param {object} positionData - fields from getMyPositions: pnl_pct, in_range, fee_per_tvl_24h
 * @param {object} mgmtConfig
 * Returns { action, reason } or null if no exit needed.
 */
export function updatePnlAndCheckExits(position_address, positionData, mgmtConfig) {
  const { pnl_pct: currentPnlPct, pnl_pct_suspicious, in_range, fee_per_tvl_24h } = positionData;
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return null;

  let changed = false;

  // Activate trailing TP once trigger threshold is reached
  const trailingGateOpen = !(mgmtConfig.partialTpEnabled && mgmtConfig.trailingAfterTp1 !== false) || !!pos.partial_tp?.tp1_done;
  if (mgmtConfig.trailingTakeProfit && trailingGateOpen && !pos.trailing_active && (pos.peak_pnl_pct ?? 0) >= mgmtConfig.trailingTriggerPct) {
    pos.trailing_active = true;
    changed = true;
    log("state", `Position ${position_address} trailing TP activated (confirmed peak: ${pos.peak_pnl_pct}%)`);
  }

  // Update OOR state
  if (in_range === false && !pos.out_of_range_since) {
    pos.out_of_range_since = new Date().toISOString();
    changed = true;
    log("state", `Position ${position_address} marked out of range`);
  } else if (in_range === true && pos.out_of_range_since) {
    pos.out_of_range_since = null;
    pos.oor_fast = false;
    changed = true;
    log("state", `Position ${position_address} back in range`);
  }

  if (changed) save(state);

  // ── Stop loss ──────────────────────────────────────────────────
  if (!pnl_pct_suspicious && currentPnlPct != null && mgmtConfig.stopLossPct != null && currentPnlPct <= mgmtConfig.stopLossPct) {
    return {
      action: "STOP_LOSS",
      reason: `Stop loss: PnL ${currentPnlPct.toFixed(2)}% <= ${mgmtConfig.stopLossPct}%`,
    };
  }

  // ── Trailing TP ────────────────────────────────────────────────
  if (!pnl_pct_suspicious && pos.trailing_active) {
    const dropFromPeak = pos.peak_pnl_pct - currentPnlPct;
    if (dropFromPeak >= mgmtConfig.trailingDropPct) {
      return {
        action: "TRAILING_TP",
        reason: `Trailing TP: peak ${pos.peak_pnl_pct.toFixed(2)}% → current ${currentPnlPct.toFixed(2)}% (dropped ${dropFromPeak.toFixed(2)}% >= ${mgmtConfig.trailingDropPct}%)`,
        needs_confirmation: true,
        peak_pnl_pct: pos.peak_pnl_pct,
        current_pnl_pct: currentPnlPct,
        drop_from_peak_pct: dropFromPeak,
      };
    }
  }

  // ── Out of range too long ──────────────────────────────────────
  // Meridian-OP: hanya OOR KIRI (harga di bawah range = posisi penuh token) yang ditutup
  // ketat setelah outOfRangeWaitMinutes. OOR KANAN (harga di atas range = posisi penuh SOL)
  // diserahkan ke exit-rules Rule 3/4 (close bila PnL >= 0, HOLD bila minus sampai
  // oorRightMaxWaitMinutes / oorRightMaxBinsAbove). Arah tak diketahui -> perilaku lama (ketat).
  const { active_bin, upper_bin } = positionData;
  const isOorRight = active_bin != null && upper_bin != null && active_bin > upper_bin;
  if (pos.out_of_range_since && !isOorRight) {
    const minutesOOR = Math.floor((Date.now() - new Date(pos.out_of_range_since).getTime()) / 60000);
    // v-03: OOR kiri yang pasti (harga di bawah range = posisi penuh token yang sedang turun)
    // pakai batas sendiri yang jauh lebih pendek; arah tak diketahui tetap pakai batas lama.
    const isOorLeft = active_bin != null && positionData.lower_bin != null && active_bin < positionData.lower_bin;
    // Candle kencang selama OOR kiri -> kunci status "fast" sampai posisi kembali in range.
    if (isOorLeft && !pos.oor_fast && isFastMove(positionData, mgmtConfig)) {
      pos.oor_fast = true;
      save(state);
      log("state", `Position ${position_address} OOR left with fast candles — wait ${mgmtConfig.oorLeftFastWaitMinutes ?? 10}m`);
    }
    const waitLimit = !isOorLeft ? mgmtConfig.outOfRangeWaitMinutes
      : pos.oor_fast ? (mgmtConfig.oorLeftFastWaitMinutes ?? 10)
      : (mgmtConfig.oorLeftWaitMinutes ?? mgmtConfig.outOfRangeWaitMinutes);
    if (minutesOOR >= waitLimit) {
      return {
        action: "OUT_OF_RANGE",
        reason: `Out of range${isOorLeft ? ` (below range${pos.oor_fast ? ", fast candles" : ""})` : ""} for ${minutesOOR}m (limit: ${waitLimit}m)`,
      };
    }
  }

  // ── Low yield (only after position has had time to accumulate fees) ───
  const { age_minutes } = positionData;
  const minAgeForYieldCheck = mgmtConfig.minAgeBeforeYieldCheck ?? 60;
  if (
    fee_per_tvl_24h != null &&
    mgmtConfig.minFeePerTvl24h != null &&
    fee_per_tvl_24h < mgmtConfig.minFeePerTvl24h &&
    (age_minutes == null || age_minutes >= minAgeForYieldCheck)
  ) {
    return {
      action: "LOW_YIELD",
      reason: `Low yield: fee/TVL ${fee_per_tvl_24h.toFixed(2)}% < min ${mgmtConfig.minFeePerTvl24h}% (age: ${age_minutes ?? "?"}m)`,
    };
  }

  return null;
}

// ─── Briefing Tracking ─────────────────────────────────────────

/**
 * Get the date (YYYY-MM-DD UTC) when the last briefing was sent.
 */
export function getLastBriefingDate() {
  const state = load();
  return state._lastBriefingDate || null;
}

/**
 * Record that the briefing was sent today.
 */
export function setLastBriefingDate() {
  const state = load();
  state._lastBriefingDate = new Date().toISOString().slice(0, 10); // YYYY-MM-DD UTC
  save(state);
}

/**
 * Reconcile local state with actual on-chain positions.
 * Marks any local open positions as closed if they are not in the on-chain list.
 */
const SYNC_GRACE_MS = 5 * 60_000; // don't auto-close positions deployed < 5 min ago

export function syncOpenPositions(active_addresses) {
  const state = load();
  const activeSet = new Set(active_addresses);
  let changed = false;

  for (const posId in state.positions) {
    const pos = state.positions[posId];
    if (pos.closed || activeSet.has(posId)) continue;

    // Grace period: newly deployed positions may not be indexed yet
    const deployedAt = pos.deployed_at ? new Date(pos.deployed_at).getTime() : 0;
    if (Date.now() - deployedAt < SYNC_GRACE_MS) {
      log("state", `Position ${posId} not on-chain yet — within grace period, skipping auto-close`);
      continue;
    }

    pos.closed = true;
    pos.closed_at = new Date().toISOString();
    pos.notes.push(`Auto-closed during state sync (not found on-chain)`);
    changed = true;
    log("state", `Position ${posId} auto-closed (missing from on-chain data)`);
  }

  if (changed) save(state);
}
