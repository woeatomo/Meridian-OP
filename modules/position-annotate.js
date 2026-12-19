// position-annotate.js — Meridian-OP. Dipanggil sekali per fetch posisi (getMyPositions)
// SEBELUM rule exit dievaluasi. Menambahkan ke tiap posisi:
//   - pnl_pct berantai (lineage) untuk posisi hasil reshape: SL/TP/trailing menghitung
//     dari modal awal, bukan dari deposit ulang. pnl_pct asli disimpan di pnl_pct_raw.
//   - dump_confirmed / dump_signals / bins_down_10m / price_change_15m_pct / low_bin_10m
//     dari modules/dump-detector.js (dipakai exit-rules Rule 0 + reshape-manager).
//   - oor_side: "left" (harga di bawah range) | "right" (di atas) | null.

import { config } from "../config.js";
import { log } from "../logger.js";
import { getTrackedPosition, setPnlBasis } from "../state.js";
import { recordTick, assessDump, fetchPoolCandles, pruneHistory } from "./dump-detector.js";
import { getWalletExitState } from "./wallet-exit-watch.js";

const round2 = v => Math.round(v * 100) / 100;
const lastDumpState = new Map(); // position -> boolean (log hanya saat berubah)

/** Gabungkan faktor PnL lineage dengan PnL posisi saat ini. Pure. */
export function chainPnlPct(rawPnlPct, pnlFactor) {
  if (rawPnlPct == null || !Number.isFinite(Number(rawPnlPct))) return rawPnlPct;
  const f = Number(pnlFactor);
  if (!Number.isFinite(f) || f <= 0 || f === 1) return rawPnlPct;
  return round2((f * (1 + Number(rawPnlPct) / 100) - 1) * 100);
}

/**
 * Meridian-OP own PnL % in SOL. Pure.
 *   pnl% = (carried absolute PnL of replaced positions + this position's absolute PnL in SOL)
 *          / SOL originally committed × 100
 * Meteora's absolute pnlSol already counts value, withdrawals (partial TP), claimed + unclaimed
 * fees and deposits; withdraw + re-deposit (token-only reshape, compound) cancels out in the
 * absolute number but inflates Meteora's % denominator — which is why we don't use their %.
 * Returns null when the inputs are missing (caller falls back to the old method).
 */
export function ownPnlPct(p, tracked, getTracked = () => null) {
  const pnlSol = Number(p?.pnl_sol);
  if (p?.pnl_sol == null || !Number.isFinite(pnlSol) || !tracked) return null;
  const lin = tracked.lineage;
  const fullLineage = !!(lin?.root_position && lin.root_position !== p.position);
  let cost, carried = 0;
  if (fullLineage) {
    cost = Number(lin.cost_basis_sol ?? getTracked(lin.root_position)?.cost_basis_sol ?? getTracked(lin.root_position)?.amount_sol);
    carried = lin.carried_pnl_sol != null
      ? Number(lin.carried_pnl_sol)
      : (Number.isFinite(Number(lin.pnl_factor)) && cost > 0 ? (Number(lin.pnl_factor) - 1) * cost : 0); // legacy lineage estimate
  } else {
    cost = Number(tracked.cost_basis_sol ?? (Number(tracked.amount_x) > 0 ? NaN : tracked.amount_sol));
  }
  if (!(cost > 0) || !Number.isFinite(carried)) return null;
  return round2(((carried + pnlSol) / cost) * 100);
}

/**
 * Meridian-OP own PnL % for non-SOL quotes (token-USDC pools). Pure.
 *   pnl% = Meteora absolute PnL in USD (value + withdrawals + fees − deposits) / USDC committed × 100
 * USDC ≈ USD, so this is the PnL in the quote itself — SOL's price plays no part.
 * Returns null when inputs are missing.
 */
export function ownQuotePnlPct(p, tracked) {
  const pnlUsd = Number(p?.pnl_true_usd);
  const cost = Number(tracked?.cost_basis_quote ?? tracked?.amount_quote);
  if (p?.pnl_true_usd == null || !Number.isFinite(pnlUsd) || !(cost > 0)) return null;
  const carried = Number(tracked?.lineage?.carried_pnl_quote ?? 0) || 0;
  return round2(((carried + pnlUsd) / cost) * 100);
}

/** "own_sol" | "own_usdc" — the own-PnL basis for a tracked position. Pure. */
export function ownBasisFor(tracked) {
  const q = String(tracked?.quote_symbol || "SOL").toUpperCase();
  return q === "SOL" ? "own_sol" : `own_${q.toLowerCase()}`;
}

/**
 * Pure. Should PnL rules ignore this tick? Right after a deploy / reshape Meteora's numbers are
 * often incomplete (e.g. −100% with zero value) — the cause of the "Stop loss −100%" closes at 0m.
 */
export function pnlUnreliable(p, tracked, { now = Date.now(), graceMinutes = 3 } = {}) {
  const opened = Math.max(
    new Date(tracked?.deployed_at || 0).getTime() || 0,
    new Date(tracked?.lineage?.last_reshape_at || 0).getTime() || 0,
  );
  if (graceMinutes > 0 && opened && now - opened < graceMinutes * 60_000) return "grace period after deploy/reshape";
  const value = Number(p?.total_value_true_usd ?? p?.total_value_sol ?? p?.total_value_usd);
  if (Number(p?.pnl_pct) <= -90 && !(value > 1e-4)) return "PnL ≤ −90% with ~zero position value (data not ready)";
  return null;
}

/** Sisi OOR dari bin. Pure. */
export function oorSide(p) {
  const a = p.active_bin, lo = p.lower_bin, hi = p.upper_bin;
  if (a == null || lo == null || hi == null) return null;
  if (a < lo) return "left";
  if (a > hi) return "right";
  return null;
}

export async function annotatePositions(positions, { binStepFor = null, getCandles = fetchPoolCandles, now = Date.now() } = {}) {
  if (!Array.isArray(positions)) return positions;
  const cfg = config.management;
  for (const p of positions) {
    try {
      const tracked = getTrackedPosition(p.position);
      const lineage = tracked?.lineage;
      if (p.pnl_pct_raw === undefined) {
        p.pnl_pct_raw = p.pnl_pct; // Meteora's % (diluted by re-deposits; USD unless solMode)
        const basis = ownBasisFor(tracked);
        const own = cfg.pnlBasis === "meteora" ? null
          : basis === "own_sol" ? ownPnlPct(p, tracked, getTrackedPosition) : ownQuotePnlPct(p, tracked);
        if (own != null) {
          p.pnl_pct = own;
          p.pnl_basis = basis;
          // First tick on the new basis: drop peaks recorded on the old one.
          if (tracked.pnl_basis !== basis) setPnlBasis(p.position, basis, own);
        } else if (lineage) {
          p.pnl_pct = chainPnlPct(p.pnl_pct, lineage.pnl_factor); // legacy fallback
          p.pnl_basis = "meteora_chained";
        } else {
          p.pnl_basis = "meteora";
        }
        if (lineage) p.reshape_count = lineage.reshape_count ?? 0;
        // Unreliable tick → no PnL rule may act on it (SL/TP/trailing/peak all skip null).
        const why = pnlUnreliable(p, tracked, { now, graceMinutes: Number(cfg.pnlGraceMinutes ?? 3) });
        if (why) {
          p.pnl_pct_unconfirmed = p.pnl_pct;
          p.pnl_pct = null;
          p.pnl_pct_suspicious = true;
          p.pnl_unreliable_reason = why;
        }
      }
      p.oor_side = oorSide(p);
      const walletExit = getWalletExitState(p.position);
      p.wallet_exit_signal = walletExit?.exitSignal === true;
      p.wallet_exit_reason = walletExit?.reason ?? null;
      recordTick(p.position, p, now);
      let binStep = tracked?.bin_step ?? null;
      if (binStep == null && typeof binStepFor === "function") binStep = await binStepFor(p.pool).catch(() => null);
      const d = await assessDump(p.position, { pool: p.pool, binStep, cfg, getCandles, now });
      p.dump_confirmed = d.dump_confirmed;
      p.dump_signals = d.signals;
      p.bins_down_10m = d.stats.bins_down_10m;
      p.bins_down_fast = d.stats.bins_down_fast ?? 0;
      p.price_change_15m_pct = d.stats.price_change_15m_pct;
      p.low_bin_10m = d.stats.low_bin_10m;
      if (lastDumpState.get(p.position) !== d.dump_confirmed) {
        if (d.dump_confirmed || lastDumpState.has(p.position)) {
          log(d.dump_confirmed ? "dump_warn" : "dump", `${p.pair ?? p.position.slice(0, 8)}: dump ${d.dump_confirmed ? "CONFIRMED" : "cleared"} — price15m=${d.stats.price_change_15m_pct ?? "?"}% bins10m=-${d.stats.bins_down_10m} candles=${d.signals.candles} (${d.count}/3)`);
        }
        lastDumpState.set(p.position, d.dump_confirmed);
      }
    } catch (e) {
      // Anotasi tidak boleh mematikan jalur exit: biarkan field default (dump_confirmed undefined).
      log("dump_warn", `annotate failed for ${p.position?.slice?.(0, 8)}: ${e.message}`);
    }
  }
  pruneHistory(positions.map((p) => p.position));
  for (const key of lastDumpState.keys()) if (!positions.some((p) => p.position === key)) lastDumpState.delete(key);
  return positions;
}
