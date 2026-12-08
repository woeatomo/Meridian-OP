// Telegram views for /candidate and /position (pure formatting; HTML).

import { oorSide } from "../state.js";

const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const r2 = n => Math.round(n * 100) / 100;
const r4 = n => Math.round(n * 1e4) / 1e4;
const signed = (n, digits = 4) => (n == null ? "?" : `${n >= 0 ? "+" : ""}${n.toFixed(digits)}`);
export function compact(n) {
  if (n == null || !Number.isFinite(n)) return "?";
  const a = Math.abs(n);
  if (a >= 1e9) return `${r2(n / 1e9)}B`;
  if (a >= 1e6) return `${r2(n / 1e6)}M`;
  if (a >= 1e3) return `${r2(n / 1e3)}K`;
  return String(r2(n));
}
const ago = (at, now) => {
  const m = Math.max(0, Math.round((now - at) / 60_000));
  return m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""} ago`;
};

// ─── Positions ───────────────────────────────────────────────────────────────

const statusLabel = (side, minutes) => {
  if (!side) return "🟢 In range";
  const tag = side === "left" ? "🔴 OOR L" : side === "right" ? "🟠 OOR R" : "⚪ OOR ?";
  return minutes != null ? `${tag} ${minutes}m` : tag;
};

/** Rows from paper-trades.json open positions. */
export function paperPositionRows(open, now = Date.now()) {
  return (open ?? []).map(p => {
    const fees = p.fees_sol ?? 0;
    const value = (p.value_sol ?? p.amount_sol) + fees;
    return {
      pair: p.pair ?? p.mint?.slice(0, 6), pool: p.pool,
      entry_sol: p.amount_sol,
      pnl_sol: r4(value - p.amount_sol),
      pnl_pct: p.pnl_pct ?? 0,
      status: statusLabel(p.oor_side, p.oor_since ? Math.floor((now - p.oor_since) / 60_000) : null),
      fees: `◎${r4(fees)}`,
      fee_pct: p.amount_sol ? r2((fees / p.amount_sol) * 100) : null,
      yield_24h: p.fee_per_tvl_24h ?? null,
      age_min: Math.round((now - p.opened_at) / 60_000),
      updated: p.last_mark_at ?? null,
    };
  });
}

/**
 * Rows from getMyPositions(). Entry amount comes from state.js tracking
 * (amount_sol at deploy). PnL in SOL = entry × pnl% (the Meteora PnL basis).
 */
export function livePositionRows(positions, trackedOf = () => null, solMode = false) {
  return (positions ?? []).map(p => {
    const entry = Number(trackedOf(p.position)?.amount_sol) || null;
    const pct = Number.isFinite(p.pnl_pct) ? p.pnl_pct : null;
    const feesRaw = (Number(p.collected_fees_usd) || 0) + (Number(p.unclaimed_fees_usd) || 0);
    return {
      pair: p.pair ?? p.position?.slice(0, 8), pool: p.pool,
      entry_sol: entry,
      pnl_sol: solMode && Number.isFinite(p.pnl_usd) ? p.pnl_usd : entry != null && pct != null ? r4((entry * pct) / 100) : null,
      pnl_pct: pct,
      suspect: !!p.pnl_pct_suspicious,
      status: statusLabel(oorSide(p), p.in_range === false ? p.minutes_out_of_range ?? null : null),
      fees: solMode ? `◎${r4(feesRaw)}` : `$${r2(feesRaw)}`,
      fee_pct: null,
      yield_24h: p.fee_per_tvl_24h ?? null,
      age_min: p.age_minutes ?? null,
      updated: null,
    };
  });
}

export function formatPositions(rows, { mode = "live", summary = null, error = null, now = Date.now() } = {}) {
  const title = mode === "paper" ? "📊 <b>Positions</b> (📝 paper)" : "📊 <b>Positions</b>";
  if (error) return `${title}\n\n⚠️ Position read unavailable (${esc(error)}) — not treated as empty.`;
  const lines = [title];
  if (!rows.length) lines.push("", "No active positions.");
  rows.forEach((r, i) => {
    lines.push(
      "",
      `<b>${i + 1}. ${esc(r.pair)}</b> — ${r.status}`,
      `Entry: ◎${r.entry_sol ?? "?"} | PnL: <b>${signed(r.pnl_sol)} SOL</b> (${r.pnl_pct != null ? `${r.pnl_pct >= 0 ? "+" : ""}${r.pnl_pct}%` : "?"})${r.suspect ? " ⚠️ suspect" : ""}`,
      `Yield: fees ${r.fees}${r.fee_pct != null ? ` (${r.fee_pct}%)` : ""} | fee/TVL 24h ${r.yield_24h != null ? `${r.yield_24h}%` : "?"}`,
      `Age: ${r.age_min ?? "?"}m${r.updated ? ` | marked ${ago(r.updated, now)}` : ""} | <code>${esc(r.pool?.slice(0, 8))}</code>`,
    );
  });
  if (summary) {
    lines.push("", `Paper equity: ◎${summary.equity_sol} (${(summary.equity_change_pct ?? 0) >= 0 ? "+" : ""}${summary.equity_change_pct ?? 0}%) | free ◎${summary.balance_free} | closed ${summary.closed_trades}, win ${summary.win_rate_pct ?? "n/a"}%`);
  }
  return lines.join("\n");
}

// ─── Candidates ──────────────────────────────────────────────────────────────

const STAGE = {
  selected: "🎯 Selected",
  passed: "✅ Passed",
  screen: "❌ Screening",
  "entry filter": "📉 Entry filter",
  rebound: "📈 Rebound filter",
};

/**
 * scan: { at, considered, ranked, deepScreened, evaluated[], prefilter{}, selectedOutcome, readOnly }
 * gate: { at, reason } when the latest cycle stopped before scanning.
 */
export function formatCandidates(scan, gate = null, { now = Date.now(), maxRows = 6 } = {}) {
  const lines = ["🔎 <b>Candidates</b>"];
  if (gate) lines.push(`⏸ Latest cycle (${ago(gate.at, now)}) stopped before scanning: <b>${esc(gate.reason)}</b>`);
  if (!scan) {
    lines.push("", "No completed scan yet. Tap 🔎 Scan now for a read-only preview.");
    return lines.join("\n");
  }
  lines.push(
    `${scan.readOnly ? "Read-only preview" : "Last scan"} ${ago(scan.at, now)}: ${scan.considered} pools → ${scan.ranked} ranked → top ${Math.min(scan.ranked, scan.deepScreened)} deep-screened`,
  );
  const pre = Object.entries(scan.prefilter ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 4);
  if (pre.length) lines.push(`Pre-filter rejects: ${pre.map(([k, v]) => `${esc(k)} ×${v}`).join(", ")}`);
  if (!scan.evaluated?.length) lines.push("", "No pool reached deep screening.");
  scan.evaluated.slice(0, maxRows).forEach((c, i) => {
    const m = c.metrics ?? {};
    const why = c.stage === "selected"
      ? (scan.selectedOutcome ? `Entry: ${esc(scan.selectedOutcome)}` : "Entry: pending")
      : `Why not: ${esc(c.reason ?? "?")}`;
    lines.push(
      "",
      `<b>${i + 1}. ${esc(m.symbol ?? c.mint.slice(0, 6))}</b> — ${STAGE[c.stage] ?? esc(c.stage)} | score ${r2(c.score ?? 0)}${c.support ? ` | 👛${c.support}` : ""}${c.recovery_rate != null ? ` | rebound ${Math.round(c.recovery_rate * 100)}%` : ""}`,
      `fee/aTVL ${m.fee_active_tvl_ratio ?? "?"}% | vol $${compact(m.volume)} | TVL $${compact(m.tvl)} | bin ${m.bin_step ?? "?"} | volat ${m.volatility ?? "?"}`,
      `mcap $${compact(m.mcap)} | holders ${compact(m.holders)} | organic ${m.organic != null ? Math.round(m.organic) : "?"} | top10 ${m.top10_pct != null ? `${r2(m.top10_pct)}%` : "?"} | age ${m.age_h != null ? `${m.age_h}h` : "?"}`,
      why,
      `<code>${esc(c.pool_address.slice(0, 8))}</code>`,
    );
  });
  if (scan.evaluated.length > maxRows) lines.push("", `…${scan.evaluated.length - maxRows} more`);
  return lines.join("\n");
}

/** Count pre-filter reasons (rejections of pools that never reached deep screening). */
export function prefilterCounts(rejected, evaluated) {
  const deep = new Set((evaluated ?? []).map(e => e.pool_address));
  const counts = {};
  for (const r of rejected ?? []) {
    if (deep.has(r.pool)) continue;
    const key = String(r.reason).replace(/\s*\(.*$/, "").replace(/[0-9.]+/g, "N").slice(0, 40);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}
