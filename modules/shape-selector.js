// shape-selector.js — Meridian-OP v-03. Pick the liquidity shape per token at deploy time.
//
// SOL-only below the price (paper math, 69 bins / step 100):
//   spot    — ~9% of value sits near the price at deploy (≈9x the fees of bid-ask early on), but PnL
//             falls fast: −2.8% at 30% of range, −7.7% at 50%, −14.5% at 70%.
//   bid_ask — ~1% near the price, PnL nearly flat to half the range (−2.7% at 50%, −7.2% at 70%).
// So spot only for calm, established tokens trading sideways with steady volume; everything else
// (young, volatile, trending, volume fading, unknown data) stays bid_ask.
//
// Modes (shapeSelectorMode): "off" = always config.strategy.strategy | "log" = decide + record, deploy
// the default | "auto" = deploy the chosen shape. Every decision is stored on the position
// (state.json positions[addr].shape) and `node cli.js shapes` compares spot vs bid_ask closes.

import fs from "fs";
import { config } from "../config.js";
import { repoPath } from "../repo-root.js";

export function shapeSettings(cfg = config) {
  const m = cfg.management || {};
  return {
    mode: String(m.shapeSelectorMode ?? "auto"),
    spotMinAgeHours: Number(m.shapeSpotMinAgeHours ?? 24),
    spotMaxVolatility: Number(m.shapeSpotMaxVolatility ?? 2.5),
    spotMax1hMovePct: Number(m.shapeSpotMax1hMovePct ?? 5),
    spotMax15mMovePct: Number(m.shapeSpotMax15mMovePct ?? 3),
    spotMinVolumeRatio: Number(m.shapeSpotMinVolumeRatio ?? 0.7),
    spotBinsBelow: Number(m.shapeSpotBinsBelow ?? 35),
    defaultStrategy: String(cfg.strategy?.strategy || "bid_ask"),
  };
}

/** Average 5m volume of the last `recent` candles vs the `base` candles before them. Pure. null if unknown. */
export function volumeRatio(candles, recent = 12, base = 36) {
  if (!Array.isArray(candles) || candles.length < recent + 6) return null;
  const vol = (c) => Number(c?.volume);
  const last = candles.slice(-recent).map(vol).filter(Number.isFinite);
  const prior = candles.slice(-(recent + base), -recent).map(vol).filter(Number.isFinite);
  if (!last.length || !prior.length) return null;
  const a = last.reduce((x, y) => x + y, 0) / last.length;
  const b = prior.reduce((x, y) => x + y, 0) / prior.length;
  return b > 0 ? Math.round((a / b) * 100) / 100 : null;
}

/**
 * Decide spot vs bid_ask. Pure.
 * input: { volatility, tokenAgeHours, change1hPct, change15mPct, volumeRatio, redCandles }
 * Returns { strategy, reason, checks: {name: bool|null}, inputs }.
 * Spot needs EVERY check to pass; any missing input → bid_ask (the safer shape).
 */
export function chooseShape(input = {}, s = shapeSettings()) {
  const n = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  const vol = n(input.volatility), age = n(input.tokenAgeHours), c1h = n(input.change1hPct), c15 = n(input.change15mPct), vr = n(input.volumeRatio);
  const checks = {
    age: age == null ? null : age >= s.spotMinAgeHours,
    volatility: vol == null ? null : vol <= s.spotMaxVolatility,
    move_1h: c1h == null ? null : Math.abs(c1h) <= s.spotMax1hMovePct,
    move_15m: c15 == null ? null : Math.abs(c15) <= s.spotMax15mMovePct,
    volume: vr == null ? null : vr >= s.spotMinVolumeRatio,
    no_red_run: input.redCandles === true ? false : true,
  };
  const failed = Object.entries(checks).filter(([, v]) => v !== true).map(([k, v]) => (v === null ? `${k}?` : k));
  const inputs = { volatility: vol, token_age_h: age == null ? null : Math.round(age * 10) / 10, change_1h_pct: c1h, change_15m_pct: c15, volume_ratio: vr };
  if (!failed.length) {
    return { strategy: "spot", reason: `calm + established: age ${inputs.token_age_h}h, vol ${vol}, 1h ${c1h}%, volume x${vr}`, checks, inputs };
  }
  return { strategy: "bid_ask", reason: `spot checks failed: ${failed.join(", ")}`, checks, inputs };
}

/**
 * Apply the decision to deploy args (mutates). Never overrides a strategy that differs from the
 * configured default (a user/manual choice). Returns the decision (or null when off / not applied).
 */
export function applyShape(args, decision, s = shapeSettings()) {
  if (!decision || s.mode === "off") return null;
  const explicit = args.strategy != null && args.strategy !== s.defaultStrategy;
  const applied = s.mode === "auto" && !explicit;
  if (applied) {
    args.strategy = decision.strategy;
    if (decision.strategy === "spot") args.bins_below = Math.max(35, Math.round(s.spotBinsBelow));
  }
  args._shape = {
    chosen: decision.strategy,
    deployed: applied ? decision.strategy : (args.strategy || s.defaultStrategy),
    mode: s.mode,
    reason: explicit ? `kept explicit strategy ${args.strategy}` : decision.reason,
    inputs: decision.inputs,
    at: new Date().toISOString(),
  };
  return args._shape;
}

// ─── Report: spot vs bid_ask (closed positions) ─────────────────────────────

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

export function buildShapeReport({ stateFile = repoPath("state.json"), lessonsFile = repoPath("lessons.json"), paper = null } = {}) {
  const positions = readJson(stateFile, {})?.positions || {};
  const perf = readJson(lessonsFile, {})?.performance || [];
  const byPos = new Map(perf.map((r) => [r.position, r]));
  const groups = {};
  for (const pos of Object.values(positions)) {
    if (!pos?.closed || !pos.shape) continue;
    const r = byPos.get(pos.position);
    if (!r || r.pnl_pct == null) continue;
    if (paper != null && !!r.paper !== paper) continue;
    const key = `${pos.shape.deployed}${pos.shape.chosen !== pos.shape.deployed ? ` (would be ${pos.shape.chosen})` : ""}`;
    const g = (groups[key] ||= { n: 0, wins: 0, sum: 0, worst: 0, best: 0, fees: 0 });
    const pnl = Number(r.pnl_pct_own ?? r.pnl_pct);
    g.n++; g.sum += pnl; if (pnl > 0) g.wins++;
    g.worst = Math.min(g.worst, pnl); g.best = Math.max(g.best, pnl);
    g.fees += Number(r.fees_earned_usd ?? 0) || 0;
  }
  return Object.entries(groups).map(([shape, g]) => ({
    shape, n: g.n, win_pct: Math.round((g.wins / g.n) * 100), avg_pnl_pct: Math.round((g.sum / g.n) * 100) / 100,
    best: Math.round(g.best * 100) / 100, worst: Math.round(g.worst * 100) / 100, fees_usd: Math.round(g.fees * 100) / 100,
  }));
}

export function formatShapeReport(rows) {
  if (!rows.length) return "Belum ada posisi tertutup dengan data shape (shape selector baru mencatat posisi yang dibuka setelah update ini).";
  return ["Shape | n | win% | avg PnL% | best | worst | fees $",
    ...rows.map((r) => `${r.shape} | ${r.n} | ${r.win_pct}% | ${r.avg_pnl_pct}% | ${r.best}% | ${r.worst}% | ${r.fees_usd}`)].join("\n");
}
