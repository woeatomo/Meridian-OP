// Standalone orchestrator, fully deterministic (no LLM, no Meridian server):
//   scanner (primary)  → ranked pool candidates → deep screen → revalidated deploy
//   smart wallets      → supporting signal: score boost + optional fast entry
//   exits              → deterministic rules on their own cadences
//
// The bot runs with zero smart wallets configured; wallets only add support.
//
// Entry and exit paths are independent: exits keep running while a signal is
// being screened, and wallet mutations are serialized by the wallet lock
// (close_position > other writes > deploy_position) in standalone/transactions.js.

import fs from "node:fs";
import { config, computeDeployAmount } from "../config.js";
import { log } from "../logger.js";
import { repoPath } from "../repo-root.js";
import { sendMessage as tgSend, isEnabled as tgEnabled } from "../telegram.js";
import { MonitorStore, finishSignal } from "./store.js";
import { WalletMonitor } from "./monitor.js";
import { screenMint, poolDetail } from "./screening.js";
import { scanOnce } from "./scanner.js";
import { checkEntry } from "./entry-filter.js";
import { checkRebound } from "./rebound-filter.js";
import { listSmartWallets } from "../smart-wallets.js";
import { exposureStillPresent } from "./events.js";
import { getMyPositions } from "../tools/dlmm.js";
import { executeTool } from "../tools/executor.js";
import { getWalletBalances } from "../tools/wallet.js";
import { getTrackedPositions, getTrackedPosition, confirmPeak, updatePnlAndCheckExits, registerExitSignal, syncOpenPositions } from "../state.js";
import { recordPositionSnapshot } from "../pool-memory.js";
import { getDeterministicCloseRule, computeBinsBelow } from "../exit-rules.js";
import { startAdmin } from "./telegram-admin.js";
import { PaperBook, markPosition, evaluateExit, summarizePaper } from "./paper.js";
import { paperPositionRows, livePositionRows, formatPositions, formatCandidates, prefilterCounts } from "./views.js";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let store = null;
let monitor = null;
let lockPath = null;
let stopAdmin = null;
let shuttingDown = false;
let manageBusy = false;
let pollBusy = false;
let pursuing = false;
let scanBusy = false;
let paperBusy = false;
// Paper trading (shadow + paperBalanceSol > 0): virtual balance and positions.
let paper = null;
const timers = {};
const signalQueue = [];
const scanStats = { runs: 0, entries: 0, last: null };
// For Telegram /candidate: the last completed scan and the last pre-scan stop.
let lastScan = null;
let lastGate = null;
let previewBusy = false;

// Wallet signals and the scanner share one entry path; serialize it so two
// sources can never race into a double deploy.
let entryChain = Promise.resolve();
function serializeEntry(fn) {
  const run = entryChain.then(fn, fn);
  entryChain = run.catch(() => {});
  return run;
}

const finish = (signal, reason) => finishSignal(store, signal, reason, config.standalone);

// Entry gates read the paper ledger instead of the wallet when paper trading.
// Same shapes as getMyPositions / getWalletBalances.
async function readPositions() {
  if (paper) return { positions: paper.openPositions().map(p => ({ position: p.id, pool: p.pool, base_mint: p.mint })) };
  return getMyPositions({ force: true }).catch(() => null);
}
async function readBalances() {
  if (paper) return { sol: paper.balance() };
  return getWalletBalances({ force: true, nativeOnly: true });
}

function lpWalletCount() {
  try { return listSmartWallets().wallets.filter(w => !w.type || w.type === "lp").length; }
  catch { return 0; }
}

async function notify(text) {
  try { if (tgEnabled()) await tgSend(text); } catch { /* notifications are best-effort */ }
}

// ─── Signal pursuit ──────────────────────────────────────────────────────────

function onSignal(signal) {
  // Boost-only mode: the convergence events are already stored and lift the
  // mint's scanner score; no immediate entry attempt.
  if (!config.scanner.walletFastEntry) {
    finish(signal, "boost only (walletFastEntry off)");
    log("signal", `Convergence on ${signal.mint.slice(0, 8)} (${signal.events.length} wallets) — recorded as scanner boost`);
    return;
  }
  signalQueue.push(signal);
  void drainSignals();
}

async function drainSignals() {
  if (pursuing) return;
  pursuing = true;
  try {
    while (signalQueue.length && !shuttingDown) {
      const signal = signalQueue.shift();
      try {
        await pursueSignal(signal);
      } catch (e) {
        try { finish(signal, `error: ${e.message}`); } catch { /* never let bookkeeping kill the loop */ }
        log("signal_error", `Signal ${signal.mint.slice(0, 8)} aborted: ${e.message}`);
      }
    }
  } finally {
    pursuing = false;
  }
}

// Screen and enter within the signal deadline. Terminal outcomes finish the
// signal; temporary failures retry every retrySec until the deadline expires.
async function pursueSignal(signal) {
  const wallets = signal.events.map(e => `${e.wallet.slice(0, 6)}(◎${e.depositSol.toFixed(1)})`).join(", ");
  log("signal", `Convergence on ${signal.mint.slice(0, 8)}: ${signal.events.length} wallets [${wallets}] — screening with ${config.standalone.screeningDeadlineSec}s deadline`);
  let lastReason = "no attempt";
  while (!shuttingDown && !signal.done && Date.now() < signal.deadline) {
    const reason = await serializeEntry(() => attemptEntry(signal));
    if (reason == null) return;
    lastReason = reason;
    const wait = Math.min(config.standalone.retrySec * 1000, signal.deadline - Date.now());
    if (wait > 0) await sleep(wait);
  }
  if (!signal.done) {
    finish(signal, lastReason);
    log("signal", `Signal ${signal.mint.slice(0, 8)} expired: ${lastReason}`);
  }
}

// One entry attempt. Returns null when the signal is finished (entered,
// terminal rejection, or fatal condition), or a reason string to retry.
async function attemptEntry(signal) {
  const mint = signal.mint;
  const attempt = store.data.attempts[mint];
  // One attempt chain per mint; bounded retries only for temporary failures.
  if (attempt && ["entered", "proposed", "submitting"].includes(attempt.status)) {
    finish(signal, `mint already attempted (${attempt.status})`);
    return null;
  }
  if (attempt?.status === "failed" && (attempt.failures ?? 0) >= 2) {
    finish(signal, "deploy failed repeatedly");
    return null;
  }

  // A failed position read is unavailable data, never "no positions".
  const positions = await readPositions();
  if (!positions || positions.error || !Array.isArray(positions.positions)) return "position read unavailable";
  if (positions.positions.length >= config.risk.maxPositions) {
    finish(signal, "portfolio full");
    return null;
  }

  // Focused screening: this mint and its eligible pools only.
  let screened;
  try {
    screened = await screenMint(mint);
  } catch (e) {
    return `screening error: ${e.message}`;
  }
  if (!screened.pass) {
    if (screened.terminal) {
      finish(signal, `blocked: ${screened.reason}`);
      return null;
    }
    return screened.reason;
  }
  // Wallet entries must also pass the rebound filter (when enabled). Dip
  // history changes slowly, so a rejection ends this signal.
  const rebound = await checkRebound(screened.pool.pool_address);
  if (rebound.block) {
    finish(signal, `blocked: ${rebound.reason}`);
    return null;
  }

  const outcome = await enterCandidate({
    mint, screened, signal,
    wallets: signal.events.map(e => e.wallet),
    label: `${signal.events.length}-wallet convergence`,
  });
  if (outcome.ok) {
    finish(signal, outcome.status === "proposed" ? "shadow proposal recorded" : "entered");
    return null;
  }
  if (outcome.terminal) {
    finish(signal, outcome.reason);
    return null;
  }
  return outcome.reason;
}

// Shared, source-agnostic entry: final recheck → sizing → checkpoint →
// deploy (with the pre-submit recheck) → attempt bookkeeping.
// Returns { ok: true, status } | { ok: false, reason, terminal? }.
async function enterCandidate({ mint, screened, signal = null, wallets = [], label }) {
  const attempt = store.data.attempts[mint];
  const gate = await finalRecheck(signal, screened);
  if (gate) return { ok: false, reason: gate };

  const balances = await readBalances();
  if (balances.error || !Number.isFinite(balances.sol)) return { ok: false, reason: "balance read unavailable" };
  if (balances.sol < config.management.minSolToOpen + config.management.gasReserve) {
    return { ok: false, reason: "insufficient spendable SOL", terminal: true };
  }
  const amountY = computeDeployAmount(balances.sol);

  const pool = screened.pool;
  const binsBelow = computeBinsBelow(pool.volatility);
  if (paper) return enterPaper({ mint, screened, signal, wallets, label, amountY, binsBelow, attempt });
  // Checkpoint before building anything: a crash mid-sequence leaves a
  // recovery pointer instead of a silent duplicate-entry risk.
  store.data.attempts[mint] = {
    at: Date.now(), mint, pool: pool.pool_address, wallets, source: signal ? "wallet" : "scan",
    status: "submitting", failures: attempt?.failures ?? 0, position: null, txs: [],
  };
  store.save();

  let submitted = 0;
  const result = await executeTool("deploy_position", {
    pool_address: pool.pool_address,
    base_mint: mint, // enables the executor's one-position-per-token guard
    amount_y: amountY,
    bins_below: binsBelow,
    before_submit: async () => {
      // Gate only the first transaction of the sequence. Once creation has
      // been sent, completing the sequence is safer than abandoning a
      // half-built position.
      if (submitted++ > 0) return;
      const fresh = await finalRecheck(signal, screened);
      if (fresh) throw new Error(`Pre-submit recheck failed: ${fresh}`);
    },
    on_prepared: position => {
      store.data.attempts[mint].position = position;
      store.save();
    },
  }).catch(e => ({ error: e.message }));

  const record = store.data.attempts[mint];
  const ok = result && result.success !== false && !result.error && !result.blocked;
  if (ok) {
    record.status = result.dry_run ? "proposed" : "entered";
    record.position = result.position ?? record.position;
    record.txs = result.txs ?? [];
    record.amountSol = amountY;
    store.save();
    const tag = result.dry_run ? "[SHADOW] Would deploy" : "Deployed";
    log("entry", `${tag} ${amountY} SOL → pool ${pool.pool_address.slice(0, 8)} mint ${mint.slice(0, 8)} (${binsBelow} bins below, ${label})`);
    void notify(`${result.dry_run ? "🕯️ Shadow proposal" : "✅ Entry"}: ${amountY} SOL → ${pool.pool_address.slice(0, 8)} (mint ${mint.slice(0, 8)}, ${label})`);
    return { ok: true, status: record.status };
  }

  record.status = "failed";
  record.failures = (record.failures ?? 0) + 1;
  record.error = result?.error || result?.reason || "unknown";
  if (record.position && process.env.DRY_RUN !== "true") record.note = "position keypair was prepared — check on-chain for a partial entry";
  store.save();
  return { ok: false, reason: `deploy failed (${record.error})` };
}

// Paper entry: a virtual position at the fresh pool price. Recorded as a
// "proposed" attempt so the mint is not re-entered while it is held/recent.
async function enterPaper({ mint, screened, signal, wallets, label, amountY, binsBelow, attempt }) {
  const pool = screened.pool;
  let price;
  try { price = Number((await poolDetail(pool.pool_address)).pool_price); }
  catch (e) { return { ok: false, reason: `fresh pool read failed (${e.message})` }; }
  const symbol = screened.token?.symbol || pool.token_x?.symbol || mint.slice(0, 6);
  let pos;
  try {
    pos = paper.open({
      mint, pool: pool.pool_address, pair: `${symbol}/SOL`, label,
      amount_sol: amountY, entry_price: price, bin_step: Number(pool.dlmm_params?.bin_step),
      bins_below: binsBelow, shape: config.strategy.strategy,
    });
  } catch (e) {
    return { ok: false, reason: `paper entry failed (${e.message})` };
  }
  store.data.attempts[mint] = {
    at: Date.now(), mint, pool: pool.pool_address, wallets, source: signal ? "wallet" : "scan",
    status: "proposed", failures: attempt?.failures ?? 0, position: pos.id, txs: [], amountSol: amountY, paper: true,
  };
  store.save();
  log("entry", `[PAPER] Opened ${amountY} SOL → ${pos.pair} pool ${pool.pool_address.slice(0, 8)} @ ${price} (${binsBelow} bins below, ${label}) | paper balance ${paper.balance()} SOL`);
  void notify(`📝 Paper entry: ${amountY} SOL → ${pos.pair} (${pool.pool_address.slice(0, 8)}, ${label})`);
  return { ok: true, status: "proposed" };
}

// Immediate pre-entry conditions: for wallet-triggered entries the triggering
// wallets still hold their exposure; for every entry the market has not run
// away since screening, the entry filter sees no live dump, and spendable
// funds cover it. Null = all hold.
async function finalRecheck(signal, screened) {
  if (signal) {
    let present = 0;
    for (const e of signal.events) {
      try { if (await exposureStillPresent(e)) present++; } catch { /* unreadable position = not confirmed */ }
    }
    if (present < config.standalone.walletThreshold) {
      return `wallet exposure gone (${present}/${signal.events.length} remain)`;
    }
  }
  try {
    const fresh = await poolDetail(screened.pool.pool_address);
    const base = Number(screened.pool.pool_price);
    const now = Number(fresh.pool_price);
    if (!(base > 0) || !(now > 0)) return "price unavailable for move check";
    const movePct = Math.abs(now - base) / base * 100;
    if (movePct > config.standalone.maxPriceMovePct) return `price moved ${movePct.toFixed(1)}% since screening`;
  } catch (e) {
    return `fresh pool read failed (${e.message})`;
  }
  // No entry into a falling token (toggle: entryFilterEnabled; fail-open on missing candles).
  const filter = await checkEntry(screened.pool.pool_address);
  if (filter.block) return filter.reason;
  const balances = await readBalances();
  if (balances.error || !Number.isFinite(balances.sol)) return "balance read unavailable";
  if (balances.sol < config.management.minSolToOpen + config.management.gasReserve) return "insufficient spendable SOL";
  return null;
}

// ─── Scanner entries (primary source) ──────────────────────────────────────

// One scan pass: discover → rank (wallet-boosted) → deep screen → enter the
// first candidate that passes. Smart wallets are optional support.
export async function scanCycle({ dryRunOnly = false } = {}) {
  if (!config.scanner.enabled || scanBusy || shuttingDown) return null;
  scanBusy = true;
  try {
    return await serializeEntry(async () => {
      scanStats.runs++;
      const positions = await readPositions();
      const gate = reason => { lastGate = { at: Date.now(), reason }; return (scanStats.last = reason); };
      if (!positions || positions.error || !Array.isArray(positions.positions)) {
        return gate("position read unavailable");
      }
      if (positions.positions.length >= config.risk.maxPositions) {
        return gate(`portfolio full (${positions.positions.length}/${config.risk.maxPositions})`);
      }
      const balances = await readBalances();
      if (balances.error || !Number.isFinite(balances.sol)) return gate("balance read unavailable");
      if (balances.sol < config.management.minSolToOpen + config.management.gasReserve) {
        return gate(`insufficient SOL (${balances.sol.toFixed(3)})`);
      }
      lastGate = null;

      const scan = await scanOnce(scanContext(positions));
      lastScan = snapshot(scan, false);
      if (!scan.candidate) {
        const top = scan.rejected.slice(-3).map(r => r.reason).join("; ");
        log("scan", `No entry — ${scan.considered} pools discovered, ${scan.ranked} ranked${top ? ` (latest rejects: ${top})` : ""}`);
        return (scanStats.last = "no eligible candidate");
      }
      const c = scan.candidate;
      log("scan", `Candidate ${c.mint.slice(0, 8)} pool ${c.pool_address.slice(0, 8)} score=${c.score.toFixed(3)} wallet_support=${c.support}${c.recovery_rate != null ? ` rebound=${Math.round(c.recovery_rate * 100)}%` : ""}`);
      if (dryRunOnly) return (scanStats.last = "candidate found (read-only)");
      const outcome = await enterCandidate({
        mint: c.mint, screened: c.screened, signal: null,
        wallets: [],
        label: c.support > 0 ? `scanner, ${c.support} wallet(s) support` : "scanner",
      });
      lastScan.selectedOutcome = outcome.ok ? (outcome.status === "proposed" ? (paper ? "paper position opened" : "shadow proposal recorded") : "entered") : outcome.reason;
      if (outcome.ok) scanStats.entries++;
      else log("scan", `Entry not made for ${c.mint.slice(0, 8)}: ${outcome.reason}`);
      return (scanStats.last = outcome.ok ? outcome.status : outcome.reason);
    });
  } catch (e) {
    log("scan_error", `Scan failed: ${e.message}`);
    scanStats.last = `error: ${e.message}`;
    return null;
  } finally {
    scanBusy = false;
  }
}

function scanContext(positions) {
  return {
    events: store.data.events,
    heldPools: new Set(positions.positions.map(p => p.pool)),
    heldMints: new Set(positions.positions.map(p => p.base_mint).filter(Boolean)),
    attempts: store.data.attempts,
  };
}

function snapshot(scan, readOnly) {
  return {
    at: Date.now(), readOnly,
    considered: scan.considered, ranked: scan.ranked, deepScreened: scan.deepScreened ?? config.scanner.deepScreenCount,
    evaluated: scan.evaluated ?? [],
    prefilter: prefilterCounts(scan.rejected, scan.evaluated),
    selectedOutcome: readOnly && scan.candidate ? "read-only preview (no entry)" : null,
  };
}

// ─── Telegram views: /candidate and /position ───────────────────────────────

/** Text for /candidate. preview=true runs a fresh read-only scan first (never enters). */
export async function candidateView({ preview = false } = {}) {
  if (preview && store && !previewBusy) {
    previewBusy = true;
    try {
      const positions = await readPositions();
      if (!positions || positions.error || !Array.isArray(positions.positions)) throw new Error("position read unavailable");
      lastScan = snapshot(await scanOnce(scanContext(positions)), true);
    } catch (e) {
      return `${formatCandidates(lastScan, lastGate)}\n\n⚠️ Preview scan failed: ${e.message}`;
    } finally {
      previewBusy = false;
    }
  }
  return formatCandidates(lastScan, lastGate);
}

/** Text for /position: paper positions in paper mode, otherwise the wallet's. */
export async function positionView() {
  if (paper) {
    const data = paper.load();
    return formatPositions(paperPositionRows(data.open), { mode: "paper", summary: summarizePaper(data) });
  }
  const live = await getMyPositions({ force: true, silent: true }).catch(e => ({ error: e.message }));
  if (!live || live.error || !Array.isArray(live.positions)) return formatPositions([], { error: live?.error ?? "unknown" });
  return formatPositions(livePositionRows(live.positions, getTrackedPosition, config.management.solMode));
}

// ─── Exits (deterministic, no LLM) ──────────────────────────────────────────

// One management pass: trailing/rule exits and fee claims. Never triggers
// screening — an empty portfolio just waits for the next convergence signal.
export async function manageOnce() {
  if (manageBusy || shuttingDown) return null;
  manageBusy = true;
  try {
    const live = await getMyPositions({ force: true }).catch(() => null);
    if (!live || live.error || !Array.isArray(live.positions)) {
      log("manage_warn", "Position read unavailable — holding this cycle");
      return null;
    }
    syncOpenPositions(live.positions.map(p => p.position));
    if (live.positions.length === 0) return "No open positions";
    for (const p of live.positions) {
      recordPositionSnapshot(p.pool, p);
      // Slow backstop: raise peaks immediately and act on detected exits.
      // Real-time confirmation lives in the fast poller below.
      confirmPeak(p.position, p.pnl_pct, 1);
      const exit = updatePnlAndCheckExits(p.position, p, config.management);
      const closeRule = exit
        ? { action: "CLOSE", rule: "exit", reason: exit.reason }
        : getDeterministicCloseRule(p, config.management);
      let action = null;
      if (closeRule?.action === "CLOSE") {
        action = { tool: "close_position", args: { position_address: p.position, reason: closeRule.reason }, label: `close (${closeRule.reason})` };
      } else if ((p.unclaimed_fees_usd ?? 0) >= config.management.minClaimAmount) {
        action = { tool: "claim_fees", args: { position_address: p.position }, label: "claim fees" };
      }
      // LLM-set free-text instructions have no execution path in standalone — hold.
      if (!action) continue;
      const res = await executeTool(action.tool, action.args).catch(e => ({ error: e.message }));
      const ok = res?.success !== false && !res?.error && !res?.blocked;
      log("manage", `${p.pair ?? p.position.slice(0, 8)}: ${action.label} ${ok ? "done" : `FAILED — ${res?.error || res?.reason || "unknown"}`}`);
    }
    return null;
  } finally {
    manageBusy = false;
  }
}

// Fast exit poller (RPC + Meteora deposits, no LLM). An exit fires only after
// `confirmTicks` consecutive confirming polls; confirmed exits close directly.
function startPnlPoller() {
  const pollMs = Math.max(1, Number(config.pnl.pollIntervalSec ?? 3)) * 1000;
  const confirmTicks = Math.max(1, Number(config.pnl.confirmTicks ?? 2));
  timers.pnl = setInterval(async () => {
    if (manageBusy || pollBusy || shuttingDown) return;
    if (getTrackedPositions(true).length === 0) return;
    pollBusy = true;
    try {
      const live = await getMyPositions({ force: true, silent: true }).catch(() => null);
      if (!live?.positions?.length) return;
      for (const p of live.positions) {
        confirmPeak(p.position, p.pnl_pct, confirmTicks);
        const exit = updatePnlAndCheckExits(p.position, p, config.management);
        const closeRule = exit ? null : getDeterministicCloseRule(p, config.management);
        let signal = null, reason = null;
        if (exit) { signal = exit.action ?? "EXIT"; reason = exit.reason; }
        else if (closeRule) { signal = `RULE_${closeRule.rule}`; reason = closeRule.reason; }
        const { fire } = registerExitSignal(p.position, signal, confirmTicks);
        if (!signal || !fire) continue;
        log("poll", `Exit confirmed (${confirmTicks} ticks): ${p.pair ?? p.position.slice(0, 8)} — ${reason} — closing`);
        manageBusy = true; // hold the slow cycle off this position
        try {
          const res = await executeTool("close_position", { position_address: p.position, reason }).catch(e => ({ error: e.message }));
          const ok = res?.success !== false && !res?.error && !res?.blocked;
          log("poll", `${p.pair ?? p.position.slice(0, 8)}: ${ok ? "closed" : `close FAILED — ${res?.error || res?.reason || "unknown"}`}`);
        } finally {
          manageBusy = false;
        }
        break; // one action per tick
      }
    } finally {
      pollBusy = false;
    }
  }, pollMs);
}

// Paper exits: mark each virtual position at the live pool price and apply the
// same exit rules. An unreadable pool is skipped (never treated as a price).
// fee_active_tvl_ratio is read on the 30m window (% per 30m) → ×48 per day.
export async function paperTick() {
  if (!paper || paperBusy || shuttingDown) return null;
  paperBusy = true;
  try {
    const marked = [];
    for (const p of paper.openPositions()) {
      let d;
      try { d = await poolDetail(p.pool, "30m"); }
      catch (e) { log("paper_warn", `${p.pair}: pool read failed (${e.message}) — holding`); continue; }
      const price = Number(d.pool_price);
      if (!(price > 0)) continue;
      const ratio = Number(d.fee_active_tvl_ratio);
      marked.push(markPosition(p, { price, feePctPerDay: Number.isFinite(ratio) ? ratio * 48 : null }));
    }
    if (marked.length) paper.update(marked);
    for (const p of marked) {
      const reason = evaluateExit(p);
      if (!reason) continue;
      const t = paper.close(p.id, reason);
      if (!t) continue;
      log("paper", `[PAPER] Closed ${t.pair}: ${t.reason} | ${t.pnl_sol >= 0 ? "+" : ""}${t.pnl_sol} SOL (${t.realized_pnl_pct}%, fees ${t.fees_sol}, price ${t.price_change_pct}%, ${t.hold_min}m) | balance ${paper.balance()} SOL`);
      void notify(`📝 Paper close ${t.pair}: ${t.reason}\nPnL ${t.pnl_sol >= 0 ? "+" : ""}${t.pnl_sol} SOL (${t.realized_pnl_pct}%) in ${t.hold_min}m`);
    }
    return marked.length;
  } finally {
    paperBusy = false;
  }
}

function paperHeartbeat() {
  if (!paper) return "";
  const s = summarizePaper(paper.load());
  return ` | paper equity=${s.equity_sol} (${s.equity_change_pct}%) open=${s.open_positions} closed=${s.closed_trades} win=${s.win_rate_pct ?? "n/a"}%`;
}

// ─── Lifecycle ───────────────────────────────────────────────────────────────

function startHeartbeat() {
  timers.heartbeat = setInterval(() => {
    const stats = monitor?.stats ?? {};
    const active = Object.values(store.data.signals).filter(s => !s.done).length;
    const pending = Object.keys(store.data.pending).length;
    const lag = stats.lastLagMs != null ? `${(stats.lastLagMs / 1000).toFixed(1)}s` : "n/a";
    log("heartbeat", `mode=${config.standalone.shadow ? "shadow" : "live"} | scan runs=${scanStats.runs} entries=${scanStats.entries} last=${scanStats.last ?? "n/a"} | wallets=${lpWalletCount()} monitor tx=${stats.transactions ?? 0} entries=${stats.entries ?? 0} lag=${lag} pending=${pending} errors=${stats.errors ?? 0} | signals active=${active} queued=${signalQueue.length}${paperHeartbeat()}`);
    store.prune();
    store.save();
  }, 60_000);
}

function acquireLock() {
  lockPath = repoPath("standalone.lock");
  if (fs.existsSync(lockPath)) {
    const pid = Number(fs.readFileSync(lockPath, "utf8").trim());
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { /* not running or invalid pid */ }
    if (alive && pid !== process.pid) throw new Error(`Another standalone instance is running (pid ${pid}) — refusing to start`);
    log("runtime", `Removing stale standalone lock (pid ${pid || "unknown"} is not running)`);
    fs.rmSync(lockPath);
  }
  fs.writeFileSync(lockPath, String(process.pid));
}

async function shutdown(signalName) {
  if (shuttingDown) return;
  shuttingDown = true;
  log("runtime", `${signalName} received — shutting down`);
  for (const timer of Object.values(timers)) clearInterval(timer);
  try { stopAdmin?.(); } catch { /* best-effort */ }
  try { await monitor?.stop(); } catch { /* best-effort */ }
  // Best-effort stop notice; never let a slow Telegram call hold shutdown.
  await Promise.race([notify(`🛑 Meridian stopped (${signalName})`), sleep(3000)]).catch(() => {});
  try { if (lockPath) fs.rmSync(lockPath, { force: true }); } catch { /* best-effort */ }
  process.exit(0);
}

export async function startStandalone() {
  if (!config.standalone.monitorRpcUrl) throw new Error("Standalone requires RPC_URL or MONITOR_RPC_URL");
  acquireLock();

  if (config.paper.enabled) {
    paper = new PaperBook();
    const s = summarizePaper(paper.load());
    log("runtime", `PAPER TRADING on — virtual balance ${s.balance_free} SOL free, ${s.open_positions} open, ${s.closed_trades} closed (ledger paper-trades.json)`);
  }

  store = new MonitorStore(undefined, { eventRetentionMs: config.scanner.walletBoostWindowMin * 60_000 });
  for (const [mint, attempt] of Object.entries(store.data.attempts)) {
    if (attempt.status === "submitting") {
      log("runtime_warn", `Mint ${mint.slice(0, 8)} was mid-submit at shutdown (position ${attempt.position ?? "unknown"}, txs ${attempt.txs?.length ?? 0}) — reconcile on-chain before re-enabling entries`);
    }
  }

  monitor = new WalletMonitor(store, config.standalone, { onSignal });
  const walletCount = lpWalletCount();
  log("runtime", `Standalone starting — ${config.standalone.shadow ? "SHADOW MODE (proposals recorded, nothing submitted)" : "LIVE MODE"} | scanner=${config.scanner.enabled ? `every ${config.scanner.intervalMin}m` : "OFF"} | smart wallets=${walletCount} (support signal${config.scanner.walletFastEntry ? ", fast entry on" : ", boost only"})`);
  if (!config.scanner.enabled && walletCount === 0) {
    log("runtime_warn", "Scanner is OFF and no smart wallets are configured — the bot has no entry source (exits still run)");
  }

  // The monitor runs even with zero wallets so wallets added later (CLI or
  // Telegram) are picked up by its reconcile loop without a restart.
  try {
    await monitor.start();
    if (walletCount > 0 && !monitor.healthy()) {
      log("runtime_warn", "Monitor baseline incomplete — wallet support signals resume once reconciliation succeeds");
    } else if (walletCount === 0) {
      log("runtime", "No smart wallets configured — running on the scanner alone");
    }
  } catch (e) {
    // Wallet support is optional: a monitor failure must not stop scanning or exits.
    log("runtime_warn", `Wallet monitor failed to start (${e.message}) — continuing without wallet support`);
  }

  // Entries: scanner on its cadence (+ wallet fast entries); exits on their own.
  timers.manage = setInterval(() => { void manageOnce(); }, Math.max(1, config.schedule.managementIntervalMin) * 60_000);
  if (config.scanner.enabled) {
    timers.scan = setInterval(() => { void scanCycle(); }, Math.max(1, config.scanner.intervalMin) * 60_000);
    setTimeout(() => { void scanCycle(); }, 15_000); // first pass after startup settles
  }
  startPnlPoller();
  if (paper) timers.paper = setInterval(() => { void paperTick(); }, Math.max(10, config.paper.pollSec) * 1000);
  startHeartbeat();
  void manageOnce();
  stopAdmin = startAdmin({
    monitor,
    activeSignals: () => Object.values(store.data.signals).filter(s => !s.done).length,
    scanStatus: () => ({ ...scanStats, enabled: config.scanner.enabled, intervalMin: config.scanner.intervalMin }),
    candidateView,
    positionView,
  });

  void notify(`🤖 Meridian started — ${config.standalone.shadow ? `SHADOW (nothing submitted)${paper ? `, PAPER ${paper.balance()} SOL` : ""}` : "LIVE"}\nScanner: ${config.scanner.enabled ? `every ${config.scanner.intervalMin}m` : "OFF"} | smart wallets: ${walletCount} (support) | exits: ${config.pnl.pollIntervalSec}s poller`);

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  log("runtime", `Running — exits every ${config.schedule.managementIntervalMin}m + ${config.pnl.pollIntervalSec}s poller; entries from scanner${walletCount ? " + wallet support" : ""}`);
}
