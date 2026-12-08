/**
 * Unit tests for the standalone wallet-trigger pipeline (no network, no wallet).
 * Run: node test/test-standalone.js
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import bs58 from "bs58";
import { config } from "../config.js";
import { MonitorStore, qualifyingEvents, acceptEvents, finishSignal } from "../standalone/store.js";
import { decodeEvents, transactionEntries } from "../standalone/events.js";
import { aggregateTokenAccounts } from "../standalone/balances.js";
import { rejectToken, rejectPool } from "../standalone/screening.js";
import { withWalletLock } from "../standalone/transactions.js";
import { rankCandidates, walletSupport, scoreCandidate, scanOnce } from "../standalone/scanner.js";
import { assessEntry, normalizeCandles, priceChangeFromCandles, checkEntry } from "../standalone/entry-filter.js";
import { oorSide } from "../state.js";
import { assessRebound, analyzeDips } from "../standalone/rebound-filter.js";
import { discoveryFilters } from "../standalone/scanner.js";
import { isOorCloseReason } from "../pool-memory.js";
import { getDeterministicCloseRule, computeBinsBelow } from "../exit-rules.js";
import { paperPositionRows, livePositionRows, formatPositions, formatCandidates, prefilterCounts } from "../standalone/views.js";
import { rpcEndpoints, probeRpc, rpcHealthReport, formatRpcHealth } from "../standalone/rpc-health.js";
import { PaperBook, valueAt, sideAt, markPosition, evaluateExit, summarizePaper } from "../standalone/paper.js";

const options = {
  walletThreshold: 2,
  windowSec: 120,
  screeningDeadlineSec: 120,
  minDepositSol: 0.1,
  cooldownSec: 300,
  walletGroups: {},
};

let failed = 0;
function check(name, cond, detail = "") {
  const ok = !!cond;
  if (!ok) failed++;
  console.log(`${ok ? "  ✓" : "  ✗"} ${name}${!ok && detail ? ` — ${detail}` : ""}`);
}

const MINT = "Mint111111111111111111111111111111111111111";
const POOL_A = "Po01AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const POOL_B = "Po02BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const W1 = "Wa11eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const W2 = "Wa22eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const W3 = "Wa33eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const pk = s => ({ toString: () => s });

function entry(overrides = {}) {
  return {
    id: `sig:${overrides.wallet ?? W1}:${overrides.position ?? "pos1"}`,
    signature: "sig",
    wallet: W1, position: "pos1", pool: POOL_A, mint: MINT,
    at: Date.now(), slot: 100, depositSol: 1, shares: "1000",
    ...overrides,
  };
}

// ─── Token-level trigger ─────────────────────────────────────────────────────
console.log("\n[1] qualifyingEvents — aggregation, dedup, grouping, dust, expiry");

{
  const now = Date.now();
  const evts = [
    entry({ wallet: W1, pool: POOL_A, position: "p1", at: now - 90_000 }),
    entry({ wallet: W1, pool: POOL_B, position: "p2", at: now - 30_000 }), // same wallet, later counts
    entry({ wallet: W2, pool: POOL_A, position: "p3", at: now - 10_000 }),
  ];
  const q = qualifyingEvents(evts, MINT, options, now);
  check("cross-pool entries by the same wallet count once", q.length === 2 && q.find(e => e.wallet === W1).position === "p2", JSON.stringify(q.map(e => e.position)));

  const grouped = qualifyingEvents([
    entry({ wallet: W1, at: now - 10_000 }),
    entry({ wallet: W2, at: now - 20_000 }),
    entry({ wallet: W3, at: now - 5_000 }),
  ], MINT, { ...options, walletGroups: { [W1]: "op1", [W2]: "op1" } }, now);
  check("wallets sharing an operator group count once", grouped.length === 2 && grouped.every(e => e.wallet !== W2), JSON.stringify(grouped.map(e => e.wallet)));

  check("dust deposits excluded", qualifyingEvents([entry({ wallet: W1, depositSol: 0.01 })], MINT, options, now).length === 0);
  check("events past the window excluded", qualifyingEvents([entry({ wallet: W1, at: now - 121_000 })], MINT, options, now).length === 0);
  check("other mints ignored", qualifyingEvents([entry({ wallet: W1, mint: "Other111111111111111111111111111111111111111" })], MINT, options, now).length === 0);
}

console.log("\n[2] acceptEvents / finishSignal — thresholds, cooldowns, dedup");
{
  const file = path.join(os.tmpdir(), `wm-test-${Date.now()}.json`);
  const store = new MonitorStore(file);
  const now = Date.now();

  const first = acceptEvents(store, [entry({ wallet: W1 })], options, now);
  check("one wallet does not trigger", first.length === 0);

  const second = acceptEvents(store, [entry({ wallet: W2, position: "p3" })], options, now + 1000);
  check("second distinct wallet triggers a signal", second.length === 1 && second[0].mint === MINT);
  check("signal deadline set from screening window", Math.abs(second[0].deadline - (now + 1000 + options.screeningDeadlineSec * 1000)) < 5);

  const third = acceptEvents(store, [entry({ wallet: W3, position: "p4" })], options, now + 2000);
  check("no duplicate signal while one is active", third.length === 0);

  // Duplicate event ids must not inflate anything.
  const dup = acceptEvents(store, [entry({ wallet: W2, position: "p3" })], options, now + 3000);
  check("duplicate event ids ignored", dup.length === 0 && store.data.events.filter(e => e.id === `sig:${W2}:p3`).length === 1);

  finishSignal(store, second[0], "test done", options, now + 4000);
  const stale = acceptEvents(store, [], options, now + 5000);
  check("completed signal not reused within cooldown", stale.length === 0 && second[0].done && second[0].cooldownUntil === now + 4000 + options.cooldownSec * 1000);

  // After the cooldown, only events newer than the close can form a new signal.
  const afterCooldown = now + 4000 + options.cooldownSec * 1000 + 1000;
  const retriggerOld = acceptEvents(store, [entry({ wallet: W3, position: "p5", at: now })], options, afterCooldown);
  check("old events cannot re-trigger after cooldown", retriggerOld.length === 0);
  const retriggerFresh = acceptEvents(store, [
    entry({ wallet: W3, position: "p6", at: afterCooldown - 1000 }),
    entry({ wallet: W1, position: "p7", at: afterCooldown - 500, pool: POOL_B }),
  ], options, afterCooldown);
  check("fresh events re-trigger after cooldown", retriggerFresh.length === 1);

  // Restart recovery: a new store instance must load the same history.
  const reopened = new MonitorStore(file);
  check("state persists across restart", reopened.data.events.length === store.data.events.length && reopened.data.signals[MINT] != null);

  // Attempt records expire after a day (unless mid-submit).
  reopened.data.attempts[MINT] = { at: Date.now() - 25 * 3600_000, status: "failed", failures: 1 };
  reopened.data.attempts["Mint999999999999999999999999999999999999999"] = { at: Date.now() - 25 * 3600_000, status: "submitting" };
  reopened.prune();
  check("attempt records pruned after 24h except mid-submit", reopened.data.attempts[MINT] === undefined && Object.keys(reopened.data.attempts).length === 1);

  fs.rmSync(file, { force: true });
  const bad = path.join(os.tmpdir(), `wm-bad-${Date.now()}.json`);
  fs.writeFileSync(bad, JSON.stringify({ version: 99 }));
  let refused = false;
  try { new MonitorStore(bad); } catch { refused = true; }
  check("invalid monitor state refused, not discarded", refused);
  fs.rmSync(bad, { force: true });
}

// ─── Event decoding ──────────────────────────────────────────────────────────
console.log("\n[3] decodeEvents — only verified DLMM program, only CPI events");
{
  const coder = { decode: payload => {
    const buf = Buffer.from(payload, "base64");
    const kind = buf.subarray(0, 4).toString("utf8");
    if (kind === "ADD1") return { name: "addLiquidity", data: { from: pk(W1), position: pk("pos1"), lbPair: pk(POOL_A), amounts: [{ toString: () => "100000000" }, { toString: () => "500000000" }] } };
    if (kind === "ADD2") return { name: "addLiquidity", data: { from: pk(W2), position: pk("pos2"), lbPair: pk(POOL_A), amounts: [{ toString: () => "100000000" }, { toString: () => "500000000" }] } };
    if (kind === "REMV") return { name: "removeLiquidity", data: {} };
    return null;
  } };
  const cpi = kind => Buffer.concat([Buffer.from([228, 69, 165, 46, 81, 203, 154, 29]), Buffer.from(kind), Buffer.alloc(8)]);
  const PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
  const OTHER = "Vote111111111111111111111111111111111111111";
  const tx = (instructions, { err = null } = {}) => ({
    blockTime: Math.floor(Date.now() / 1000),
    meta: { err, innerInstructions: [{ index: 0, instructions }] },
    transaction: { message: { staticAccountKeys: [pk(PROGRAM), pk(OTHER)] } },
  });
  const ix = (programIdx, data) => ({ programIdIndex: programIdx, data: bs58.encode(data) });

  const decoded = decodeEvents(tx([ix(0, cpi("ADD1")), ix(1, cpi("ADD2")), ix(0, cpi("REMV"))]), coder);
  check("decodes DLMM CPI events only", decoded.length === 2 && decoded.filter(e => e.name === "addLiquidity").length === 1);
  check("failed transaction yields nothing", decodeEvents(tx([ix(0, cpi("ADD1"))], { err: "x" }), coder).length === 0);
  check("missing blockTime yields nothing", decodeEvents({ ...tx([ix(0, cpi("ADD1"))]), blockTime: null }, coder).length === 0);
  const junk = decodeEvents(tx([{ programIdIndex: 0, data: bs58.encode(Buffer.alloc(32)) }]), coder);
  check("non-CPI instruction data ignored", junk.length === 0);
}

console.log("\n[4] transactionEntries — rebalances, ownership, quote side, dust");
{
  const now = Date.now();
  const coder = { decode: payload => {
    const kind = Buffer.from(payload, "base64").subarray(0, 4).toString("utf8");
    if (kind === "ADD1") return { name: "addLiquidity", data: { from: pk(W1), position: pk("pos1"), lbPair: pk(POOL_A), amounts: [{ toString: () => "100000000" }, { toString: () => "500000000" }] } };
    if (kind === "DUST") return { name: "addLiquidity", data: { from: pk(W1), position: pk("pos1"), lbPair: pk(POOL_A), amounts: [{ toString: () => "1000000" }, { toString: () => "10000000" }] } };
    if (kind === "REMV") return { name: "removeLiquidity", data: {} };
    return null;
  } };
  const cpi = kind => Buffer.concat([Buffer.from([228, 69, 165, 46, 81, 203, 154, 29]), Buffer.from(kind), Buffer.alloc(8)]);
  const inner = kind => [{ index: 0, instructions: [{ programIdIndex: 0, data: bs58.encode(cpi(kind)) }] }];
  const snapshot = async (position, wallet, pool) => wallet === W1 && pool === POOL_A ? {
    shares: "1000", xMint: MINT, yMint: config.tokens.SOL, lower: 50, upper: 90, active: 60, inRange: true,
  } : null;
  const DLMM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
  const tx = (kind = "ADD1", extra = {}) => ({
    meta: { err: null, innerInstructions: inner(kind) },
    transaction: { message: { staticAccountKeys: [pk(DLMM)] } },
    blockTime: Math.floor(now / 1000) - 3, slot: 500, ...extra,
  });

  const entries = await transactionEntries(tx(), "sig", W1, options, snapshot, coder, now);
  check("valid SOL-side deposit extracted", entries.length === 1 && entries[0].mint === MINT && Math.abs(entries[0].depositSol - 0.5) < 1e-9);

  check("stale transaction ignored", (await transactionEntries(tx("ADD1", { blockTime: Math.floor(now / 1000) - 500 }), "sig", W1, options, snapshot, coder, now)).length === 0);
  check("other wallet's deposit ignored", (await transactionEntries(tx(), "sig", W2, options, snapshot, coder, now)).length === 0);
  check("position snapshot mismatch ignored", (await transactionEntries(tx(), "sig", W1, options, async () => null, coder, now)).length === 0);

  const removeThenAdd = [{ index: 0, instructions: [
    { programIdIndex: 0, data: bs58.encode(cpi("REMV")) },
    { programIdIndex: 0, data: bs58.encode(cpi("ADD1")) },
  ] }];
  check("withdraw-and-redeposit is not an entry", (await transactionEntries({ ...tx(), meta: { err: null, innerInstructions: removeThenAdd } }, "sig", W1, options, snapshot, coder, now)).length === 0);

  check("dust deposit filtered", (await transactionEntries(tx("DUST"), "sig", W1, options, snapshot, coder, now)).length === 0);

  const tokenOnly = async () => ({ shares: "1000", xMint: MINT, yMint: "Othr111111111111111111111111111111111111111", lower: 50, upper: 90, active: 60, inRange: true });
  check("token-only (inventory) pair filtered", (await transactionEntries(tx(), "sig", W1, options, tokenOnly, coder, now)).length === 0);
}

// ─── Balances ────────────────────────────────────────────────────────────────
console.log("\n[5] aggregateTokenAccounts — SPL + Token-2022, no phantom zeros");
{
  const acct = (mint, amount, decimals) => ({ account: { data: { parsed: { info: { mint, tokenAmount: { amount: String(amount), decimals } } } } } });
  const tokens = aggregateTokenAccounts([
    { value: [acct(MINT, 1000, 6), acct(config.tokens.USDC, 0, 6)] },
    { value: [acct(MINT, 2500, 6)] },
  ]);
  check("same mint aggregated across programs", tokens.length === 1 && tokens[0].balance === 0.0035 && tokens[0].mint === MINT);
  check("zero-balance accounts dropped", !tokens.some(t => t.mint === config.tokens.USDC));
  let conflicted = false;
  try { aggregateTokenAccounts([{ value: [acct(MINT, 1, 6)] }, { value: [acct(MINT, 1, 9)] }]); } catch { conflicted = true; }
  check("conflicting decimals rejected", conflicted);
}

// ─── Screening gates ─────────────────────────────────────────────────────────
console.log("\n[6] rejectToken / rejectPool — missing data never passes");
{
  const now = Date.now();
  const base = {
    id: MINT, updatedAt: new Date(now - 10_000).toISOString(),
    audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 30, botHoldersPercentage: 10 },
    fees: 50, launchpad: null, holderCount: 800, mcap: 400_000, organicScore: 75,
    createdAt: new Date(now - 3 * 3600_000).toISOString(),
  };
  check("healthy token passes", rejectToken(base, MINT, config.screening, now) === null);
  check("mint mismatch rejected", rejectToken(base, POOL_A, config.screening, now) !== null);
  check("stale token data rejected", rejectToken({ ...base, updatedAt: new Date(now - 300_000).toISOString() }, MINT, config.screening, now) !== null);
  check("missing audit rejected", rejectToken({ ...base, audit: undefined }, MINT, config.screening, now) !== null);
  check("mint authority still enabled rejected", rejectToken({ ...base, audit: { ...base.audit, mintAuthorityDisabled: false } }, MINT, config.screening, now) !== null);
  check("unknown holder concentration rejected", rejectToken({ ...base, audit: { ...base.audit, topHoldersPercentage: null } }, MINT, config.screening, now) !== null);

  const pool = {
    pool_type: "dlmm", is_blacklisted: false,
    token_x: { address: MINT, warnings: [] },
    token_y: { address: config.tokens.SOL, warnings: [], organic_score: 75 },
    tvl: 50_000, active_tvl: 40_000, volume: 5_000, fee_active_tvl_ratio: 0.1,
    dlmm_params: { bin_step: 100 }, volatility: 3.2, pool_price: 1.5,
  };
  check("healthy pool passes", rejectPool(pool, MINT, config.screening) === null);
  check("wrong pool type rejected", rejectPool({ ...pool, pool_type: "clmm" }, MINT, config.screening) !== null);
  check("wrong quote side rejected", rejectPool({ ...pool, token_y: { ...pool.token_y, address: "USDTMint11111111111111111111111111111111111" } }, MINT, config.screening) !== null);
  check("pool token warning rejected", rejectPool({ ...pool, token_x: { ...pool.token_x, warnings: [{ severity: "danger" }] } }, MINT, config.screening) !== null);
  check("unknown TVL rejected", rejectPool({ ...pool, tvl: null }, MINT, config.screening) !== null);
  check("TVL above cap rejected", rejectPool({ ...pool, tvl: 10_000_000 }, MINT, config.screening) !== null);
}

// ─── Coordination + rules ────────────────────────────────────────────────────
console.log("\n[7] withWalletLock — exits jump the queue, never concurrent");
{
  const order = [];
  const job = (label, ms) => async () => { order.push(`start:${label}`); await new Promise(r => setTimeout(r, ms)); order.push(`end:${label}`); };
  const first = withWalletLock(job("deploy", 40), 0);
  const second = withWalletLock(job("close", 1), 10);
  const third = withWalletLock(job("claim", 1), 5);
  await Promise.all([first, second, third]);
  check("serialized execution", order[0] === "start:deploy" && order[1] === "end:deploy");
  check("exit priority runs before other writes", order[2] === "start:close" && order[4] === "start:claim");
}

console.log("\n[8] deterministic rules");
{
  const pos = base => ({ position: "Pos111111111111111111111111111111111111111", pair: "T/SOL", pnl_pct: 0, active_bin: 100, upper_bin: 100, minutes_out_of_range: 0, age_minutes: 90, fee_per_tvl_24h: 10, ...base });
  const mgmt = { ...config.management };
  check("stop loss closes", getDeterministicCloseRule(pos({ pnl_pct: -60 }), mgmt)?.rule === 1);
  check("take profit closes", getDeterministicCloseRule(pos({ pnl_pct: 10 }), mgmt)?.rule === 2);
  const right = { lower_bin: 31, upper_bin: 100, active_bin: 130 };
  check("OOR right: no close before the timer, however far above", getDeterministicCloseRule(pos({ ...right, minutes_out_of_range: 59 }), { ...mgmt, oorRightWaitMinutes: 60 }) === null);
  check("OOR right: closes on the timer", getDeterministicCloseRule(pos({ ...right, minutes_out_of_range: 60 }), { ...mgmt, oorRightWaitMinutes: 60 })?.rule === 4);
  check("OOR right default timer is 60 minutes", config.management.oorRightWaitMinutes === 60);
  check("OOR left is never closed by the right-side rule", getDeterministicCloseRule(pos({ lower_bin: 31, upper_bin: 100, active_bin: 20, minutes_out_of_range: 999 }), mgmt) === null);
  check("oorSide classifies left/right/in/unknown",
    oorSide({ lower_bin: 10, upper_bin: 20, active_bin: 5 }) === "left" && oorSide({ lower_bin: 10, upper_bin: 20, active_bin: 25 }) === "right"
    && oorSide({ lower_bin: 10, upper_bin: 20, active_bin: 15 }) === null && oorSide({ in_range: false }) === "unknown");
  check("OOR cooldown counts only OOR-left closes",
    isOorCloseReason("OOR left: out of range for 31m (limit: 30m)") && !isOorCloseReason("OOR right: above range for 60m")
    && !isOorCloseReason("OOR") && !isOorCloseReason("pumped far above range") && !isOorCloseReason("stop loss")
    && isOorCloseReason("Out of range for 45m (limit: 30m)"));
  check("Jupiter referral fee defaults to 0", config.jupiter.referralFeeBps === 0 || process.env.JUPITER_REFERRAL_FEE_BPS != null);
  check("suspect PnL never closes on PnL rules", getDeterministicCloseRule(pos({ pnl_pct: -95, pnl_pct_suspicious: true }), mgmt) === null);

  const lo = config.strategy.minBinsBelow, hi = config.strategy.maxBinsBelow;
  const tiny = computeBinsBelow(0.01), mid = computeBinsBelow(2.5), huge = computeBinsBelow(50);
  check("bins scale with volatility and clamp", tiny === lo && mid > lo && mid < hi && huge === hi);
  let threw = false;
  try { computeBinsBelow(null); } catch { threw = true; }
  check("unknown volatility refuses to deploy", threw);
}

console.log("\n[9] scanner — wallets are support, never a gate");
{
  const now = Date.now();
  const SOL = config.tokens.SOL;
  const M1 = "MintAAAA1111111111111111111111111111111111", M2 = "MintBBBB2222222222222222222222222222222222", M3 = "MintCCCC3333333333333333333333333333333333";
  const row = (mint, address, ratio, extra = {}) => ({
    pool_address: address, pool_type: "dlmm", is_blacklisted: false, pool_price: 0.001, volatility: 0,
    tvl: 50_000, active_tvl: 40_000, volume: 10_000, fee_active_tvl_ratio: ratio, dlmm_params: { bin_step: 100 },
    token_x: { address: mint, warnings: [] }, token_y: { address: SOL, warnings: [], organic_score: 90 }, ...extra,
  });
  const pools = [row(M1, POOL_A, 0.30), row(M2, POOL_B, 0.20), row(M3, "Po03CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC", 0.10, { tvl: 5 })];
  const scan = { walletBoostWindowMin: 60, walletBoostPerWallet: 0.5, walletBoostMax: 1, deepScreenCount: 5 };
  const standalone = { minDepositSol: 0.1, walletGroups: {} };
  const base = { now, scan, standalone, screening: config.screening, isMintBlocked: () => false, isPoolBlocked: () => false };

  const noWallets = rankCandidates(pools, { ...base, events: [] });
  check("no smart wallets: candidates still rank", noWallets.ranked.length === 2 && noWallets.ranked[0].mint === M1 && noWallets.ranked[0].support === 0);
  check("threshold failures are rejected", noWallets.rejected.some(r => r.mint === M3));

  const events = [
    { mint: M2, wallet: W1, at: now - 5 * 60_000, depositSol: 1 },
    { mint: M2, wallet: W2, at: now - 10 * 60_000, depositSol: 2 },
    { mint: M2, wallet: W3, at: now - 2 * 3600_000, depositSol: 2 },   // outside window
    { mint: M2, wallet: W3, at: now - 60_000, depositSol: 0.01 },      // dust
  ];
  check("wallet support counts distinct recent meaningful deposits", walletSupport(events, M2, { windowMin: 60, minDepositSol: 0.1 }, now) === 2);
  check("wallet groups collapse to one supporter", walletSupport(events, M2, { windowMin: 60, minDepositSol: 0.1, walletGroups: { [W1]: "op", [W2]: "op" } }, now) === 1);
  const boosted = rankCandidates(pools, { ...base, events });
  check("wallet support boosts ranking (capped)", boosted.ranked[0].mint === M2 && Math.abs(boosted.ranked[0].score - 0.40) < 1e-9);
  check("boost is capped by walletBoostMax", scoreCandidate({ fee_active_tvl_ratio: 0.1 }, 10, scan) === 0.2);

  const held = rankCandidates(pools, { ...base, heldMints: new Set([M1]), attempts: { [M2]: { status: "entered" } } });
  check("held tokens and attempted mints are excluded", held.ranked.length === 0);

  const screened = [];
  const result = await scanOnce({ ...base, events: [] }, {
    discover: async () => pools,
    entryCheck: async () => ({ block: false }),
    screen: async (mint, { poolAddress }) => { screened.push(mint); return mint === M1 ? { pass: false, reason: "audit" } : { pass: true, pool: { pool_address: poolAddress, volatility: 2 } }; },
  });
  check("deep screen falls through to the next candidate", result.candidate?.mint === M2 && screened.join() === `${M1},${M2}`);
}

console.log("\n[10] entry filter — no buying into a falling token");
{
  const on = { enabled: true, maxDrop1hPct: 10, blockOnDump: true, dumpPriceDropPct: 5, dumpRedCandles: 3, dumpVolumeMult: 2 };
  const series = closes => closes.map((close, i) => ({ ts: i, open: i ? closes[i - 1] : close, close, volume: 100 }));
  const flat = series(Array(12).fill(1));
  const slide = series([1, 0.99, 0.98, 0.97, 0.96, 0.95, 0.94, 0.93, 0.92, 0.91, 0.90, 0.88]);
  const crash = series([1, 1, 1, 1, 1, 1, 1, 1, 1, 0.97, 0.93, 0.88]);
  const dumpRed = crash.map((c, i) => i >= 9 ? { ...c, volume: 500 } : c);
  const mild = series([1, 1, 1, 1, 1, 1, 1, 1, 1, 0.99, 0.97, 0.94]).map((c, i) => i >= 9 ? { ...c, volume: 500 } : c);

  check("flat market passes", assessEntry(flat, on).block === false);
  check("1h slide beyond limit blocks", assessEntry(slide, on).block === true && /1h/.test(assessEntry(slide, on).reason));
  check("fast 15m dump blocks even without volume", assessEntry(crash, { ...on, maxDrop1hPct: 50 }).block === true);
  check("15m drop + heavy red candles blocks", assessEntry(mild, { ...on, maxDrop1hPct: 50 }).block === true && assessEntry(mild, { ...on, maxDrop1hPct: 50 }).red_candles);
  check("blockOnDump off ignores the 15m dump", assessEntry(dumpRed, { ...on, maxDrop1hPct: 50, blockOnDump: false }).block === false);
  check("disabled filter never blocks", assessEntry(slide, { ...on, enabled: false }).block === false);
  check("missing candles fail open", assessEntry(null, on).block === false && assessEntry(flat.slice(0, 2), on).block === false);
  check("1h change computed from candles", priceChangeFromCandles(slide, 60) === -12);
  check("OHLCV array/object shapes normalize", normalizeCandles({ data: [[2, 1, 0, 0, 1.1, 5], [1, 1, 0, 0, 1, 5]] })[0].ts === 1
    && normalizeCandles([{ timestamp: 1, o: 1, c: 2, v: 3 }])[0].close === 2);
  const threw = await checkEntry("pool", { cfg: on, getCandles: async () => { throw new Error("down"); } });
  check("candle fetch failure fails open", threw.block === false);

  const SOL = config.tokens.SOL;
  const row = (mint, address, ratio) => ({
    pool_address: address, pool_type: "dlmm", is_blacklisted: false, pool_price: 0.001, volatility: 0,
    tvl: 50_000, active_tvl: 40_000, volume: 10_000, fee_active_tvl_ratio: ratio, dlmm_params: { bin_step: 100 },
    token_x: { address: mint, warnings: [] }, token_y: { address: SOL, warnings: [], organic_score: 90 },
  });
  const A = "MintDDDD4444444444444444444444444444444444", B = "MintEEEE5555555555555555555555555555555555";
  const res = await scanOnce({ now: Date.now(), screening: config.screening, isMintBlocked: () => false, isPoolBlocked: () => false,
    scan: { walletBoostWindowMin: 60, walletBoostPerWallet: 0.25, walletBoostMax: 1 }, standalone: { minDepositSol: 0.1, walletGroups: {} } }, {
    discover: async () => [row(A, POOL_A, 0.5), row(B, POOL_B, 0.2)],
    screen: async (mint, { poolAddress }) => ({ pass: true, pool: { pool_address: poolAddress, volatility: 2 } }),
    entryCheck: async pool => pool === POOL_A ? { block: true, reason: "entry filter: dump" } : { block: false },
  });
  check("scanner skips a dumping pool and takes the next", res.candidate?.mint === B && res.rejected.some(r => r.reason === "entry filter: dump"));
}

console.log("\n[11] rebound filter + token age in discovery");
{
  const H = 3_600_000, now = Date.UTC(2026, 5, 1);
  const cfg = { enabled: true, lookbackHours: 168, minHistoryHours: 72, dipPct: 15, recoverPct: 50, recoverHours: 12,
    minDips: 2, minRecoveryRate: 0.6, rejectBreakdown: true, failOpen: false, boost: 0.25 };
  // Hourly closes, newest last; ts in seconds like the API may return.
  const mk = closes => closes.map((close, i) => ({ ts: Math.floor((now - (closes.length - 1 - i) * H) / 1000), open: close, close }));
  const flat = n => Array(n).fill(1);
  // Two 20% dips that bounce back within a few hours, then calm.
  const resilient = mk([...flat(40), 0.9, 0.8, 0.85, 0.95, 1, ...flat(40), 0.9, 0.8, 0.9, 1, ...flat(40)]);
  const a = assessRebound(resilient, cfg, now);
  check("resilient token passes with 2/2 recovered", !a.block && a.dips === 2 && a.recovered === 2 && a.recovery_rate === 1);
  // Two dips that never come back (step-downs that hold) → fails the recovery rate.
  const bleed = mk([...flat(30), ...Array(30).fill(0.8), ...Array(30).fill(0.64), ...Array(10).fill(0.65)]);
  const b = assessRebound(bleed, cfg, now);
  check("bleeding token is blocked on recovery rate", b.block && b.recovered === 0 && /recovered/.test(b.reason));
  // Resilient history but the latest candle is a fresh window low → breakdown.
  const breaking = mk([...flat(40), 0.9, 0.8, 0.85, 0.95, 1, ...flat(40), 0.9, 0.8, 0.9, 1, ...flat(40), 0.7]);
  check("new window low is rejected as a downtrend", assessRebound(breaking, cfg, now).block && /new .*low/.test(assessRebound(breaking, cfg, now).reason));
  check("breakdown check can be turned off", !assessRebound(breaking, { ...cfg, rejectBreakdown: false }, now).reason?.includes("low"));
  // Too little history.
  check("short history is fail-closed", assessRebound(mk(flat(24)), cfg, now).block && /history/.test(assessRebound(mk(flat(24)), cfg, now).reason));
  check("failOpen lets short history through", !assessRebound(mk(flat(24)), { ...cfg, failOpen: true }, now).block);
  check("no candles is fail-closed", assessRebound(null, cfg, now).block);
  check("disabled filter never blocks", !assessRebound(null, { ...cfg, enabled: false }, now).block);
  check("one dip is not enough proof", assessRebound(mk([...flat(60), 0.8, 1, ...flat(60)]), cfg, now).block);
  // An undecided dip (still inside its recovery window) is neither proof nor disproof.
  const pend = analyzeDips(mk([...flat(80), 0.8, 0.78]), cfg, now);
  check("dip inside its recovery window stays pending", pend.pending && pend.dips.length === 0);

  const age = discoveryFilters({ ...config.screening, minTokenAgeHours: 72, maxTokenAgeHours: null }, now);
  check("min token age goes into the discovery query", age.includes(`base_token_created_at<=${now - 72 * H}`) && !age.includes("base_token_created_at>="));

  // Scanner: rebound gate rejects, and the boost picks the more resilient pass.
  const SOL = config.tokens.SOL;
  const row = (mint, address, ratio) => ({
    pool_address: address, pool_type: "dlmm", is_blacklisted: false, pool_price: 0.001, volatility: 0,
    tvl: 50_000, active_tvl: 40_000, volume: 1e9, fee_active_tvl_ratio: ratio, dlmm_params: { bin_step: 100 },
    token_x: { address: mint, warnings: [] }, token_y: { address: SOL, warnings: [], organic_score: 99 },
  });
  const X = "MintXXXX1111111111111111111111111111111111", Y = "MintYYYY2222222222222222222222222222222222", Z = "MintZZZZ3333333333333333333333333333333333";
  const PZ = "Po03ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ";
  const res = await scanOnce({ now: Date.now(), screening: { ...config.screening, maxTvl: null, minFeeActiveTvlRatio: 0 }, isMintBlocked: () => false, isPoolBlocked: () => false,
    scan: { walletBoostWindowMin: 60, walletBoostPerWallet: 0.25, walletBoostMax: 1 }, standalone: { minDepositSol: 0.1, walletGroups: {} } }, {
    discover: async () => [row(X, POOL_A, 1.0), row(Y, POOL_B, 0.9), row(Z, PZ, 0.85)],
    screen: async (mint, { poolAddress }) => ({ pass: true, pool: { pool_address: poolAddress, volatility: 2 } }),
    entryCheck: async () => ({ block: false }),
    reboundCheck: async pool => pool === POOL_A ? { block: true, reason: "rebound filter: bleed" }
      : { block: false, recovery_rate: pool === PZ ? 1 : 0.6 },
    rebound: { enabled: true, boost: 0.25 },
  });
  check("rebound gate rejects a non-recovering pool", res.rejected.some(r => r.reason === "rebound filter: bleed"));
  check("rebound boost picks the more resilient pass", res.candidate?.mint === Z && res.candidate.recovery_rate === 1);
}

console.log("\n[12] paper trading — virtual balance, model, exits, ledger");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paper-"));
  const book = new PaperBook(path.join(dir, "paper.json"), { balanceSol: 2, swapCostPct: 0.5 });
  const T = Date.UTC(2026, 0, 1);
  const mgmt = { stopLossPct: -20, takeProfitPct: null, trailingTakeProfit: true, trailingTriggerPct: 3, trailingDropPct: 1.5,
    outOfRangeWaitMinutes: 30, oorRightWaitMinutes: 60, minFeePerTvl24h: 5, minAgeBeforeYieldCheck: 60 };
  check("new ledger starts at paperBalanceSol", book.balance() === 2);
  const pos = book.open({ mint: "MintPaper1111", pool: "PoolP", pair: "P/SOL", amount_sol: 0.8, entry_price: 1, bin_step: 100, bins_below: 69, now: T });
  check("open deducts the virtual balance", book.balance() === 1.2 && book.openPositions().length === 1);
  let threw = false; try { book.open({ mint: "MintBig", pool: "PoolB", amount_sol: 5, entry_price: 1, bin_step: 100, bins_below: 69 }); } catch { threw = true; }
  check("cannot open more than the free paper balance", threw);
  check("value at entry = deposit; above range keeps SOL", Math.abs(valueAt(pos, 1).value - 0.8) < 1e-9 && valueAt(pos, 1.5).tokens === 0);
  check("range sides", sideAt(pos, 1.02) === "right" && sideAt(pos, 0.4) === "left" && sideAt(pos, 0.9) === null);

  const p = { ...pos };
  markPosition(p, { price: 0.95, feePctPerDay: 24, now: T + 60 * 60_000, mgmt, feeMult: 1 });
  check("fees accrue in range (capped gap)", p.fees_sol > 0 && p.fees_sol < 0.8 * 0.24 * (10 / 1440) + 1e-9);
  check("in range → no exit", evaluateExit(p, mgmt, T + 61 * 60_000) === null);
  markPosition(p, { price: 0.45, feePctPerDay: 24, now: T + 62 * 60_000, mgmt, feeMult: 1 });
  check("OOR left waits for its timer", p.oor_side === "left" && !/OOR left/.test(evaluateExit({ ...p, pnl_pct: -5 }, mgmt, T + 70 * 60_000) ?? ""));
  check("OOR left closes after outOfRangeWaitMinutes", /OOR left/.test(evaluateExit({ ...p, pnl_pct: -5 }, mgmt, T + 93 * 60_000) ?? ""));
  check("stop loss uses the same threshold", /stop loss/.test(evaluateExit({ ...p, pnl_pct: -25 }, mgmt, T + 63 * 60_000) ?? ""));
  check("trailing TP after peak and drop", /trailing/.test(evaluateExit({ ...p, oor_side: null, trailing_active: true, peak_pnl_pct: 5, pnl_pct: 3 }, mgmt, T) ?? ""));
  check("OOR right is timer-only", evaluateExit({ ...p, oor_side: "right", pnl_pct: 0, oor_since: T }, mgmt, T + 59 * 60_000) === null
    && /OOR right/.test(evaluateExit({ ...p, oor_side: "right", pnl_pct: 0, oor_since: T }, mgmt, T + 60 * 60_000) ?? ""));
  check("low yield only after min age, unknown yield never closes",
    /low yield/.test(evaluateExit({ ...p, oor_side: null, pnl_pct: 0, fee_per_tvl_24h: 1 }, mgmt, T + 61 * 60_000) ?? "")
    && evaluateExit({ ...p, oor_side: null, pnl_pct: 0, fee_per_tvl_24h: 1 }, mgmt, T + 30 * 60_000) === null
    && evaluateExit({ ...p, oor_side: null, pnl_pct: 0, fee_per_tvl_24h: null }, mgmt, T + 600 * 60_000) === null);

  book.update([p]);
  const t = book.close(p.id, "OOR left (31m)", { now: T + 93 * 60_000 });
  check("close realizes value with swap cost and frees the balance", t && t.pnl_sol < 0 && book.balance() > 1.2 && book.openPositions().length === 0);
  const s = summarizePaper(book.load(), T + 100 * 60_000);
  check("report counts trades and reasons", s.closed_trades === 1 && s.wins === 0 && s.by_reason["OOR left"]?.trades === 1 && s.equity_sol === book.balance());
  check("reset restores the starting balance", book.reset().balance === 2 && book.load().closed.length === 0);
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log("\n[13] RPC health — roles, probes, lag, no URL leaks");
{
  const KEY = "secretkey123";
  const cfg = { standalone: { monitorRpcUrl: `https://a.example/?api-key=${KEY}`, balanceRpcUrl: `https://a.example/?api-key=${KEY}`, fallbackRpcUrl: "https://b.example", monitorWsUrl: `wss://a.example/?api-key=${KEY}` }, pnl: { rpcUrl: "https://c.example" } };
  const env = { RPC_URL: `https://a.example/?api-key=${KEY}` };
  const eps = rpcEndpoints(cfg, env);
  check("same URL merges roles; distinct URLs listed once", eps.length === 3 && eps[0].roles.join() === "default,monitor,balance");
  const slots = { "a.example": 1000, "b.example": 900, "c.example": null };
  const fakeFetch = async (url, opts) => {
    const host = new URL(url).host;
    if (host === "c.example") throw Object.assign(new Error(`connect failed ${url}`), { name: "TypeError" });
    if (!opts?.method) return { ok: host !== "bad.example", status: 503, json: async () => ({}) };
    const { method } = JSON.parse(opts.body);
    return { ok: true, json: async () => ({ result: method === "getSlot" ? slots[host] : "ok" }) };
  };
  const p = await probeRpc("https://a.example", { fetch: fakeFetch });
  check("probe reads slot, latency and health", p.ok && p.slot === 1000 && p.latency_ms >= 0 && p.health === "ok");
  const rep = await rpcHealthReport({ cfg, env, fetch: fakeFetch, apis: [{ name: "Meteora", url: "https://m.example/x" }, { name: "Bad", url: "https://bad.example/x" }] });
  const byHost = Object.fromEntries(rep.endpoints.map(e => [e.host, e]));
  check("lagging endpoint flagged", byHost["b.example"].slot_behind === 100 && byHost["b.example"].status === "⚠️" && byHost["a.example"].status === "✅");
  check("down endpoint reported without throwing", byHost["c.example"].ok === false && byHost["c.example"].status === "❌");
  check("data API status", rep.apis[0].ok && rep.apis[1].error === "HTTP 503");
  const text = formatRpcHealth(rep, { lastLagMs: 1200, transactions: 5, errors: 0 });
  check("report never contains URLs or API keys", !text.includes(KEY) && !JSON.stringify(rep).includes(KEY) && !text.includes("https://"));
}

console.log("\n[14] /candidate and /position views");
{
  const SOLM = config.tokens.SOL;
  const row = (mint, pool, ratio) => ({
    pool_address: pool, pool_type: "dlmm", is_blacklisted: false, volatility: 2, pool_price: 1,
    tvl: 50_000, active_tvl: 40_000, volume: 1e9, fee_active_tvl_ratio: ratio, dlmm_params: { bin_step: 100 },
    token_x: { address: mint, symbol: mint.slice(4, 8), warnings: [] }, token_y: { address: SOLM, warnings: [], organic_score: 99 },
  });
  const A = "MintAAAA1111111111111111111111111111111111", B = "MintBBBB2222222222222222222222222222222222", C = "MintCCCC3333333333333333333333333333333333", D = "MintDDDD4444444444444444444444444444444444";
  const PA = "PoolAAAA111111111111111111111111111111111111", PB = "PoolBBBB222222222222222222222222222222222222", PC = "PoolCCCC333333333333333333333333333333333333", PD = "PoolDDDD444444444444444444444444444444444444";
  const ctx = { now: Date.now(), screening: { ...config.screening, maxTvl: null, minFeeActiveTvlRatio: 0 }, isMintBlocked: () => false, isPoolBlocked: () => false,
    scan: { walletBoostWindowMin: 60, walletBoostPerWallet: 0.25, walletBoostMax: 1 }, standalone: { minDepositSol: 0.1, walletGroups: {} } };
  const token = { symbol: "TOK", mcap: 2_500_000, holderCount: 4200, organicScore: 81, audit: { topHoldersPercentage: 22.5 }, createdAt: new Date(Date.now() - 100 * 3600_000).toISOString() };
  const res = await scanOnce(ctx, {
    discover: async () => [row(A, PA, 1.0), row(B, PB, 0.9), row(C, PC, 0.75), row(D, PD, 0.7)],
    screen: async (mint, { poolAddress }) => mint === A ? { pass: false, reason: "Insufficient holders" } : ({ pass: true, token, pool: { pool_address: poolAddress, volatility: 2 } }),
    entryCheck: async pool => pool === PB ? { block: true, reason: "entry filter: 1h drop -12%" } : { block: false },
    reboundCheck: async pool => ({ block: false, recovery_rate: pool === PD ? 1 : 0.5 }),
    rebound: { enabled: true, boost: 0.25 },
  });
  const st = Object.fromEntries(res.evaluated.map(e => [e.mint, e]));
  check("evaluated records the stage each candidate stopped at", st[A].stage === "screen" && st[B].stage === "entry filter" && st[C].stage === "passed" && st[D].stage === "selected");
  check("runner-up explains it lost on score", /lower score/.test(st[C].reason) && res.candidate.mint === D && !("row" in res.candidate));
  check("metrics come from pool row and token record", st[D].metrics.mcap === 2_500_000 && st[D].metrics.holders === 4200 && st[D].metrics.age_h === 100 && st[D].metrics.fee_active_tvl_ratio === 0.7);
  const pre = prefilterCounts([{ pool: "x1", reason: "TVL outside limits or unknown" }, { pool: "x2", reason: "TVL outside limits or unknown" }, { pool: PA, reason: "Insufficient holders" }], res.evaluated);
  check("pre-filter counts exclude deep-screened pools", pre["TVL outside limits or unknown"] === 2 && !pre["Insufficient holders"]);
  const text = formatCandidates({ at: Date.now(), considered: 4, ranked: 4, deepScreened: 10, evaluated: res.evaluated, prefilter: pre, selectedOutcome: "price moved 4.1% since screening" }, { at: Date.now(), reason: "portfolio full (2/2)" });
  check("candidate view shows why not entered", text.includes("Insufficient holders") && text.includes("entry filter: 1h drop") && text.includes("price moved 4.1%") && text.includes("portfolio full"));
  check("candidate view without a scan", /No completed scan/.test(formatCandidates(null)));

  const now = Date.now();
  const prow = paperPositionRows([{ pair: "TOK/SOL", pool: PA, mint: A, amount_sol: 0.8, value_sol: 0.76, fees_sol: 0.012, pnl_pct: -3.5, oor_side: "left", oor_since: now - 12 * 60_000, fee_per_tvl_24h: 9.6, opened_at: now - 90 * 60_000, last_mark_at: now - 30_000 }], now)[0];
  check("paper row: entry, PnL SOL, OOR L minutes, yield", prow.entry_sol === 0.8 && prow.pnl_sol === -0.028 && prow.status === "🔴 OOR L 12m" && prow.fee_pct === 1.5 && prow.yield_24h === 9.6);
  const lrows = livePositionRows([
    { position: "Pos1", pool: PA, pair: "TOK/SOL", pnl_pct: 4, active_bin: 120, lower_bin: 50, upper_bin: 100, in_range: false, minutes_out_of_range: 7, collected_fees_usd: 1, unclaimed_fees_usd: 2.5, fee_per_tvl_24h: 12 },
    { position: "Pos2", pool: PB, pair: "B/SOL", pnl_pct: null, active_bin: 80, lower_bin: 50, upper_bin: 100, in_range: true },
  ], id => (id === "Pos1" ? { amount_sol: 1 } : null));
  check("live row: PnL SOL from entry × %, OOR R, fees in USD", lrows[0].pnl_sol === 0.04 && lrows[0].status === "🟠 OOR R 7m" && lrows[0].fees === "$3.5");
  check("live row: unknown entry/PnL shown as unknown, in range", lrows[1].entry_sol === null && lrows[1].pnl_sol === null && lrows[1].status === "🟢 In range");
  const ptext = formatPositions([prow], { mode: "paper", summary: { equity_sol: 1.98, equity_change_pct: -1, balance_free: 1.2, closed_trades: 3, win_rate_pct: 66.67 } });
  check("position view text", ptext.includes("-0.0280 SOL") && ptext.includes("(-3.5%)") && ptext.includes("OOR L") && ptext.includes("fee/TVL 24h 9.6%") && ptext.includes("paper"));
  check("unreadable positions are not shown as empty", /not treated as empty/.test(formatPositions([], { error: "timeout" })));
}

console.log(failed === 0 ? "\nALL TESTS PASSED" : `\n${failed} TEST(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
