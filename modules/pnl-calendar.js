/**
 * PnL calendar — daily realized PnL as a styled image for Telegram.
 *
 * Source: lessons.json `performance` (one row per closed position). Paper mode only
 * counts rows tagged `paper: true`; live mode ignores them. Days are bucketed in
 * `config.pnlCalendar.timezone` (default Asia/Jakarta).
 *
 * Views: month (calendar grid, default = current month) and week (last 7 days).
 * Rendering: SVG → PNG with @resvg/resvg-js + bundled Inter font. If the renderer is
 * missing, callers fall back to `renderText` (HTML for Telegram).
 */
import fs from "fs";
import path from "path";
import { createRequire } from "module";
import { config } from "../config.js";
import { repoPath } from "../repo-root.js";

const require = createRequire(import.meta.url);

// ─── Themes ──────────────────────────────────────────────────────
// bg: gradient stops (top-left → bottom-right). glow: two soft blobs for depth.
export const THEMES = {
  midnight: { bg: ["#0f0c29", "#302b63", "#24243e"], glow: ["#7c3aed", "#2563eb"], text: "#f5f3ff", muted: "#a5a3c9", accent: "#a78bfa", card: "#ffffff", cardOpacity: 0.07, profit: "#22c55e", loss: "#f43f5e", empty: "#ffffff", emptyOpacity: 0.03 },
  ocean:    { bg: ["#0f2027", "#203a43", "#2c5364"], glow: ["#06b6d4", "#0ea5e9"], text: "#ecfeff", muted: "#9cc7d1", accent: "#22d3ee", card: "#ffffff", cardOpacity: 0.07, profit: "#34d399", loss: "#fb7185", empty: "#ffffff", emptyOpacity: 0.03 },
  sunset:   { bg: ["#1a0b2e", "#5b1a4a", "#c2410c"], glow: ["#f97316", "#db2777"], text: "#fff7ed", muted: "#f3c6a8", accent: "#fb923c", card: "#ffffff", cardOpacity: 0.08, profit: "#4ade80", loss: "#f43f5e", lossText: "#ffb3c1", empty: "#ffffff", emptyOpacity: 0.04 },
  aurora:   { bg: ["#04151f", "#0b3d2e", "#1b1b4b"], glow: ["#10b981", "#8b5cf6"], text: "#ecfdf5", muted: "#9fd3c0", accent: "#34d399", card: "#ffffff", cardOpacity: 0.07, profit: "#22c55e", loss: "#f87171", empty: "#ffffff", emptyOpacity: 0.03 },
  gold:     { bg: ["#0c0a09", "#1c1917", "#3f2d0f"], glow: ["#f59e0b", "#eab308"], text: "#fefce8", muted: "#d6c28f", accent: "#fbbf24", card: "#ffffff", cardOpacity: 0.06, profit: "#4ade80", loss: "#ef4444", empty: "#ffffff", emptyOpacity: 0.03 },
  carbon:   { bg: ["#0a0a0a", "#171717", "#262626"], glow: ["#525252", "#404040"], text: "#fafafa", muted: "#a3a3a3", accent: "#e5e5e5", card: "#ffffff", cardOpacity: 0.06, profit: "#22c55e", loss: "#ef4444", empty: "#ffffff", emptyOpacity: 0.03 },
  light:    { bg: ["#f8fafc", "#eef2ff", "#e0e7ff"], glow: ["#a5b4fc", "#93c5fd"], text: "#0f172a", muted: "#64748b", accent: "#4f46e5", card: "#0f172a", cardOpacity: 0.05, profit: "#16a34a", loss: "#dc2626", cellText: "#0f172a", empty: "#0f172a", emptyOpacity: 0.03 },
};

const MONTHS_ID = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
const DAYS_ID = ["Sen", "Sel", "Rab", "Kam", "Jum", "Sab", "Min"]; // Monday-first
const MONTH_ALIASES = {
  jan: 1, januari: 1, january: 1, feb: 2, februari: 2, february: 2, mar: 3, maret: 3, march: 3,
  apr: 4, april: 4, mei: 5, may: 5, jun: 6, juni: 6, june: 6, jul: 7, juli: 7, july: 7,
  agu: 8, agt: 8, agustus: 8, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  okt: 10, oktober: 10, oct: 10, october: 10, nov: 11, november: 11,
  des: 12, desember: 12, dec: 12, december: 12,
};

export function calendarSettings(cfg = config) {
  const c = cfg.pnlCalendar || {};
  return {
    theme: THEMES[c.theme] ? c.theme : "midnight",
    unit: String(c.unit || "USD").toUpperCase() === "SOL" ? "SOL" : "USD",
    timezone: validTz(c.timezone) ? c.timezone : "Asia/Jakarta",
    bgColors: parseColors(c.bgColors),
    bgImage: c.bgImage || "",
    title: String(c.title || "Meridian").slice(0, 40),
  };
}

function validTz(tz) {
  if (!tz) return false;
  try { new Intl.DateTimeFormat("en-CA", { timeZone: tz }); return true; } catch { return false; }
}

/** "#112233,#445566" / "#123 #456" → ["#112233", "#445566"] (2-3 valid hex colors) or null. */
export function parseColors(s) {
  const list = String(s || "").split(/[\s,;]+/).filter(Boolean)
    .filter((c) => /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c)).slice(0, 3);
  return list.length >= 2 ? list : null;
}

// ─── Dates ───────────────────────────────────────────────────────
/** YYYY-MM-DD of an instant in a timezone. */
export function dateKey(when, tz = "Asia/Jakarta") {
  const d = when instanceof Date ? when : new Date(when);
  if (!Number.isFinite(d.getTime())) return null;
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
const keyToUtc = (k) => { const [y, m, d] = k.split("-").map(Number); return Date.UTC(y, m - 1, d); };
const utcToKey = (ms) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (k, n) => utcToKey(keyToUtc(k) + n * 86_400_000);
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const mondayIndex = (k) => (new Date(keyToUtc(k)).getUTCDay() + 6) % 7; // Mon=0 … Sun=6

/**
 * Parse a month argument relative to `todayKey`:
 * "" → current month, "2026-11", "11", "11/2026", "11-2026", "nov", "november 2025", "des".
 * A bare month later than the current one means last year. Returns { year, month } or null.
 */
export function parseMonthArg(arg, todayKey) {
  const [cy, cm] = todayKey.split("-").map(Number);
  const a = String(arg || "").trim().toLowerCase();
  if (!a) return { year: cy, month: cm };
  let m = a.match(/^(\d{4})[-/.](\d{1,2})$/);
  if (m) return ok(+m[1], +m[2]);
  m = a.match(/^(\d{1,2})[-/.](\d{4})$/);
  if (m) return ok(+m[2], +m[1]);
  m = a.match(/^(\d{1,2})$/);
  if (m) return ok(+m[1] > cm ? cy - 1 : cy, +m[1]);
  m = a.match(/^([a-z]+)\s*(\d{4})?$/);
  if (m && MONTH_ALIASES[m[1]]) {
    const mo = MONTH_ALIASES[m[1]];
    return ok(m[2] ? +m[2] : (mo > cm ? cy - 1 : cy), mo);
  }
  return null;
  function ok(y, mo) { return y >= 2000 && y <= 2100 && mo >= 1 && mo <= 12 ? { year: y, month: mo } : null; }
}

export const shiftMonth = ({ year, month }, n) => {
  const i = year * 12 + (month - 1) + n;
  return { year: Math.floor(i / 12), month: (i % 12) + 1 };
};
export const monthKey = ({ year, month }) => `${year}-${String(month).padStart(2, "0")}`;

// ─── Data ────────────────────────────────────────────────────────
export function loadTrades({ paper = process.env.PAPER_TRADING === "true", file = repoPath("lessons.json") } = {}) {
  let perf = [];
  try { perf = JSON.parse(fs.readFileSync(file, "utf8"))?.performance || []; } catch { /* no history yet */ }
  return perf.filter((r) => r?.recorded_at && (paper ? r.paper === true : r.paper !== true));
}

/** PnL of one trade in the display unit. SOL: own SOL PnL when recorded, else USD / solPrice. */
export function tradePnl(r, unit, solPrice) {
  const usd = Number(r.pnl_usd);
  if (unit === "SOL") {
    const own = Number(r.pnl_sol_own);
    if (r.pnl_sol_own != null && Number.isFinite(own)) return own;
    return Number.isFinite(usd) && solPrice > 0 ? usd / solPrice : 0;
  }
  return Number.isFinite(usd) ? usd : 0;
}

/** Map dateKey → day stats. */
export function aggregateDaily(trades, { tz = "Asia/Jakarta", unit = "USD", solPrice = null } = {}) {
  const days = new Map();
  for (const r of trades) {
    const k = dateKey(r.recorded_at, tz);
    if (!k) continue;
    const d = days.get(k) || { pnl: 0, trades: 0, wins: 0, losses: 0, fees: 0, deployed: 0, list: [] };
    const p = tradePnl(r, unit, solPrice);
    d.pnl += p;
    d.trades++;
    if (p > 0) d.wins++; else if (p < 0) d.losses++;
    const fee = Number(r.fees_earned_usd);
    if (Number.isFinite(fee)) d.fees += unit === "SOL" ? (solPrice > 0 ? fee / solPrice : 0) : fee;
    const dep = Number(r.initial_value_usd);
    if (Number.isFinite(dep) && dep > 0) d.deployed += dep;
    d.list.push({ name: r.pool_name || String(r.pool || "?").slice(0, 8), pnl: p, pct: Number(r.pnl_pct_own ?? r.pnl_pct), reason: r.close_reason || "", minutes: Number(r.minutes_held) });
    days.set(k, d);
  }
  return days;
}

/** Summary over an ordered list of day keys. */
export function summarize(keys, days) {
  const s = { pnl: 0, trades: 0, wins: 0, losses: 0, fees: 0, deployed: 0, greenDays: 0, redDays: 0, best: null, worst: null, bestTrade: null, worstTrade: null, holdMin: 0, holdN: 0, pnlUsdDeployed: 0 };
  for (const k of keys) {
    const d = days.get(k);
    if (!d || !d.trades) continue;
    s.pnl += d.pnl; s.trades += d.trades; s.wins += d.wins; s.losses += d.losses; s.fees += d.fees; s.deployed += d.deployed;
    if (d.pnl > 0) s.greenDays++; else if (d.pnl < 0) s.redDays++;
    if (!s.best || d.pnl > s.best.pnl) s.best = { key: k, pnl: d.pnl };
    if (!s.worst || d.pnl < s.worst.pnl) s.worst = { key: k, pnl: d.pnl };
    for (const t of d.list) {
      if (!s.bestTrade || t.pnl > s.bestTrade.pnl) s.bestTrade = t;
      if (!s.worstTrade || t.pnl < s.worstTrade.pnl) s.worstTrade = t;
      if (Number.isFinite(t.minutes)) { s.holdMin += t.minutes; s.holdN++; }
    }
  }
  s.winRate = s.trades ? (s.wins / s.trades) * 100 : null;
  s.avgTrade = s.trades ? s.pnl / s.trades : null;
  s.avgHoldMin = s.holdN ? s.holdMin / s.holdN : null;
  return s;
}

/** Everything a renderer needs for one view. view: { type: "month", year, month } | { type: "week", endKey } */
export function buildView(view, { trades, tz, unit, solPrice, todayKey, extra = {} }) {
  const days = aggregateDaily(trades, { tz, unit, solPrice });
  let keys, label;
  if (view.type === "week") {
    const end = view.endKey || todayKey;
    keys = Array.from({ length: 7 }, (_, i) => addDays(end, i - 6));
    label = `${fmtShortDate(keys[0])} – ${fmtShortDate(keys[6])}`;
  } else {
    const n = daysInMonth(view.year, view.month);
    keys = Array.from({ length: n }, (_, i) => `${monthKey(view)}-${String(i + 1).padStart(2, "0")}`);
    label = `${MONTHS_ID[view.month - 1]} ${view.year}`;
  }
  // Running total over the period (for the week chart).
  let run = 0;
  const cumulative = keys.map((k) => (run += days.get(k)?.pnl || 0));
  return { view, keys, days, label, unit, tz, todayKey, summary: summarize(keys, days), cumulative, ...extra };
}

// ─── Formatting ──────────────────────────────────────────────────
export function fmtMoney(v, unit, { sign = true, compact = false } = {}) {
  if (v == null || !Number.isFinite(v)) return "–";
  const s = v > 0 && sign ? "+" : v < 0 ? "−" : "";
  const a = Math.abs(v);
  if (unit === "SOL") {
    const dp = compact ? (a >= 10 ? 1 : a >= 1 ? 2 : 3) : (a >= 10 ? 2 : 4);
    return `${s}${a.toFixed(dp)} SOL`.replace(" SOL", compact ? "" : " SOL");
  }
  if (compact && a >= 1000) return `${s}$${(a / 1000).toFixed(a >= 10000 ? 0 : 1)}k`;
  return `${s}$${a.toFixed(compact && a >= 100 ? 0 : 2)}`;
}
const fmtPct = (v) => (v == null || !Number.isFinite(v) ? "–" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(1)}%`);
function fmtShortDate(k) { const [, m, d] = k.split("-").map(Number); return `${d} ${MONTHS_ID[m - 1].slice(0, 3)}`; }
function fmtHold(min) {
  if (min == null) return "–";
  min = Math.round(min);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60), m = min % 60;
  return h >= 24 ? `${(min / 1440).toFixed(1)}d` : `${h}j ${m}m`;
}
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const trunc = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

// ─── SVG ─────────────────────────────────────────────────────────
const W = 1080;

function bgImageHref(p) {
  if (!p) return null;
  try {
    const abs = path.isAbsolute(p) ? p : repoPath(p);
    const buf = fs.readFileSync(abs);
    if (buf.length > 8 * 1024 * 1024) return null;
    const mime = /\.png$/i.test(abs) ? "image/png" : "image/jpeg";
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch { return null; }
}

function background(t, h, settings) {
  const stops = settings.bgColors || t.bg;
  const img = bgImageHref(settings.bgImage);
  const grad = stops.map((c, i) => `<stop offset="${(i / (stops.length - 1)).toFixed(2)}" stop-color="${c}"/>`).join("");
  return `
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">${grad}</linearGradient>
    <radialGradient id="g1" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="${t.glow[0]}" stop-opacity="0.45"/><stop offset="1" stop-color="${t.glow[0]}" stop-opacity="0"/></radialGradient>
    <radialGradient id="g2" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="${t.glow[1]}" stop-opacity="0.35"/><stop offset="1" stop-color="${t.glow[1]}" stop-opacity="0"/></radialGradient>
    <linearGradient id="shade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="0.35"/><stop offset="1" stop-color="#000" stop-opacity="0.55"/></linearGradient>
  </defs>
  <rect width="${W}" height="${h}" fill="url(#bg)"/>
  ${img
    ? `<image href="${img}" x="0" y="0" width="${W}" height="${h}" preserveAspectRatio="xMidYMid slice"/><rect width="${W}" height="${h}" fill="url(#shade)"/>`
    : `<circle cx="${W * 0.12}" cy="${h * 0.08}" r="420" fill="url(#g1)"/><circle cx="${W * 0.95}" cy="${h * 0.9}" r="480" fill="url(#g2)"/>`}`;
}

const card = (t, x, y, w, h, r = 22) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${t.card}" fill-opacity="${t.cardOpacity}" stroke="${t.card}" stroke-opacity="${t.cardOpacity * 1.6}" stroke-width="1.5"/>`;
const txt = (x, y, s, { size = 24, fill, weight = 400, anchor = "start", opacity = 1 } = {}) =>
  `<text x="${x}" y="${y}" font-family="Inter" font-size="${size}" font-weight="${weight}" fill="${fill}" fill-opacity="${opacity}" text-anchor="${anchor}">${esc(s)}</text>`;
const pnlColor = (t, v) => (v > 0 ? t.profit : v < 0 ? t.loss : t.muted);
const pnlText = (t, v) => (v < 0 && t.lossText ? t.lossText : pnlColor(t, v)); // text on the page background

function header(t, d, y) {
  const s = d.summary;
  const mode = d.paper ? "PAPER" : "LIVE";
  const title = d.view.type === "week" ? "PnL 7 Hari" : "PnL Kalender";
  let out = "";
  out += txt(56, y + 40, d.title, { size: 26, fill: t.accent, weight: 600 });
  out += txt(56, y + 96, title, { size: 52, fill: t.text, weight: 800 });
  out += txt(56, y + 138, d.label, { size: 30, fill: t.muted, weight: 500 });
  // mode pill
  const pillW = mode === "PAPER" ? 128 : 104;
  out += `<rect x="${W - 56 - pillW}" y="${y + 14}" width="${pillW}" height="40" rx="20" fill="${mode === "PAPER" ? t.accent : t.profit}" fill-opacity="0.2" stroke="${mode === "PAPER" ? t.accent : t.profit}" stroke-width="1.5"/>`;
  out += txt(W - 56 - pillW / 2, y + 42, mode, { size: 20, fill: mode === "PAPER" ? t.accent : t.profit, weight: 700, anchor: "middle" });
  // big total
  out += txt(W - 56, y + 104, fmtMoney(s.pnl, d.unit), { size: 56, fill: pnlText(t, s.pnl), weight: 800, anchor: "end" });
  const roi = s.deployed > 0 && d.unit === "USD" ? `  ·  ${fmtPct((s.pnl / s.deployed) * 100)} dari modal terpakai` : "";
  out += txt(W - 56, y + 138, `Realized${roi}`, { size: 22, fill: t.muted, weight: 500, anchor: "end" });
  return out;
}

function statGrid(t, d, y) {
  const s = d.summary;
  const items = [
    ["Win rate", s.winRate == null ? "–" : `${s.winRate.toFixed(0)}%`, `${s.wins}W · ${s.losses}L`, null],
    ["Trades", String(s.trades), `rata² ${fmtMoney(s.avgTrade, d.unit)}`, null],
    ["Fees", fmtMoney(s.fees, d.unit, { sign: false }), "fee terkumpul", null],
    ["Hari hijau", `${s.greenDays} / ${s.greenDays + s.redDays}`, `${s.redDays} hari merah`, null],
    ["Hari terbaik", s.best ? fmtMoney(s.best.pnl, d.unit) : "–", s.best ? fmtShortDate(s.best.key) : "", s.best?.pnl],
    ["Hari terburuk", s.worst ? fmtMoney(s.worst.pnl, d.unit) : "–", s.worst ? fmtShortDate(s.worst.key) : "", s.worst?.pnl],
    ["Trade terbaik", s.bestTrade ? fmtMoney(s.bestTrade.pnl, d.unit) : "–", s.bestTrade ? trunc(s.bestTrade.name, 16) : "", s.bestTrade?.pnl],
    ["Rata² hold", fmtHold(s.avgHoldMin), s.worstTrade ? `terburuk ${fmtMoney(s.worstTrade.pnl, d.unit, { compact: true })}` : "", null],
  ];
  const cols = 4, gap = 16, cw = (W - 112 - gap * (cols - 1)) / cols, ch = 124;
  let out = "";
  items.forEach(([label, value, sub, colorVal], i) => {
    const x = 56 + (i % cols) * (cw + gap), yy = y + Math.floor(i / cols) * (ch + gap);
    out += card(t, x, yy, cw, ch, 20);
    out += txt(x + 22, yy + 36, label, { size: 19, fill: t.muted, weight: 500 });
    out += txt(x + 22, yy + 78, value, { size: 32, fill: colorVal != null ? pnlText(t, colorVal) : t.text, weight: 700 });
    if (sub) out += txt(x + 22, yy + 106, sub, { size: 17, fill: t.muted, opacity: 0.85 });
  });
  return { svg: out, height: 2 * ch + gap };
}

function monthGrid(t, d, y) {
  const gap = 10, cw = (W - 112 - gap * 6) / 7, ch = 112;
  const first = mondayIndex(d.keys[0]);
  const rows = Math.ceil((first + d.keys.length) / 7);
  const maxAbs = Math.max(1e-9, ...d.keys.map((k) => Math.abs(d.days.get(k)?.pnl || 0)));
  let out = "";
  DAYS_ID.forEach((n, i) => { out += txt(56 + i * (cw + gap) + cw / 2, y + 22, n, { size: 20, fill: i >= 5 ? t.accent : t.muted, weight: 600, anchor: "middle" }); });
  const gy = y + 40;
  d.keys.forEach((k, i) => {
    const slot = first + i, x = 56 + (slot % 7) * (cw + gap), yy = gy + Math.floor(slot / 7) * (ch + gap);
    const day = d.days.get(k);
    const future = k > d.todayKey;
    if (day?.trades) {
      const op = 0.18 + 0.62 * Math.min(1, Math.abs(day.pnl) / maxAbs);
      const col = pnlColor(t, day.pnl);
      out += `<rect x="${x}" y="${yy}" width="${cw}" height="${ch}" rx="16" fill="${col}" fill-opacity="${op.toFixed(2)}" stroke="${col}" stroke-opacity="0.7" stroke-width="1.5"/>`;
    } else {
      out += `<rect x="${x}" y="${yy}" width="${cw}" height="${ch}" rx="16" fill="${t.empty}" fill-opacity="${future ? t.emptyOpacity / 2 : t.emptyOpacity * 1.6}" stroke="${t.empty}" stroke-opacity="${t.emptyOpacity * 2}" stroke-width="1"/>`;
    }
    if (k === d.todayKey) out += `<rect x="${x - 2}" y="${yy - 2}" width="${cw + 4}" height="${ch + 4}" rx="18" fill="none" stroke="${t.accent}" stroke-width="3"/>`;
    out += txt(x + 14, yy + 28, String(Number(k.slice(8))), { size: 20, fill: t.text, weight: 700, opacity: future ? 0.35 : 0.9 });
    if (day?.trades) {
      out += txt(x + cw / 2, yy + 68, fmtMoney(day.pnl, d.unit, { compact: true }), { size: 23, fill: t.cellText || "#ffffff", weight: 800, anchor: "middle" });
      out += txt(x + cw / 2, yy + 96, `${day.trades} trx · ${day.wins}W`, { size: 15, fill: t.cellText || "#ffffff", opacity: 0.85, anchor: "middle" });
    }
  });
  return { svg: out, height: 40 + rows * (ch + gap) - gap };
}

function weekView(t, d, y) {
  const gap = 12, cw = (W - 112 - gap * 6) / 7, ch = 190;
  const maxAbs = Math.max(1e-9, ...d.keys.map((k) => Math.abs(d.days.get(k)?.pnl || 0)));
  let out = "";
  d.keys.forEach((k, i) => {
    const x = 56 + i * (cw + gap), day = d.days.get(k);
    const col = day?.trades ? pnlColor(t, day.pnl) : null;
    if (col) out += `<rect x="${x}" y="${y}" width="${cw}" height="${ch}" rx="18" fill="${col}" fill-opacity="${(0.18 + 0.55 * Math.min(1, Math.abs(day.pnl) / maxAbs)).toFixed(2)}" stroke="${col}" stroke-opacity="0.7" stroke-width="1.5"/>`;
    else out += card(t, x, y, cw, ch, 18);
    if (k === d.todayKey) out += `<rect x="${x - 2}" y="${y - 2}" width="${cw + 4}" height="${ch + 4}" rx="20" fill="none" stroke="${t.accent}" stroke-width="3"/>`;
    out += txt(x + cw / 2, y + 34, DAYS_ID[mondayIndex(k)], { size: 20, fill: col ? t.cellText || "#ffffff" : t.muted, weight: 600, anchor: "middle" });
    out += txt(x + cw / 2, y + 62, fmtShortDate(k), { size: 18, fill: col ? t.cellText || "#ffffff" : t.muted, opacity: 0.85, anchor: "middle" });
    out += txt(x + cw / 2, y + 112, day?.trades ? fmtMoney(day.pnl, d.unit, { compact: true }) : "–", { size: 26, fill: col ? t.cellText || "#ffffff" : t.muted, weight: 800, anchor: "middle" });
    if (day?.trades) {
      out += txt(x + cw / 2, y + 142, `${day.trades} trx`, { size: 16, fill: t.cellText || "#ffffff", opacity: 0.9, anchor: "middle" });
      out += txt(x + cw / 2, y + 166, `WR ${((day.wins / day.trades) * 100).toFixed(0)}%`, { size: 16, fill: t.cellText || "#ffffff", opacity: 0.9, anchor: "middle" });
    }
  });
  // Bar + cumulative line chart
  const cy = y + ch + 28, chH = 260;
  out += card(t, 56, cy, W - 112, chH, 22);
  out += txt(80, cy + 38, "PnL harian & kumulatif", { size: 20, fill: t.muted, weight: 600 });
  const px = 100, pw = W - 112 - 88, top = cy + 62, bot = cy + chH - 34;
  const vals = d.keys.map((k) => d.days.get(k)?.pnl || 0);
  const lo = Math.min(0, ...vals, ...d.cumulative), hi = Math.max(0, ...vals, ...d.cumulative);
  const span = hi - lo || 1;
  const yOf = (v) => bot - ((v - lo) / span) * (bot - top);
  out += `<line x1="${px - 20}" x2="${px + pw}" y1="${yOf(0)}" y2="${yOf(0)}" stroke="${t.muted}" stroke-opacity="0.5" stroke-dasharray="6 6"/>`;
  const step = pw / 7, bw = step * 0.5;
  vals.forEach((v, i) => {
    const cx = px + step * i + step / 2, y0 = yOf(0), y1 = yOf(v);
    if (v !== 0) out += `<rect x="${cx - bw / 2}" y="${Math.min(y0, y1)}" width="${bw}" height="${Math.max(2, Math.abs(y1 - y0))}" rx="6" fill="${pnlColor(t, v)}" fill-opacity="0.85"/>`;
    out += txt(cx, cy + chH - 10, DAYS_ID[mondayIndex(d.keys[i])], { size: 15, fill: t.muted, anchor: "middle" });
  });
  const pts = d.cumulative.map((v, i) => `${(px + step * i + step / 2).toFixed(1)},${yOf(v).toFixed(1)}`).join(" ");
  out += `<polyline points="${pts}" fill="none" stroke="${t.accent}" stroke-width="4" stroke-linejoin="round" stroke-linecap="round"/>`;
  d.cumulative.forEach((v, i) => { out += `<circle cx="${(px + step * i + step / 2).toFixed(1)}" cy="${yOf(v).toFixed(1)}" r="6" fill="${t.accent}"/>`; });
  out += txt(px + pw, cy + 38, `Kumulatif ${fmtMoney(d.cumulative[6], d.unit)}`, { size: 20, fill: t.accent, weight: 700, anchor: "end" });
  return { svg: out, height: ch + 28 + chH };
}

function topTrades(t, d, y) {
  const all = d.keys.flatMap((k) => (d.days.get(k)?.list || []).map((x) => ({ ...x, key: k })));
  if (!all.length) return { svg: "", height: 0 };
  const best = [...all].sort((a, b) => b.pnl - a.pnl).slice(0, 3);
  const worst = [...all].sort((a, b) => a.pnl - b.pnl).filter((x) => x.pnl < 0).slice(0, 3);
  const colW = (W - 112 - 16) / 2, rowH = 40, h = 64 + rowH * 3;
  let out = "";
  [[`Top profit`, best, 56], [`Top loss`, worst, 56 + colW + 16]].forEach(([label, rows, x]) => {
    out += card(t, x, y, colW, h, 20);
    out += txt(x + 22, y + 38, label, { size: 20, fill: t.muted, weight: 600 });
    if (!rows.length) out += txt(x + 22, y + 82, "–", { size: 20, fill: t.muted });
    rows.forEach((r, i) => {
      const yy = y + 80 + i * rowH;
      out += txt(x + 22, yy, `${trunc(r.name, 18)}`, { size: 19, fill: t.text, weight: 500 });
      out += txt(x + colW - 22, yy, `${fmtMoney(r.pnl, d.unit, { compact: true })}${Number.isFinite(r.pct) ? `  ${fmtPct(r.pct)}` : ""}`, { size: 19, fill: pnlText(t, r.pnl), weight: 700, anchor: "end" });
    });
  });
  return { svg: out, height: h };
}

function footer(t, d, y) {
  const parts = [];
  if (d.open) parts.push(`Open ${d.open.count} posisi · unrealized ${fmtMoney(d.open.pnl, d.unit)}`);
  if (d.wallet) parts.push(d.wallet);
  let out = "";
  if (parts.length) out += txt(56, y + 26, parts.join("   ·   "), { size: 19, fill: t.text, opacity: 0.85, weight: 500 });
  out += txt(56, y + 58, `Realized PnL per hari tutup posisi · zona ${d.tz} · ${d.generatedAt}`, { size: 16, fill: t.muted, opacity: 0.8 });
  return { svg: out, height: 72 };
}

export function renderSvg(d, settings = calendarSettings()) {
  const t = THEMES[settings.theme] || THEMES.midnight;
  const sections = [];
  let y = 40;
  const head = header(t, d, y); y += 170;
  const main = d.view.type === "week" ? weekView(t, d, y) : monthGrid(t, d, y);
  sections.push(main.svg); y += main.height + 28;
  const stats = statGrid(t, d, y); sections.push(stats.svg); y += stats.height + 24;
  const tops = topTrades(t, d, y); if (tops.height) { sections.push(tops.svg); y += tops.height + 24; }
  const foot = footer(t, d, y); sections.push(foot.svg); y += foot.height + 24;
  const h = Math.ceil(y);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${h}" viewBox="0 0 ${W} ${h}">${background(t, h, settings)}${head}${sections.join("")}</svg>`;
}

// ─── PNG ─────────────────────────────────────────────────────────
function fontFiles() {
  try {
    const dir = path.dirname(require.resolve("@expo-google-fonts/inter/package.json"));
    return ["400Regular/Inter_400Regular.ttf", "500Medium/Inter_500Medium.ttf", "600SemiBold/Inter_600SemiBold.ttf", "700Bold/Inter_700Bold.ttf", "800ExtraBold/Inter_800ExtraBold.ttf"]
      .map((f) => path.join(dir, f)).filter((f) => fs.existsSync(f));
  } catch { return []; }
}

/** PNG buffer, or null when the renderer isn't installed (caller falls back to text). */
export async function renderPng(svg) {
  let Resvg;
  try { ({ Resvg } = await import("@resvg/resvg-js")); } catch { return null; }
  const files = fontFiles();
  const r = new Resvg(svg, {
    fitTo: { mode: "width", value: 1080 },
    font: { fontFiles: files, loadSystemFonts: files.length === 0, defaultFontFamily: "Inter" },
  });
  return Buffer.from(r.render().asPng());
}

// ─── Text fallback / caption ─────────────────────────────────────
export function renderCaption(d) {
  const s = d.summary;
  const lines = [
    `<b>${d.view.type === "week" ? "PnL 7 hari" : "PnL"} · ${esc(d.label)}</b>${d.paper ? " [PAPER]" : ""}`,
    `Total: <b>${fmtMoney(s.pnl, d.unit)}</b> · ${s.trades} trx · WR ${s.winRate == null ? "–" : `${s.winRate.toFixed(0)}%`}`,
    `Fees ${fmtMoney(s.fees, d.unit, { sign: false })} · hijau ${s.greenDays} / merah ${s.redDays}`,
  ];
  if (s.best) lines.push(`Terbaik ${fmtShortDate(s.best.key)} ${fmtMoney(s.best.pnl, d.unit)} · terburuk ${fmtShortDate(s.worst.key)} ${fmtMoney(s.worst.pnl, d.unit)}`);
  if (d.open) lines.push(`Open ${d.open.count} · unrealized ${fmtMoney(d.open.pnl, d.unit)}`);
  return lines.join("\n");
}

/** Monospace calendar for when the PNG renderer is unavailable. */
export function renderText(d) {
  const rows = [];
  if (d.view.type === "week") {
    for (const k of d.keys) {
      const day = d.days.get(k);
      rows.push(`${DAYS_ID[mondayIndex(k)]} ${fmtShortDate(k).padEnd(6)} ${day?.trades ? `${fmtMoney(day.pnl, d.unit).padStart(11)}  ${day.trades} trx` : "          –"}`);
    }
  } else {
    rows.push(DAYS_ID.map((n) => n.padStart(6)).join(""));
    let line = " ".repeat(6 * mondayIndex(d.keys[0]));
    d.keys.forEach((k) => {
      const day = d.days.get(k);
      const cell = day?.trades ? fmtMoney(day.pnl, d.unit, { compact: true }).replace("$", "") : String(Number(k.slice(8)));
      line += cell.padStart(6);
      if (mondayIndex(k) === 6) { rows.push(line); line = ""; }
    });
    if (line) rows.push(line);
  }
  return `${renderCaption(d)}\n<pre>${esc(rows.join("\n"))}</pre>`;
}

// ─── Telegram glue ───────────────────────────────────────────────
/** Inline keyboard: callback data "pnl:<view>:<arg>". */
export function navKeyboard(d, settings = calendarSettings()) {
  const b = (text, data) => ({ text, callback_data: data });
  const rows = [];
  if (d.view.type === "week") {
    const end = d.keys[6];
    const nav = [b("◀ 7 hari", `pnl:w:${addDays(end, -7)}`)];
    if (end < d.todayKey) nav.push(b("7 hari ▶", `pnl:w:${addDays(end, 7) > d.todayKey ? d.todayKey : addDays(end, 7)}`));
    nav.push(b("📅 Bulan", `pnl:m:${d.todayKey.slice(0, 7)}`));
    rows.push(nav);
  } else {
    const cur = { year: d.view.year, month: d.view.month };
    const nav = [b(`◀ ${MONTHS_ID[shiftMonth(cur, -1).month - 1].slice(0, 3)}`, `pnl:m:${monthKey(shiftMonth(cur, -1))}`)];
    if (monthKey(cur) < d.todayKey.slice(0, 7)) nav.push(b(`${MONTHS_ID[shiftMonth(cur, 1).month - 1].slice(0, 3)} ▶`, `pnl:m:${monthKey(shiftMonth(cur, 1))}`));
    nav.push(b("📈 7 hari", "pnl:w:"));
    rows.push(nav);
  }
  const arg = d.view.type === "week" ? `w:${d.keys[6]}` : `m:${monthKey(d.view)}`;
  rows.push([b(`🎨 Tema: ${settings.theme}`, `pnl:t:${arg}`), b(`💱 ${settings.unit === "USD" ? "→ SOL" : "→ USD"}`, `pnl:u:${arg}`)]);
  return rows;
}

export const nextTheme = (name) => {
  const names = Object.keys(THEMES);
  return names[(names.indexOf(name) + 1) % names.length];
};
