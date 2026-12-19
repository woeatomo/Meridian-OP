/**
 * Meridian-OP unit tests: dump detector, Emergency SL, reshape decisions/plan,
 * PnL lineage, swap guard. Pure functions only — no network, no wallet, no state writes.
 * Run: node test/test-op.js
 */

import fs from "fs";
import os from "os";
import path from "path";
import { config } from "../config.js";
import { getDeterministicCloseRule } from "../exit-rules.js";
import { recordTick, movementStats, assessDump, redCandleSignal, normalizeCandles, binMovePct, forgetPosition } from "../modules/dump-detector.js";
import { decideReshape, planReshapeRange, nextPnlFactor, confirmReshape, reshapeInputFromPosition } from "../modules/reshape-manager.js";
import { chainPnlPct, oorSide } from "../modules/position-annotate.js";
import { parseOrderPriceImpactPct } from "../tools/wallet.js";
import { swapGuard } from "../modules/swap-guard.js";

let failed = 0;
function check(name, cond, detail = "") {
  const ok = !!cond;
  if (!ok) failed++;
  console.log(`${ok ? "  ✓" : "  ✗"} ${name}${!ok && detail ? ` — ${detail}` : ""}`);
}

const cfg = { ...config.management };
const MIN = 60_000;
const T0 = 1_800_000_000_000;

console.log("\n[1] dump detector — movement from tick history");
{
  // Fast dump: 12 bins down in 6 minutes on bin step 100 (~-11%).
  const P = "PosFastDump";
  for (let i = 0; i <= 12; i++) recordTick(P, { active_bin: 1000 - i, pnl_pct: -i }, T0 + i * 30_000);
  const now = T0 + 12 * 30_000;
  const s = movementStats(P, { binStep: 100, cfg, now });
  check("bins_down_10m counts drop inside window", s.bins_down_10m === 12, JSON.stringify(s));
  check("price change from bin step", s.price_change_15m_pct < -10 && s.price_change_15m_pct > -12, String(s.price_change_15m_pct));
  const d = await assessDump(P, { binStep: 100, cfg, now });
  check("fast dump confirmed (price + bins)", d.dump_confirmed && d.signals.price && d.signals.bins, JSON.stringify(d.signals));
  forgetPosition(P);
}
{
  // Slow bleed: 6 bins over 30 minutes — never a dump.
  const P = "PosSlow";
  for (let i = 0; i <= 30; i++) recordTick(P, { active_bin: 1000 - Math.floor(i / 5), pnl_pct: -i / 10 }, T0 + i * MIN);
  const d = await assessDump(P, { binStep: 100, cfg, now: T0 + 30 * MIN });
  check("slow drop is not a dump", !d.dump_confirmed && !d.signals.bins, JSON.stringify(d));
  forgetPosition(P);
}
{
  // One signal only (bins) → candles consulted; red candles + volume → confirmed.
  const P = "PosOneSignal";
  for (let i = 0; i <= 10; i++) recordTick(P, { active_bin: 1000 - i, pnl_pct: 0 }, T0 + i * 30_000);
  const now = T0 + 10 * 30_000;
  let asked = 0;
  const redCandles = [...Array(10)].map((_, i) => ({ open: 10, close: 10.1, volume: 100, ts: i }))
    .concat([{ open: 10, close: 9, volume: 400, ts: 11 }, { open: 9, close: 8, volume: 400, ts: 12 }, { open: 8, close: 7, volume: 400, ts: 13 }]);
  const d = await assessDump(P, { pool: "Pool", binStep: 1, cfg, now, getCandles: async () => { asked++; return redCandles; } });
  check("bins-only + red candles w/ volume → confirmed", d.dump_confirmed && d.signals.bins && d.signals.candles && asked === 1, JSON.stringify(d.signals));
  const d2 = await assessDump(P, { pool: "Pool", binStep: 1, cfg, now, getCandles: async () => null });
  check("candle fetch failure → not confirmed (conservative)", !d2.dump_confirmed, JSON.stringify(d2.signals));
  forgetPosition(P);
}
{
  const P = "PosNoHistory";
  recordTick(P, { active_bin: 900, pnl_pct: -20 }, T0);
  const d = await assessDump(P, { binStep: 100, cfg, now: T0 });
  check("single tick never confirms a dump", !d.dump_confirmed);
  forgetPosition(P);
}
check("binMovePct sign/size", Math.abs(binMovePct(100, 90, 100) - ((1.01 ** -10 - 1) * 100)) < 1e-9);
check("red candles need volume spike", !redCandleSignal([{ open: 1, close: 1.1, volume: 100 }, { open: 1, close: 0.9, volume: 100 }, { open: 1, close: 0.9, volume: 100 }, { open: 1, close: 0.9, volume: 100 }]));
check("normalizeCandles handles {data:[...]} + arrays", normalizeCandles({ data: [[2, 1, 0, 0, 2, 5], [1, 1, 0, 0, 0.5, 7]] }).map(c => c.ts).join(",") === "1,2");

console.log("\n[2] Emergency SL (exit-rules Rule 0)");
{
  const pos = base => ({ position: "PosRule0", pair: "T/SOL", pnl_pct: 0, active_bin: 100, upper_bin: 120, lower_bin: 60, minutes_out_of_range: 0, age_minutes: 90, fee_per_tvl_24h: 10, ...base });
  check("-11% + dump confirmed → Rule 0", getDeterministicCloseRule(pos({ pnl_pct: -11, dump_confirmed: true }), cfg)?.rule === 0);
  check("-11% without dump → hold (no rule)", getDeterministicCloseRule(pos({ pnl_pct: -11 }), cfg) === null);
  check("-16% without dump → normal SL Rule 1", getDeterministicCloseRule(pos({ pnl_pct: -16 }), cfg)?.rule === 1);
  check("suspect PnL blocks Rule 0", getDeterministicCloseRule(pos({ pnl_pct: -11, dump_confirmed: true, pnl_pct_suspicious: true }), cfg) === null);
  check("OOR right with PnL < 0 → hold", getDeterministicCloseRule(pos({ active_bin: 125, pnl_pct: -2, minutes_out_of_range: 60 }), cfg) === null);
  check("OOR right with PnL >= 0 far above → close", getDeterministicCloseRule(pos({ active_bin: 135, pnl_pct: 1 }), cfg)?.rule === 3);
}

console.log("\n[3] reshape decisions");
{
  check("default reshapeBins = 10", config.management.reshapeBins === 10);
  const rcfg = { ...cfg, reshapeEnabled: true, reshapeBins: 5 }; // scenarios below are written for a 5-bin step
  const base = {
    enabled: true, inRange: true, oorSide: null, activeBin: 94, anchorBin: 100, lowBin10m: 94, binsDown10m: 3,
    dumpConfirmed: false, pnlPct: -4, pnlSuspicious: false, reshapesDone: 0, minutesSinceLastReshape: null,
    feesEarnedUsd: 5, hasExitSignal: false,
  };
  check("slow 6-bin drop, economical → RESHAPE", decideReshape(base, rcfg).action === "RESHAPE", decideReshape(base, rcfg).reason);
  check("disabled → HOLD", decideReshape({ ...base, enabled: false }, rcfg).action === "HOLD");
  check("dump confirmed → HOLD (exit rules decide)", /dump/.test(decideReshape({ ...base, dumpConfirmed: true }, rcfg).reason));
  check("PnL -10 without dump is NOT an emergency exit", decideReshape({ ...base, pnlPct: -10 }, rcfg).action === "RESHAPE");
  check("too close to SL → HOLD", decideReshape({ ...base, pnlPct: -13 }, rcfg).action === "HOLD");
  check("fast drop (>= dumpBinDrop / 10m) → HOLD", /fast drop/.test(decideReshape({ ...base, binsDown10m: 8 }, rcfg).reason));
  check("rebound above 10m low → HOLD", /rebound/.test(decideReshape({ ...base, activeBin: 97, lowBin10m: 94, anchorBin: 103 }, rcfg).reason));
  check("< reshapeBins → HOLD", decideReshape({ ...base, activeBin: 97, lowBin10m: 97 }, rcfg).action === "HOLD");
  check("OOR left → HOLD", decideReshape({ ...base, inRange: false, oorSide: "left" }, rcfg).action === "HOLD");
  check("cooldown → HOLD", /cooldown/.test(decideReshape({ ...base, minutesSinceLastReshape: 10 }, rcfg).reason));
  check("max reshapes → HOLD", /max reshapes/.test(decideReshape({ ...base, reshapesDone: 3 }, rcfg).reason));
  check("fees < 2x cost → HOLD", /economical/.test(decideReshape({ ...base, feesEarnedUsd: 0.1 }, rcfg).reason));
  check("exit pending → HOLD", decideReshape({ ...base, hasExitSignal: true }, rcfg).action === "HOLD");

  // Hysteresis: must hold for reshapeConfirmMinutes.
  const P = "PosConfirm";
  check("confirm: first sighting does not fire", confirmReshape(P, true, rcfg, T0) === false);
  check("confirm: before window does not fire", confirmReshape(P, true, rcfg, T0 + 60_000) === false);
  check("confirm: after window fires", confirmReshape(P, true, rcfg, T0 + 2 * MIN) === true);
  confirmReshape(P, true, rcfg, T0);
  confirmReshape(P, false, rcfg, T0 + MIN); // condition broke → reset
  check("confirm: reset when condition breaks", confirmReshape(P, true, rcfg, T0 + 2 * MIN) === false);

  // Input builder uses lineage anchor after a reshape.
  const tracked = { active_bin_at_deploy: 100, bin_range: { max: 100 }, lineage: { last_reshape_bin: 94, reshape_count: 1, last_reshape_at: new Date(T0).toISOString() } };
  const inp = reshapeInputFromPosition({ in_range: true, active_bin: 90, pnl_pct: -3, collected_fees_true_usd: 2 }, tracked, rcfg, { now: T0 + 60 * MIN });
  check("anchor = last reshape bin; cooldown minutes from lineage", inp.anchorBin === 94 && inp.reshapesDone === 1 && Math.round(inp.minutesSinceLastReshape) === 60);
}

console.log("\n[4] reshape range plan + PnL lineage");
{
  const cfg = { ...config.management, reshapeBins: 5 }; // plan scenarios use a 5-bin step
  const p = planReshapeRange({ activeBin: 94, anchorTop: 100, binsBelow: 50, hasX: true, hasY: true, cfg });
  check("token above up to anchor, SOL below", p.maxBinId === 100 && p.minBinId === 44 && p.bins_above === 6 && p.bins_below === 50, JSON.stringify(p));
  const p2 = planReshapeRange({ activeBin: 98, anchorTop: 100, binsBelow: 50, hasX: true, hasY: true, cfg });
  check("token side at least reshapeBins wide", p2.bins_above === cfg.reshapeBins);
  const p3 = planReshapeRange({ activeBin: 94, anchorTop: 100, binsBelow: 50, hasX: false, hasY: true, cfg });
  check("no token → single-sided SOL ending at active", p3.maxBinId === 94 && p3.bins_above === 0);
  const p4 = planReshapeRange({ activeBin: 0, anchorTop: 500, binsBelow: 10, hasX: true, hasY: true, cfg });
  check("token side capped at reshapeMaxBinsAbove", p4.bins_above === cfg.reshapeMaxBinsAbove);

  check("chain: -5% then -5% = -9.75%", chainPnlPct(-5, nextPnlFactor(1, -5)) === -9.75);
  check("chain: no lineage keeps raw", chainPnlPct(-3, 1) === -3 && chainPnlPct(null, 0.9) === null);
  check("factor compounds across reshapes", Math.abs(nextPnlFactor(0.95, chainPnlPct(-5, 0.95)) - 0.95 * 0.95) < 1e-9);
  check("oorSide", oorSide({ active_bin: 5, lower_bin: 10, upper_bin: 20 }) === "left" && oorSide({ active_bin: 25, lower_bin: 10, upper_bin: 20 }) === "right" && oorSide({ active_bin: 15, lower_bin: 10, upper_bin: 20 }) === null);
}

console.log("\n[5] swap guard");
{
  check("Ultra priceImpact (percent)", parseOrderPriceImpactPct({ priceImpact: -4.2 }) === 4.2);
  check("v6 priceImpactPct (fraction)", Math.abs(parseOrderPriceImpactPct({ priceImpactPct: "0.012" }) - 1.2) < 1e-9);
  check("unknown impact → null", parseOrderPriceImpactPct({}) === null);
  check("guard blocks above max", swapGuard({ priceImpactPct: 4, maxPriceImpactPct: 3 }).allow === false);
  check("guard allows unknown impact (never strands exits)", swapGuard({ priceImpactPct: null, maxPriceImpactPct: 3 }).allow === true);
}

console.log("\n[6] portfolio guard (daily loss + kill switch)");
{
  const { portfolioGuard } = await import("../modules/portfolio-guard.js");
  const { computeEquity, tradingDay } = await import("../modules/portfolio-runner.js");
  const g = (x) => portfolioGuard({ dayStartEquity: 10, peakEquity: 10, now: T0, ...x }, cfg);
  check("flat → allow", g({ equity: 10 }).allowDeploy === true);
  check("-5% day → block deploys, no kill", g({ equity: 9.5, peakEquity: 9.6 }).tripped === "daily_loss" && !g({ equity: 9.5, peakEquity: 9.6 }).killSwitch);
  check("-10% from peak → kill switch", g({ equity: 9, peakEquity: 10, dayStartEquity: 9.2 }).killSwitch === true);
  check("kill already active → no deploy, no second kill", (() => { const d = g({ equity: 9, killSwitchUntil: T0 + 1000 }); return !d.allowDeploy && !d.killSwitch; })());
  check("incomplete data → block deploys, NEVER kill", (() => { const d = portfolioGuard({ equity: null, dayStartEquity: 10 }, cfg); return !d.allowDeploy && !d.killSwitch; })());

  const bal = { sol: 2, sol_price: 100, tokens: [{ mint: "A", usd: 50 }, { mint: "Dust", usd: null }] };
  const eq = computeEquity(bal, [{ position: "p", total_value_true_usd: 150, unclaimed_fees_true_usd: 10 }], "sol");
  check("equity in SOL = (wallet + positions + fees) / SOL price; unpriced dust ignored", Math.abs(eq.equity - 4.1) < 1e-9, JSON.stringify(eq));
  check("equity in USD", computeEquity(bal, [], "usd").equity === 250);
  check("missing position value → error (no false loss)", !!computeEquity(bal, [{ position: "p" }], "sol").error);
  check("missing SOL price → error", !!computeEquity({ sol: 1, tokens: [] }, [], "sol").error);
  check("trading day uses WIB offset", tradingDay(Date.UTC(2026, 10, 22, 18, 0), 7) === "2026-11-23" && tradingDay(Date.UTC(2026, 10, 22, 16, 0), 7) === "2026-11-22");

  const { reconcileWithTracked, killSwitchMode } = await import("../modules/portfolio-runner.js");
  const now = T0;
  const tracked = [
    { position: "New", closed: false, deployed_at: new Date(now - 60_000).toISOString() },        // just opened
    { position: "Old", closed: false, deployed_at: new Date(now - 3600_000).toISOString() },      // gone > grace: not "in flight"
    { position: "Shut", closed: true, deployed_at: new Date(now - 7200_000).toISOString() },      // closed, API still lists it
    { position: "Live", closed: false, deployed_at: new Date(now - 7200_000).toISOString() },
  ];
  const r = reconcileWithTracked([{ position: "Live" }, { position: "Shut" }], tracked, now, cfg);
  check("just-opened position missing from Meteora → notIndexed (not a loss)", r.notIndexed.join() === "New");
  check("closed position still listed → excluded (no double count)", r.stale.join() === "Shut" && r.positions.map((p) => p.position).join() === "Live");
  check("kill switch defaults to log-only", killSwitchMode() === "log");

  // Position rent is a refundable deposit, not a loss.
  const { positionsRentSol } = await import("../modules/portfolio-runner.js");
  const { portfolioGuard: pg } = await import("../modules/portfolio-guard.js");
  const before = computeEquity({ sol: 1.19, sol_price: 100, tokens: [] }, [], "sol").equity;           // 1.19
  const live = [{ position: "P", total_value_true_usd: 50 }];                                             // 0.5 SOL in bins
  const noRent = computeEquity({ sol: 0.6325, sol_price: 100, tokens: [] }, live, "sol").equity;          // rent missing
  const withRent = computeEquity({ sol: 0.6325, sol_price: 100, tokens: [] }, live, "sol", { rentSol: 0.0575 }).equity;
  check("old formula: one entry reads as ~-4.8% (rent counted as loss)", Math.abs((noRent - before) / before * 100 + 4.83) < 0.05, String((noRent - before) / before * 100));
  check("rent added back → equity unchanged by the entry", Math.abs(withRent - before) < 1e-9);
  const tick = (eq) => pg({ dayStartEquity: before, equity: eq, peakEquity: before }, cfg).tripped;
  check("entry + tiny dip: old formula trips daily loss, new doesn't", tick(noRent * 0.99) === "daily_loss" && tick(withRent * 0.99) === null);
  const fakeConn = { getMultipleAccountsInfo: async (keys) => keys.map(() => ({ lamports: 57_500_000 })) };
  const pk1 = "So11111111111111111111111111111111111111112", pk2 = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  check("rent read on-chain from position accounts", Math.abs(await positionsRentSol([pk1, pk2], { connection: fakeConn }) - 0.115) < 1e-9);
  check("RPC failure → per-position fallback estimate", (await positionsRentSol([pk1, pk2], { connection: { getMultipleAccountsInfo: async () => { throw new Error("rpc"); } }, fallbackPerPosition: 0.06 })) === 0.12);
  check("no positions → no rent", (await positionsRentSol([])) === 0);

  // Daily loss basis: realized ignores open positions' unrealized PnL.
  const { realizedEquity, dailyLossBasis } = await import("../modules/portfolio-runner.js");
  check("daily loss basis defaults to realized", dailyLossBasis() === "realized");
  const eqOpen = { equity: 1.0, unit: "sol", sol_price: 100 };
  check("realized equity removes open unrealized PnL (−$20 open → +0.2 SOL back)", Math.abs(realizedEquity(eqOpen, [{ pnl_true_usd: -20 }]) - 1.2) < 1e-9);
  check("realized equity removes unrealized gains too", Math.abs(realizedEquity(eqOpen, [{ pnl_true_usd: 10 }]) - 0.9) < 1e-9);
  check("missing pnl counts as 0", realizedEquity(eqOpen, [{}]) === 1.0);
  check("USD unit", realizedEquity({ equity: 100, unit: "usd", sol_price: 100 }, [{ pnl_true_usd: -5 }]) === 105);
  check("guard uses dailyEquity for the daily rule, equity for drawdown",
    pg({ dayStartEquity: 1.2, dailyEquity: 1.2, equity: 1.0, peakEquity: 1.2 }, { ...cfg, portfolioKillSwitchPct: -50 }).tripped === null
    && pg({ dayStartEquity: 1.2, equity: 1.0, peakEquity: 1.2 }, { ...cfg, portfolioKillSwitchPct: -50 }).tripped === "daily_loss");
}

console.log("\n[7] regime gate (acute rules, fail-open)");
{
  const { regimeGate } = await import("../modules/regime-gate.js");
  const { parseCoinGeckoMarkets, parseBinance } = await import("../modules/regime-runner.js");
  check("calm market → allow", regimeGate({ solChange24hPct: -3, btcChange1hPct: -1 }, cfg).allow);
  check("SOL -10%/24h → would block", !regimeGate({ solChange24hPct: -10.5, btcChange1hPct: 0 }, cfg).allow);
  check("BTC -5%/1h → would block", !regimeGate({ solChange24hPct: 0, btcChange1hPct: -5.2 }, cfg).allow);
  check("missing data → allow (fail-open)", regimeGate({}, cfg).allow && !regimeGate({}, cfg).complete);
  check("trend rule off by default", regimeGate({ solChange24hPct: 0, btcChange1hPct: 0, solClose: 90, solEma50: 95, solEma200: 100 }, cfg).allow);
  check("trend rule when enabled", !regimeGate({ solChange24hPct: 0, btcChange1hPct: 0, solClose: 90, solEma50: 95, solEma200: 100 }, { ...cfg, regimeUseTrendRule: true }).allow);
  const cg = parseCoinGeckoMarkets([
    { id: "bitcoin", current_price: 90000, price_change_percentage_1h_in_currency: -0.4 },
    { id: "solana", current_price: 150, price_change_percentage_24h_in_currency: -2.1 },
  ]);
  check("parse CoinGecko markets", cg.btcChange1hPct === -0.4 && cg.solChange24hPct === -2.1 && cg.solPrice === 150);
  const bn = parseBinance({ priceChangePercent: "-11.2", lastPrice: "140" }, [[0, "100", 0, 0, "100"], [0, "100", 0, 0, "94"]]);
  check("parse Binance fallback", bn.solChange24hPct === -11.2 && Math.abs(bn.btcChange1hPct + 6) < 1e-9);
}

console.log("\n[8] smart wallet exit watch");
{
  const { evaluateTriggerExits, triggerStatus } = await import("../modules/wallet-exit-watch.js");
  const t = (wallet) => ({ wallet, position: `P${wallet}`, pool: "PoolX", shares: "1000" });
  const deps = (snaps, pools = {}, failSnap = new Set()) => ({
    snapshot: async (position, wallet) => { if (failSnap.has(wallet)) throw new Error("rpc"); return snaps[wallet] ?? null; },
    walletPools: async (wallet) => { if (pools[wallet] === "err") throw new Error("api"); return pools[wallet] ?? []; },
  });
  check("still holding", (await triggerStatus(t("A"), deps({ A: { shares: "900" } }), cfg)).status === "holding");
  check("removed >= 50% liquidity → exited", (await triggerStatus(t("A"), deps({ A: { shares: "400" } }), cfg)).status === "exited");
  check("position closed, same pool still open → re-positioned (holding)", (await triggerStatus(t("A"), deps({}, { A: ["PoolX"] }), cfg)).status === "holding");
  check("position closed, pool gone → exited", (await triggerStatus(t("A"), deps({}, { A: ["Other"] }), cfg)).status === "exited");
  check("RPC error → unknown (never counted)", (await triggerStatus(t("A"), deps({}, {}, new Set(["A"])), cfg)).status === "unknown");
  check("portfolio error → unknown", (await triggerStatus(t("A"), deps({}, { A: "err" }), cfg)).status === "unknown");
  const r = (status, wallet = "WalletXYZ") => ({ wallet, status, detail: status });
  check("2 of 3 exited → signal", evaluateTriggerExits([r("exited"), r("exited"), r("holding")], cfg).exitSignal);
  check("1 of 3 exited → no signal", !evaluateTriggerExits([r("exited"), r("holding"), r("holding")], cfg).exitSignal);
  check("single trigger wallet exited → signal (min capped to count)", evaluateTriggerExits([r("exited")], cfg).exitSignal);
  check("unknowns don't count", !evaluateTriggerExits([r("exited"), r("unknown"), r("unknown")], cfg).exitSignal);
  const pos = { position: "PosW", pnl_pct: 1, active_bin: 100, upper_bin: 120, lower_bin: 60, age_minutes: 90, fee_per_tvl_24h: 10, wallet_exit_signal: true, wallet_exit_reason: "smart wallets exited (2/2)" };
  check("Rule 6 closes on wallet exit", getDeterministicCloseRule(pos, cfg)?.rule === 6);
  check("walletExitAction=log → no close", getDeterministicCloseRule(pos, { ...cfg, walletExitAction: "log" }) === null);
}

console.log("\n[9] partial take profit");
{
  const { partialTp } = await import("../modules/partial-tp.js");
  const pcfg = { ...cfg, partialTpEnabled: true };
  check("disabled → hold", partialTp({ pnlPct: 8 }, cfg).action === "HOLD");
  const d1 = partialTp({ pnlPct: 5.2, state: {} }, pcfg);
  check("TP1 at +5% → 50% of original = 5000 bps", d1.stage === "tp1" && d1.bps === 5000 && d1.fraction === 0.5, JSON.stringify(d1));
  const d2 = partialTp({ pnlPct: 10.5, state: { tp1_done: true, withdrawn_fraction: 0.5 } }, pcfg);
  check("TP2 at +10% → 25% of original = 50% of remaining", d2.stage === "tp2" && d2.bps === 5000 && d2.fraction === 0.25, JSON.stringify(d2));
  const d12 = partialTp({ pnlPct: 11, state: {} }, pcfg);
  check("gap through both → one 75% withdrawal", d12.stage === "tp1+tp2" && d12.bps === 7500);
  check("both done → hold (runner on trailing)", partialTp({ pnlPct: 15, state: { tp1_done: true, tp2_done: true, withdrawn_fraction: 0.75 } }, pcfg).action === "HOLD");
  check("suspect PnL → hold", partialTp({ pnlPct: 9, pnlSuspicious: true, state: {} }, pcfg).action === "HOLD");
  const tp = { position: "PosT", pnl_pct: 6, active_bin: 100, upper_bin: 120, lower_bin: 60, age_minutes: 90, fee_per_tvl_24h: 10 };
  check("partial on: +6% no full TP close", getDeterministicCloseRule(tp, pcfg) === null);
  check("partial on: full close at partialTpFinalPct", getDeterministicCloseRule({ ...tp, pnl_pct: 21 }, pcfg)?.rule === 2);
  check("partial off: +6% full TP (unchanged)", getDeterministicCloseRule(tp, cfg)?.rule === 2);
}

console.log("\n[10] RPC failover + safe mode");
{
  const R = await import("../modules/rpc-health.js");
  R._resetRpcHealth(["https://primary.example", "https://backup.example"]);
  const up = { "https://primary.example": true, "https://backup.example": true };
  const fetchImpl = async (url) => ({ ok: true, json: async () => (up[url] ? { result: 123 } : { error: { code: -1 } }) });
  const alerts = [];
  const notify = (k) => alerts.push(k);
  let t = T0;
  const tick = (dt = 15_000) => R.checkRpcHealth({ fetchImpl, notify, now: (t += dt) });
  await tick();
  check("starts on primary", R.getActiveRpcUrl() === "https://primary.example");
  up["https://primary.example"] = false;
  await tick();
  check("1 failure → stay (no flapping)", R.getActiveRpcUrl() === "https://primary.example");
  await tick();
  check("2 failures → fail over to backup", R.getActiveRpcUrl() === "https://backup.example" && alerts.includes("RPC_FAILOVER"));
  up["https://primary.example"] = true;
  await tick(); await tick();
  check("primary healthy 2x → still on backup", R.getActiveRpcUrl() === "https://backup.example");
  await tick();
  check("primary healthy 3x → fail back", R.getActiveRpcUrl() === "https://primary.example");
  up["https://primary.example"] = false; up["https://backup.example"] = false;
  await tick(); await tick(); await tick();
  check("all down < 60s → not yet safe mode", !R.isRpcSafeMode());
  await tick(); await tick();
  check("all down >= 60s → SAFE MODE + alert", R.isRpcSafeMode() && alerts.includes("RPC_DOWN"));
  const { getDeployBlock } = await import("../modules/portfolio-runner.js");
  check("safe mode blocks deploys", /RPC safe mode/.test(getDeployBlock() || ""));
  up["https://backup.example"] = true;
  await tick();
  check("recovery leaves safe mode", !R.isRpcSafeMode() && alerts.includes("RPC_RECOVERED"));

  // Error-driven rotation from real requests (not only probes).
  R._resetRpcHealth(["https://a.example", "https://b.example", "https://c.example"]);
  const now0 = T0;
  R.reportRpcOutcome("https://a.example", false, 429, now0);
  check("429 on active → rotate immediately", R.getActiveRpcUrl() === "https://b.example");
  check("rate-limited endpoint ordered last", R.orderedRpcUrls(now0 + 1000).at(-1) === "https://a.example");
  R.reportRpcOutcome("https://b.example", false, 503, now0 + 1000);
  R.reportRpcOutcome("https://b.example", false, 0, now0 + 2000);
  check("2 errors < threshold → stay", R.getActiveRpcUrl() === "https://b.example");
  R.reportRpcOutcome("https://b.example", true, 200, now0 + 2500);
  R.reportRpcOutcome("https://b.example", false, 503, now0 + 3000);
  R.reportRpcOutcome("https://b.example", false, 503, now0 + 3500);
  check("success resets the error streak", R.getActiveRpcUrl() === "https://b.example");
  R.reportRpcOutcome("https://b.example", false, 503, now0 + 4000);
  check("3 errors in window → rotate to next healthy", R.getActiveRpcUrl() === "https://c.example");
  const st = R.rpcStatus(now0 + 5000);
  check("status shows cooldowns by name, no URLs", st.endpoints.filter((e) => e.cooling_sec > 0).length === 2 && !JSON.stringify(st).includes("https://"));

  const parsed = R.parseEndpointsFile({ endpoints: [
    { name: "helius-1", url: "https://mainnet.helius-rpc.com/?api-key=x" },
    { name: "off", url: "https://off.example", enabled: false },
    { name: "bad", url: "ftp://nope" },
    "https://plain.example",
  ] });
  check("parse rpc-endpoints.json (skip disabled / invalid, accept strings)", parsed.length === 2 && parsed[0].name === "helius-1" && parsed[1].url === "https://plain.example");
  const withEnv = R.parseEndpointsFile({ endpoints: [
    { name: "qn", url: "env:QN_URL", ws: "env:QN_WS" },
    { name: "missing", url: "env:NOT_SET" },
    { name: "badws", url: "https://x.example", ws: "https://not-ws" },
  ] }, { QN_URL: "https://qn.example/token/", QN_WS: "wss://qn.example/token/" });
  const keyed = R.parseEndpointsFile({ endpoints: [
    { name: "h1", provider: "helius", apiKey: "abc123" },
    { name: "h2", provider: "Helius", apiKey: "env:H2_KEY" },
    { name: "al", provider: "alchemy", apiKey: "alk" },
    { name: "qn", url: "https://x.quiknode.pro/{apiKey}/", ws: "wss://x.quiknode.pro/{apiKey}/", apiKey: "tok" },
    { name: "cu", url: "https://rpc.example.com/?a=1", apiKeyParam: "api-key", apiKey: "k k" },
    { name: "nokey", provider: "helius" },
    { name: "ov", provider: "helius", apiKey: "z", url: "https://custom.example/{apiKey}" },
  ] }, { H2_KEY: "fromenv" });
  const by = Object.fromEntries(keyed.map((e) => [e.name, e]));
  check("provider helius + apiKey → url + ws built", by.h1?.url === "https://mainnet.helius-rpc.com/?api-key=abc123" && by.h1?.ws === "wss://mainnet.helius-rpc.com/?api-key=abc123");
  check("apiKey from env: + provider case-insensitive", by.h2?.url === "https://mainnet.helius-rpc.com/?api-key=fromenv");
  check("alchemy preset", by.al?.url === "https://solana-mainnet.g.alchemy.com/v2/alk" && by.al?.ws === "wss://solana-mainnet.g.alchemy.com/v2/alk");
  check("{apiKey} placeholder in url + ws", by.qn?.url === "https://x.quiknode.pro/tok/" && by.qn?.ws === "wss://x.quiknode.pro/tok/");
  check("apiKeyParam appends (encoded) query param", by.cu?.url === "https://rpc.example.com/?a=1&api-key=k+k");
  check("missing apiKey → endpoint skipped", !by.nokey && keyed.length === 6);
  check("explicit url overrides preset (no preset ws)", by.ov?.url === "https://custom.example/z" && by.ov?.ws === null);
  const { heliusApiKeyFromFile } = await import("../modules/rpc-endpoints-file.js");
  check("HELIUS_API_KEY derived from first helius entry", heliusApiKeyFromFile({ endpoints: [{ provider: "alchemy", apiKey: "a" }, { provider: "helius", apiKey: "env:HK" }] }, { HK: "hk1" }) === "hk1");
  check("env: references resolve, missing env skipped, ws validated", withEnv.length === 2 && withEnv[0].url === "https://qn.example/token/" && withEnv[0].ws === "wss://qn.example/token/" && withEnv[1].ws === null);

  // Wallet monitor websocket follows the failover.
  const { WalletMonitor } = await import("../standalone/monitor.js");
  let switchFn = null;
  const opened = [], removed = [];
  const fakeHealth = { getActiveRpcUrl: () => active.url, getActiveWsUrl: () => active.ws, onRpcSwitch: (fn) => { switchFn = fn; return () => { switchFn = null; }; } };
  let active = { url: "https://a.example", ws: "wss://a.example" };
  const fakeWs = (url, ws) => { const c = { url, ws, removeOnLogsListener: async (id) => removed.push(`${url}#${id}`) }; opened.push(c); return c; };
  const mon = new WalletMonitor({ data: { wallets: {} }, save() {} }, { monitorRpcUrl: process.env.RPC_URL || "", monitorWsUrl: null, reconcileSec: 3600 }, { wallets: () => ({ wallets: [] }), wsFactory: fakeWs, rpcHealth: fakeHealth });
  mon.reconcile = async function () { this.reconciled = (this.reconciled || 0) + 1; };
  mon.running = true;
  const target = mon.wsTarget();
  mon.ws = fakeWs(target.url, target.ws);
  mon.offSwitch = fakeHealth.onRpcSwitch((info) => mon.reconnectWs(info.name));
  mon.subscriptions.set("WalletA", 7);
  active = { url: "https://b.example", ws: "wss://b.example" };
  await switchFn({ name: "b" });
  check("monitor websocket re-opened on the new endpoint", opened.at(-1).url === "https://b.example" && opened.at(-1).ws === "wss://b.example");
  check("old subscriptions removed, reconcile re-subscribes + backfills", removed.includes("https://a.example#7") && mon.subscriptions.size === 0 && mon.reconciled === 1);
  const dedicated = new WalletMonitor({ data: { wallets: {} }, save() {} }, { monitorRpcUrl: "https://dedicated.example", monitorWsUrl: "wss://dedicated.example" }, { rpcHealth: fakeHealth });
  check("dedicated MONITOR_RPC_URL keeps its own websocket", !dedicated.followsFailover() && dedicated.wsTarget().url === "https://dedicated.example");
  R._resetRpcHealth(null);
}

console.log("\n[11] dump detector history survives restart");
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const D = await import("../modules/dump-detector.js");
  const file = path.join(os.tmpdir(), `dump-history-test-${process.pid}.json`);
  try { fs.unlinkSync(file); } catch {}
  const now = Date.now();
  D.enableHistoryPersistence(file, now);
  D.recordTick("PosPersist", { active_bin: 500, pnl_pct: 0 }, now - 60_000);
  D.recordTick("PosPersist", { active_bin: 490, pnl_pct: -3 }, now - 30_000);
  D.flushHistory(now, true);
  D.forgetPosition("PosPersist");
  check("forgotten in memory", D.getHistory("PosPersist").length === 0);
  const restored = D.enableHistoryPersistence(file, now);
  check("restored ticks from file", restored >= 2 && D.getHistory("PosPersist").length === 2);
  const stale = D.enableHistoryPersistence(file, now + 2 * 3600_000);
  check("stale history (> 45m) dropped on load", stale === 0);
  fs.writeFileSync(file, "{corrupt");
  check("corrupt file → start fresh, no throw", D.enableHistoryPersistence(file, now) === 0);
  try { fs.unlinkSync(file); } catch {}
}

console.log("\n[12] walletAddress vs WALLET_PRIVATE_KEY");
{
  const { checkWalletConsistency, publicKeyFromSecret } = await import("../modules/wallet-check.js");
  const { Keypair } = await import("@solana/web3.js");
  const bs58 = (await import("bs58")).default;
  const kp = Keypair.generate(), other = Keypair.generate();
  const secret = bs58.encode(kp.secretKey);
  const me = kp.publicKey.toString();
  check("derives pubkey from base58 + JSON array secrets", publicKeyFromSecret(secret) === me && publicKeyFromSecret(JSON.stringify([...kp.secretKey])) === me);
  check("empty walletAddress → ok", checkWalletConsistency({ walletAddress: "", privateKey: secret, dryRun: false }).ok);
  check("matching address → ok", checkWalletConsistency({ walletAddress: me, privateKey: secret, dryRun: false }).level === "ok");
  const bad = checkWalletConsistency({ walletAddress: other.publicKey.toString(), privateKey: secret, dryRun: false });
  check("mismatch in LIVE → refuse to start", !bad.ok && bad.level === "error" && !bad.message.includes(secret));
  check("mismatch in DRY_RUN → warning only", checkWalletConsistency({ walletAddress: other.publicKey.toString(), privateKey: secret, dryRun: true }).level === "warn");
  check("read-only shadow (no key) → warning", checkWalletConsistency({ walletAddress: me, privateKey: "", dryRun: true }).level === "warn");
  check("LIVE without key → refuse", !checkWalletConsistency({ walletAddress: me, privateKey: "", dryRun: false }).ok);
}

console.log("\n[13] reshape: SOL spot below, token bid-ask above (one position)");
{
  const { submitSplitShapePositionTxs } = await import("../tools/dlmm.js");
  const BN = (await import("bn.js")).default;
  const { Keypair } = await import("@solana/web3.js");
  const SPOT = 0, BIDASK = 2;
  const mkPool = (calls, failOn = null) => ({
    createEmptyPosition: async (p) => { calls.push({ op: "createEmpty", min: p.minBinId, max: p.maxBinId }); return "txCreate"; },
    createExtendedEmptyPosition: async (min, max) => { calls.push({ op: "createExtended", min, max }); return ["txCreateExt"]; },
    addLiquidityByStrategy: async (p) => {
      calls.push({ op: "add", from: p.strategy.minBinId, to: p.strategy.maxBinId, x: p.totalXAmount.toString(), y: p.totalYAmount.toString(), shape: p.strategy.strategyType });
      if (failOn === "token" && p.totalXAmount.gtn(0)) throw new Error("boom");
      return "txAdd";
    },
    addLiquidityByStrategyChunkable: async (p) => { calls.push({ op: "addChunk", from: p.strategy.minBinId, to: p.strategy.maxBinId, shape: p.strategy.strategyType }); return ["txAddChunk"]; },
  });
  const base = { wallet: Keypair.generate(), positionKeypair: Keypair.generate(), xStrategyType: BIDASK, yStrategyType: SPOT, sendTx: async (tx) => `sig:${tx}` };
  let calls = [];
  const sigs = await submitSplitShapePositionTxs({ ...base, pool: mkPool(calls), minBinId: 44, activeBinId: 94, maxBinId: 100, totalXLamports: new BN(5000), totalYLamports: new BN(7000) });
  const sol = calls.find((c) => c.op === "add" && c.y !== "0");
  const tok = calls.find((c) => c.op === "add" && c.x !== "0");
  check("one empty position over the whole range", calls[0].op === "createEmpty" && calls[0].min === 44 && calls[0].max === 100);
  check("SOL leg: spot, [min .. active], SOL only", sol && sol.shape === SPOT && sol.from === 44 && sol.to === 94 && sol.x === "0" && sol.y === "7000", JSON.stringify(sol));
  check("token leg: bid-ask, [active+1 .. max], token only", tok && tok.shape === BIDASK && tok.from === 95 && tok.to === 100 && tok.y === "0" && tok.x === "5000", JSON.stringify(tok));
  check("3 transactions sent", sigs.length === 3);
  calls = [];
  await submitSplitShapePositionTxs({ ...base, pool: mkPool(calls), minBinId: 0, activeBinId: 80, maxBinId: 100, totalXLamports: new BN(1), totalYLamports: new BN(1) });
  check("wide range → extended position + chunked SOL leg", calls[0].op === "createExtended" && calls.some((c) => c.op === "addChunk" && c.from === 0 && c.to === 80));
  calls = [];
  await submitSplitShapePositionTxs({ ...base, pool: mkPool(calls), minBinId: 44, activeBinId: 94, maxBinId: 94, totalXLamports: new BN(0), totalYLamports: new BN(9) });
  check("no token → SOL leg only", calls.filter((c) => c.op === "add").length === 1);
  let err = null;
  try { await submitSplitShapePositionTxs({ ...base, pool: mkPool([], "token"), minBinId: 44, activeBinId: 94, maxBinId: 100, totalXLamports: new BN(5), totalYLamports: new BN(5) }); } catch (e) { err = e; }
  check("failure after creation is flagged for cleanup", err && err.positionCreated === true);
}

console.log("\n[14] token-only in-place reshape (SOL bins untouched)");
{
  const { withdrawAndRedepositToken } = await import("../tools/dlmm.js");
  const BN = (await import("bn.js")).default;
  const { Keypair } = await import("@solana/web3.js");
  const BIDASK = 2;
  const run = async ({ activeAfter = 94, received = 5000, failAdd = false } = {}) => {
    const calls = [];
    let reads = 0;
    const pool = {
      removeLiquidity: async (p) => { calls.push({ op: "remove", from: p.fromBinId, to: p.toBinId, bps: p.bps.toString(), close: p.shouldClaimAndClose }); return ["txRm"]; },
      getActiveBin: async () => ({ binId: activeAfter }),
      addLiquidityByStrategy: async (p) => { calls.push({ op: "add", from: p.strategy.minBinId, to: p.strategy.maxBinId, x: p.totalXAmount.toString(), y: p.totalYAmount.toString(), shape: p.strategy.strategyType }); if (failAdd) throw new Error("add failed"); return "txAdd"; },
      addLiquidityByStrategyChunkable: async () => ["txChunk"],
    };
    const readBalances = async () => ({ x: new BN(reads++ === 0 ? 1000 : 1000 + received), sol: new BN(0) });
    let res, err;
    try {
      res = await withdrawAndRedepositToken({ pool, wallet: Keypair.generate(), positionPubKey: Keypair.generate().publicKey, xMint: "X", fromBin: 95, toBin: 100, xStrategyType: BIDASK, sendTx: async (tx) => `sig:${tx}`, readBalances, waitMs: 0 });
    } catch (e) { err = e; }
    return { calls, res, err };
  };
  let r = await run();
  const rm = r.calls.find((c) => c.op === "remove"), add = r.calls.find((c) => c.op === "add");
  check("withdraws ONLY the token bins above active (no claim/close)", rm.from === 95 && rm.to === 100 && rm.bps === "10000" && rm.close === false);
  check("re-deposits exactly the token received, token-only, bid-ask, same bins", add.from === 95 && add.to === 100 && add.x === "5000" && add.y === "0" && add.shape === BIDASK);
  check("never touches the SOL bins (no call at/below active)", r.calls.every((c) => c.from > 94));
  r = await run({ activeAfter: 97 });
  check("price moved up meanwhile → re-deposit starts above the new active bin", r.calls.find((c) => c.op === "add").from === 98);
  r = await run({ failAdd: true });
  check("re-deposit failure → flagged withdrawn with the token amount (executor sells it)", r.err?.withdrawn === true && r.err.deltaX.toString() === "5000");
  r = await run({ received: 0 });
  check("nothing received → error, no deposit attempted", r.err?.withdrawn === true && !r.calls.some((c) => c.op === "add"));
}

console.log("\n[15] reshape fee compounding (token fee → bid-ask, SOL fee → spot below)");
{
  const { withdrawAndRedepositToken } = await import("../tools/dlmm.js");
  const BN = (await import("bn.js")).default;
  const { Keypair } = await import("@solana/web3.js");
  const SPOT = 0, BIDASK = 2;
  const run = async ({ claimFails = false, solAddFails = false, solFee = 50_000_000, walletSol = 1_000_000_000, gasReserve = 200_000_000 } = {}) => {
    const calls = [];
    let reads = 0;
    const pool = {
      removeLiquidity: async (p) => { calls.push({ op: "remove", from: p.fromBinId, to: p.toBinId }); return ["txRm"]; },
      getActiveBin: async () => ({ binId: 94 }),
      addLiquidityByStrategy: async (p) => {
        const leg = p.totalXAmount.gtn(0) ? "token" : "sol";
        calls.push({ op: "add", leg, from: p.strategy.minBinId, to: p.strategy.maxBinId, x: p.totalXAmount.toString(), y: p.totalYAmount.toString(), shape: p.strategy.strategyType });
        if (leg === "sol" && solAddFails) throw new Error("sol add failed");
        return "txAdd";
      },
      addLiquidityByStrategyChunkable: async () => ["txChunk"],
    };
    // before: x=1000, sol=walletSol ; after claim+withdraw: x += 5000 (withdrawn) + 700 (token fee), sol += solFee
    const readBalances = async () => (reads++ === 0
      ? { x: new BN(1000), sol: new BN(walletSol) }
      : { x: new BN(1000 + 5000 + 700), sol: new BN(walletSol + solFee) });
    const claimFees = async () => { calls.push({ op: "claim" }); if (claimFails) throw new Error("claim failed"); return ["txClaim"]; };
    const warns = [];
    const res = await withdrawAndRedepositToken({
      pool, wallet: Keypair.generate(), positionPubKey: Keypair.generate().publicKey, xMint: "X", fromBin: 95, toBin: 100,
      xStrategyType: BIDASK, sendTx: async (tx) => `sig:${tx}`, readBalances, waitMs: 0,
      claimFees, solCompound: { fromBin: 31, strategyType: SPOT, gasReserveLamports: gasReserve, minLamports: 1_000_000 },
      onWarn: (m) => warns.push(m),
    });
    return { calls, res, warns };
  };
  let r = await run();
  const order = r.calls.map((c) => c.op === "add" ? `add:${c.leg}` : c.op).join(",");
  const tok = r.calls.find((c) => c.leg === "token"), sol = r.calls.find((c) => c.leg === "sol");
  check("order: claim → withdraw token bins → token re-deposit → SOL fee add", order === "claim,remove,add:token,add:sol", order);
  check("token fee joins the token re-deposit (bid-ask above price)", tok.x === "5700" && tok.shape === BIDASK && tok.from === 95 && tok.to === 100);
  check("SOL fee added as spot over the SOL bins [lower .. active]", sol.y === "50000000" && sol.x === "0" && sol.shape === SPOT && sol.from === 31 && sol.to === 94);
  check("result reports compounded SOL", r.res.solAdded.toString() === "50000000" && r.res.claimTxs.length === 1);
  r = await run({ claimFails: true });
  check("claim failure → reshape still done, no SOL add, warning", !r.calls.some((c) => c.leg === "sol") && r.calls.some((c) => c.leg === "token") && r.warns.some((w) => /claim failed/.test(w)));
  r = await run({ solAddFails: true });
  check("SOL add failure → non-fatal (SOL stays in wallet), token reshape kept", r.res.depositTxs.length === 1 && r.res.solAdded.isZero() && r.warns.some((w) => /SOL fee compound failed/.test(w)));
  r = await run({ walletSol: 210_000_000, solFee: 50_000_000, gasReserve: 200_000_000 });
  check("gas reserve respected: only SOL above the reserve is added", r.calls.find((c) => c.leg === "sol")?.y === "50000000" || r.calls.find((c) => c.leg === "sol")?.y === String(260_000_000 - 200_000_000));
  r = await run({ walletSol: 150_000_000, solFee: 50_000_000, gasReserve: 200_000_000 });
  check("wallet at/below reserve → SOL fee not added", !r.calls.some((c) => c.leg === "sol"));
}

console.log("\n[16] own SOL PnL (not diluted by reshape) + unreliable-tick guard");
{
  const { ownPnlPct, pnlUnreliable } = await import("../modules/position-annotate.js");
  const old = new Date(Date.now() - 3600_000).toISOString();
  // Deployed 0.5 SOL, now down 0.15 SOL absolute.
  const tracked = { position: "P", amount_sol: 0.5, cost_basis_sol: 0.5, deployed_at: old };
  check("-0.15 SOL on 0.5 committed → -30%", ownPnlPct({ position: "P", pnl_sol: -0.15 }, tracked) === -30);
  // Token-only reshape re-deposited 0.3 SOL worth: Meteora % would read -0.15/0.8 = -18.75%; own stays -30%.
  const inPlace = { ...tracked, lineage: { root_position: "P", reshape_count: 2, pnl_factor: 1 } };
  check("in-place reshape: still -30% (Meteora % would show -18.75%)", ownPnlPct({ position: "P", pnl_sol: -0.15 }, inPlace) === -30);
  // Legacy position without cost_basis_sol: falls back to amount_sol.
  check("legacy tracked → amount_sol as cost", ownPnlPct({ position: "P", pnl_sol: 0.05 }, { amount_sol: 0.5, deployed_at: old }) === 10);
  // Full-reshape lineage: root cost 0.5, old position booked -0.05, new position -0.02.
  const child = { position: "C", amount_sol: 0.3, amount_x: 123, deployed_at: old, lineage: { root_position: "P", cost_basis_sol: 0.5, carried_pnl_sol: -0.05, pnl_factor: 0.9 } };
  check("full-reshape lineage: (carried -0.05 + current -0.02) / 0.5 = -14%", ownPnlPct({ position: "C", pnl_sol: -0.02 }, child) === -14);
  const legacyChild = { ...child, lineage: { root_position: "P", pnl_factor: 0.9 } };
  check("legacy lineage (no carried) → estimate from factor + root cost", ownPnlPct({ position: "C", pnl_sol: 0 }, legacyChild, (a) => (a === "P" ? { amount_sol: 0.5 } : null)) === -10);
  check("no pnl_sol → null (fallback to old method)", ownPnlPct({ position: "P" }, tracked) === null);
  check("token-deposit position without cost → null", ownPnlPct({ position: "X", pnl_sol: 1 }, { amount_x: 5, amount_sol: 1, deployed_at: old }) === null);

  const fresh = { deployed_at: new Date().toISOString() };
  check("grace: first minutes after deploy → unreliable", !!pnlUnreliable({ pnl_pct: -2, total_value_sol: 0.5 }, fresh));
  check("grace: after a reshape too", !!pnlUnreliable({ pnl_pct: -2, total_value_sol: 0.5 }, { deployed_at: old, lineage: { last_reshape_at: new Date().toISOString() } }));
  check("-100% with zero value (data not ready) → unreliable", !!pnlUnreliable({ pnl_pct: -100, total_value_sol: 0 }, { deployed_at: old }));
  check("real -40% with value → reliable", pnlUnreliable({ pnl_pct: -40, total_value_sol: 0.3 }, { deployed_at: old }) === null);
  check("normal tick → reliable", pnlUnreliable({ pnl_pct: 3, total_value_sol: 0.5 }, { deployed_at: old }) === null);
}

console.log("\n[17] entry filter (falling price / live dump)");
{
  const { assessEntry, priceChangeFromCandles } = await import("../modules/entry-filter.js");
  const mk = (closes, vols = null) => closes.map((c, i) => ({ ts: i, open: i ? closes[i - 1] : c, close: c, volume: vols ? vols[i] : 100 }));
  const flat = mk(Array.from({ length: 24 }, () => 1));
  check("flat price → entry allowed", assessEntry(flat, {}).block === false);
  const slide = mk(Array.from({ length: 24 }, (_, i) => (i < 12 ? 1 : 1 - (i - 11) * 0.01)));
  check("1h change computed from 5m candles", priceChangeFromCandles(slide, 60) === -12);
  check("−12% in 1h → blocked", assessEntry(slide, { entryMaxDrop1hPct: 10 }).block === true);
  check("−12% in 1h but limit 15 → allowed", assessEntry(slide, { entryMaxDrop1hPct: 15, entryBlockOnDump: false }).block === false);
  const dumpCloses = [...Array.from({ length: 21 }, () => 1), 0.98, 0.95, 0.93];
  const dumpVols = [...Array.from({ length: 21 }, () => 100), 400, 500, 600];
  const d = assessEntry(mk(dumpCloses, dumpVols), { entryMaxDrop1hPct: 50 });
  check("−7% in 15m + heavy red candles → blocked as dump", d.block === true && /dump/.test(d.reason), JSON.stringify(d));
  check("no candles → fail-open", assessEntry(null, {}).block === false);
  check("disabled → allowed", assessEntry(slide, { entryFilterEnabled: false }).block === false);
}

console.log("\n[18] reshape trend gate");
{
  const { decideReshape } = await import("../modules/reshape-manager.js");
  const base = { enabled: true, inRange: true, activeBin: 90, anchorBin: 100, lowBin10m: 90, binsDown10m: 2, pnlPct: -4, reshapesDone: 0, feesEarnedUsd: 5 };
  check("slow dip, no trend data → RESHAPE", decideReshape(base, {}).action === "RESHAPE");
  check("1h −5% → RESHAPE", decideReshape({ ...base, priceChange1hPct: -5 }, {}).action === "RESHAPE");
  const d = decideReshape({ ...base, priceChange1hPct: -9 }, {});
  check("1h −9% (downtrend) → HOLD", d.action === "HOLD" && /downtrend/.test(d.reason), d.reason);
  check("gate off (0) → RESHAPE", decideReshape({ ...base, priceChange1hPct: -20 }, { reshapeMax1hDropPct: 0 }).action === "RESHAPE");
}

console.log("\n[19] USDC quote (token-USDC pools, one-sided USDC)");
{
  const Q = await import("../modules/quote.js");
  const { ownQuotePnlPct, ownBasisFor } = await import("../modules/position-annotate.js");
  const USDC = Q.QUOTES.USDC.mint, SOL = Q.QUOTES.SOL.mint;
  check("default allowedQuotes = SOL only", Q.allowedQuotes({}).join() === "SOL");
  check("USDC pool rejected unless enabled", Q.enabledQuote(USDC, { allowedQuotes: ["SOL"] }) === null);
  check("USDC pool accepted when enabled", Q.enabledQuote(USDC, { allowedQuotes: ["SOL", "usdc"] })?.decimals === 6);
  check("unknown quote never enabled", Q.enabledQuote("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", { allowedQuotes: ["SOL", "USDC"] }) === null);
  check("USDC amount uses 6 decimals (25 USDC → 25000000)", Q.toRawAmount(25, 6) === "25000000");
  check("SOL amount uses 9 decimals (0.25 SOL → 250000000)", Q.toRawAmount(0.25, 9) === "250000000");
  const mg = { positionSizePct: 0.35, deployAmountUsdc: 25 }, rk = { maxDeployAmountUsdc: 100 };
  check("USDC size floor", Q.computeDeployAmountUsdc(40, mg, rk) === 25);
  check("USDC size % of balance", Q.computeDeployAmountUsdc(200, mg, rk) === 70);
  check("USDC size capped", Q.computeDeployAmountUsdc(1000, mg, rk) === 100);
  const m = { deployAmountSol: 0.25, gasReserve: 0.2, deployAmountUsdc: 25 };
  const both = { allowedQuotes: ["SOL", "USDC"] };
  check("funded: SOL only", [...Q.fundedQuotes({ sol: 0.5, usdc: 0 }, { mgmt: m, screening: both })].join() === "SOL");
  check("funded: USDC with SOL for gas", [...Q.fundedQuotes({ sol: 0.3, usdc: 30 }, { mgmt: m, screening: both })].join() === "USDC");
  check("funded: USDC but no SOL for gas → none", Q.fundedQuotes({ sol: 0.1, usdc: 30 }, { mgmt: m, screening: both }).size === 0);
  check("funded: USDC ignored when not allowed", Q.fundedQuotes({ sol: 0.3, usdc: 30 }, { mgmt: m, screening: { allowedQuotes: ["SOL"] } }).size === 0);
  const t = { quote_symbol: "USDC", cost_basis_quote: 50, amount_quote: 50 };
  check("own USDC PnL: −$7.5 on 50 USDC → −15%", ownQuotePnlPct({ pnl_true_usd: -7.5, pnl_sol: -0.9 }, t) === -15);
  check("own USDC PnL ignores SOL-denominated pnl_sol", ownQuotePnlPct({ pnl_true_usd: 2, pnl_sol: -5 }, t) === 4);
  check("own USDC PnL null without cost", ownQuotePnlPct({ pnl_true_usd: 2 }, {}) === null);
  check("basis per quote", ownBasisFor(t) === "own_usdc" && ownBasisFor({}) === "own_sol");
  check("SOL mint is SOL quote", Q.isSolQuote(SOL) && !Q.isSolQuote(USDC));
}

console.log("\n[20] paper trading math");
{
  const P = await import("../modules/paper.js");
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  const w = P.distributeQuote(10, 0, 9, "bid_ask");
  check("bid_ask distribution sums to deposit, heavier at the bottom", near(w.reduce((a, b) => a + b, 0), 10) && w[0] > w[9]);
  check("spot distribution is flat", P.distributeQuote(10, 0, 4, "spot").every((x) => near(x, 2)));
  const pos = { minBin: 0, weights: w };
  check("value at deploy bin = deposit", near(P.positionValue(pos, 9, 100).value, 10));
  check("price above range → all quote", near(P.positionValue(pos, 30, 100).value, 10) && P.positionValue(pos, 30, 100).token_value === 0);
  const mid = P.positionValue(pos, 5, 100), low = P.positionValue(pos, -20, 100);
  check("price falls into range → token bought, value drops", mid.token_value > 0 && mid.value < 10);
  check("price below range → all token, lower still", low.quote === 0 && low.value < mid.value);
  const p = { min_bin: 0, max_bin: 9, weights: w, bin_step: 100, deposit: 10, fees_unclaimed: 0, fees_claimed: 0, last_fee_at: new Date(T0).toISOString() };
  const t = P.tickPosition(p, 5, 0.001, config, T0 + 60 * MIN);
  check("fees accrue only for the capped gap (15 min) while in range", near(p.fees_unclaimed, t.value * 0.001 * 15));
  const q = { ...p, fees_unclaimed: 0, last_fee_at: new Date(T0).toISOString() };
  P.tickPosition(q, 30, 0.001, config, T0 + 10 * MIN);
  check("no fees out of range", q.fees_unclaimed === 0);
  check("fee rate reads API field `fee` / tvl", near(P.feeRatePerMinFromPool({ fee: 60, tvl: 10000, active_tvl: 2000 }, 60), 60 / 10000 / 60));
  check("fee rate falls back to fee_active_tvl_ratio (%)", near(P.feeRatePerMinFromPool({ fee_active_tvl_ratio: 0.6 }, 60), 0.006 / 60));
  check("fee rate null when no fields", P.feeRatePerMinFromPool({ tvl: 100 }) === null && P.feeRatePerMinFromPool(null) === null);
}

console.log("\n[21] rules-only screening (llmEnabled: false)");
{
  const { pickCandidateNoLlm } = await import("../modules/no-llm-screener.js");
  const mk = (name, degen, opts = {}) => ({ pool: { name, pool: name, degen }, sw: { in_pool: opts.smart ? [{ name: "kol" }] : [] }, n: opts.narr ? { narrative: "x" } : null, ti: {} });
  const deps = { skipReason: (c) => (c.pool.degen < 50 && !c.n ? "weak" : null), score: (p) => p.degen, smartBonus: 10 };
  const r = pickCandidateNoLlm([mk("A", 60), mk("B", 70), mk("C", 30)], deps);
  check("picks the highest score among candidates that pass the gate", r.pick.pool.name === "B" && r.rejected.length === 1 && r.rejected[0].name === "C");
  const r2 = pickCandidateNoLlm([mk("A", 60), mk("B", 55, { smart: true })], deps);
  check("smart-wallet bonus can lift a pool to the top", r2.pick.pool.name === "B" && r2.score === 65);
  const r3 = pickCandidateNoLlm([mk("A", 20), mk("B", 10)], deps);
  check("nothing passes → no pick, all rejected with reasons", r3.pick === null && r3.rejected.length === 2);
  check("weak score but a narrative still passes the gate", pickCandidateNoLlm([mk("N", 20, { narr: true })], deps).pick?.pool.name === "N");
  check("empty list → no pick", pickCandidateNoLlm([], deps).pick === null);
  check("llmEnabled defaults to on", config.llm.enabled === true);
}

console.log("\n[22] PnL calendar");
{
  const C = await import("../modules/pnl-calendar.js");
  const tz = "Asia/Jakarta";
  check("dateKey buckets by timezone (23:30Z → next day in Jakarta)", C.dateKey("2026-12-15T23:30:00Z", tz) === "2026-12-16" && C.dateKey("2026-12-15T23:30:00Z", "UTC") === "2026-12-15");
  const today = "2026-12-16";
  const pm = (a) => JSON.stringify(C.parseMonthArg(a, today));
  check("month args: '', 2026-11, 11/2025, nov, des 2025", pm("") === '{"year":2026,"month":12}' && pm("2026-11") === '{"year":2026,"month":11}'
    && pm("11/2025") === '{"year":2025,"month":11}' && pm("nov") === '{"year":2026,"month":11}' && pm("des 2025") === '{"year":2025,"month":12}');
  check("bare month after the current one means last year; junk → null", pm("12") === '{"year":2026,"month":12}' && C.parseMonthArg("13", today) === null && C.parseMonthArg("xyz", today) === null);
  check("shiftMonth wraps years", JSON.stringify(C.shiftMonth({ year: 2026, month: 1 }, -1)) === '{"year":2025,"month":12}' && JSON.stringify(C.shiftMonth({ year: 2026, month: 12 }, 1)) === '{"year":2027,"month":1}');
  check("parseColors keeps 2–3 valid hex colors", JSON.stringify(C.parseColors("#0f2027, #2c5364 nope")) === '["#0f2027","#2c5364"]' && C.parseColors("#fff") === null);
  const trades = [
    { recorded_at: "2026-12-16T02:00:00Z", pnl_usd: 5, fees_earned_usd: 1, initial_value_usd: 100, minutes_held: 60, pool_name: "A" },
    { recorded_at: "2026-12-16T03:00:00Z", pnl_usd: -2, fees_earned_usd: 0.5, initial_value_usd: 100, minutes_held: 30, pool_name: "B" },
    { recorded_at: "2026-12-10T03:00:00Z", pnl_usd: -1, pnl_sol_own: -0.004, initial_value_usd: 50, pool_name: "C" },
  ];
  const days = C.aggregateDaily(trades, { tz });
  const d16 = days.get("2026-12-16");
  check("daily aggregate: pnl, trades, wins/losses, fees", d16.pnl === 3 && d16.trades === 2 && d16.wins === 1 && d16.losses === 1 && d16.fees === 1.5);
  check("SOL unit uses own SOL PnL when recorded, else USD / price", C.tradePnl(trades[2], "SOL", 200) === -0.004 && C.tradePnl(trades[0], "SOL", 200) === 0.025);
  const week = C.buildView({ type: "week", endKey: today }, { trades, tz, unit: "USD", solPrice: 200, todayKey: today });
  check("week view = 7 days ending today, cumulative ends at total", week.keys.length === 7 && week.keys[0] === "2026-12-10" && week.cumulative[6] === 2);
  const s = week.summary;
  check("summary: win rate, green/red days, best/worst day", Math.round(s.winRate) === 33 && s.greenDays === 1 && s.redDays === 1 && s.best.key === "2026-12-16" && s.worst.key === "2026-12-10");
  const month = C.buildView({ type: "month", year: 2026, month: 2 }, { trades, tz, unit: "USD", todayKey: today });
  check("month view has every day of the month", month.keys.length === 28 && month.summary.trades === 0);
  const svg = C.renderSvg({ ...week, title: "<x>" }, C.calendarSettings({ pnlCalendar: { theme: "nope" } }));
  check("SVG renders, unknown theme → midnight, text is escaped", svg.startsWith("<svg") && svg.includes("#0f0c29") && svg.includes("&lt;x&gt;") && !svg.includes("<x>"));
  const kb = C.navKeyboard(week, C.calendarSettings({}));
  check("week keyboard has no 'next' past today, has month/theme/unit buttons", !kb.flat().some((b) => b.text.includes("7 hari ▶")) && kb.flat().some((b) => b.callback_data === "pnl:m:2026-12") && kb.flat().every((b) => b.callback_data.length <= 64));
  check("loadTrades separates paper and live rows", (() => {
    const f = path.join(os.tmpdir(), `pnl-cal-${process.pid}.json`);
    fs.writeFileSync(f, JSON.stringify({ performance: [{ recorded_at: "x", paper: true }, { recorded_at: "y" }] }));
    const ok = C.loadTrades({ paper: true, file: f }).length === 1 && C.loadTrades({ paper: false, file: f })[0].recorded_at === "y";
    fs.unlinkSync(f);
    return ok;
  })());
  const png = await C.renderPng(svg);
  check("PNG renders with the bundled font", png === null || (png.length > 10_000 && png.subarray(1, 4).toString() === "PNG"));
}

console.log("\n[23] rebound score (log mode)");
{
  const R = await import("../modules/rebound-score.js");
  const candles = (closes, vols) => closes.map((c, i) => ({ ts: i, open: i ? closes[i - 1] : c, close: c, volume: vols ? vols[i] : 100 }));
  check("hours to breakeven: −4% at 8%/24h → 12h; profit → 0; no yield → null",
    R.hoursToBreakeven(-4, 8) === 12 && R.hoursToBreakeven(1, 8) === 0 && R.hoursToBreakeven(-4, null) === null);
  check("volume trend = last 3 vs 9 before", R.volumeTrend(candles(Array(12).fill(1), [...Array(9).fill(100), 50, 50, 50])) === 0.5 && R.volumeTrend([]) === null);
  const good = R.scoreRebound({ pnl_pct: -3, dump_confirmed: false, price_change_15m_pct: 1, active_bin: 105, low_bin_10m: 100, bins_down_10m: 6, in_range: true, oor_side: null, fee_per_tvl_24h: 24 },
    { candles: candles([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1.02], [...Array(9).fill(100), 40, 40, 40]) });
  check("stabilising + bouncing + fast fee breakeven → high", good.score >= 65 && good.label === "tinggi" && good.reasons.includes("bounce") && good.reasons.includes("be_fast"));
  const bad = R.scoreRebound({ pnl_pct: -12, dump_confirmed: true, price_change_15m_pct: -7, active_bin: 80, low_bin_10m: 80, bins_down_10m: 12, in_range: false, oor_side: "left", wallet_exit_signal: true, fee_per_tvl_24h: 3 },
    { candles: candles([1, 0.98, 0.96, 0.94, 0.92, 0.9, 0.88, 0.86, 0.84, 0.82, 0.8, 0.78, 0.75], [...Array(10).fill(100), 400, 400, 400]) });
  check("live dump + OOR left + smart exit → 0 (clamped), all reasons listed", bad.score === 0 && bad.label === "rendah"
    && ["dump_active", "m15_dumping", "at_low", "h1_crash", "sell_growing", "oor_left", "smart_exit", "be_none"].every((c) => bad.reasons.includes(c)));
  const bare = R.scoreRebound({ pnl_pct: -2 }, {});
  check("missing data is neutral (no candles, no bins)", bare.features.change_1h_pct === null && bare.features.bounce_bins === null && !bare.reasons.includes("h1_up"));
  check("formatReasons maps codes to labels", R.formatReasons(["dump_active", "bounce"]) === "dump masih aktif, mantul dari low 10m");

  const file = path.join(os.tmpdir(), `rebound-${process.pid}.json`);
  const lessons = path.join(os.tmpdir(), `rebound-lessons-${process.pid}.json`);
  const st = { mode: "log", minLossPct: 1, sampleEveryMin: 5 };
  const T = Date.UTC(2026, 11, 1);
  const res = (score) => ({ score, reasons: score >= 65 ? ["bounce"] : ["dump_active"], features: {} });
  const obs = (key, pnl, t, score) => R.observeRebound({ key, position: key, pool: "P", pair: key, pnl, result: score == null ? null : res(score) }, { file, now: T + t * 60_000, settings: st });
  obs("A", -0.5, 0, 70);
  check("loss smaller than minLossPct is not sampled", !fs.existsSync(file));
  obs("A", -3, 0, 70); obs("A", -4, 2, 70); obs("A", -2, 6, 70);
  let log1 = JSON.parse(fs.readFileSync(file, "utf8")).entries.A;
  check("samples throttled to one per 5 min, min_pnl tracked", log1.samples.length === 2 && log1.min_pnl === -4);
  obs("A", 0.4, 10, null);
  log1 = JSON.parse(fs.readFileSync(file, "utf8")).entries.A;
  check("PnL back ≥ 0 marks earlier samples recovered", log1.samples.every((x) => x.recovered_at));
  obs("A", -5, 20, 30);
  obs("B", -6, 0, 20); obs("B", -8, 10, 20);
  obs("C", -3, 0, 50);
  fs.writeFileSync(lessons, JSON.stringify({ performance: [
    { position: "A", pnl_pct: -6, paper: true }, { position: "B2", lineage_root: "B", pnl_pct: -10, paper: true },
  ] }));
  const rep = R.buildReboundReport({ logFile: file, lessonsFile: lessons, paper: true });
  const hi = rep.buckets[0], mid = rep.buckets[1], lo = rep.buckets[2];
  check("report: high bucket recovered 2/2", hi.samples === 2 && hi.recovered === 2 && hi.recoveredPct === 100);
  check("report: low bucket = A's later sample + B (joined via lineage_root) failed", lo.samples === 3 && lo.failed === 3 && lo.recoveredPct === 0 && Math.round(lo.avgFinalPnl) === -9);
  check("report: still-open, not recovered → pending", mid.pending === 1 && mid.recoveredPct === null);
  check("report text renders + per-signal rows", /pulih 100%/.test(R.formatReboundReport(rep)) && rep.reasons.some((r) => r.code === "dump_active" && r.recoveredPct === 0));
  fs.unlinkSync(file); fs.unlinkSync(lessons);

  let fetched = 0;
  const getCandles = async () => { fetched++; return null; };
  const off = await R.scoreAndRecord({ pnl_pct: -5, position: "X", pool: "P" }, null, { getCandles, file, settings: { ...st, mode: "off" } });
  const up = await R.scoreAndRecord({ pnl_pct: 2, position: "X", pool: "P" }, null, { getCandles, file, settings: st });
  const down = await R.scoreAndRecord({ pnl_pct: -5, position: "X", pool: "P" }, { lineage: { root_position: "ROOT" } }, { getCandles, file, settings: st });
  check("off → nothing; profit → no candle fetch; loss → scored under the lineage root",
    off === null && up === null && fetched === 1 && down?.score != null && JSON.parse(fs.readFileSync(file, "utf8")).entries.ROOT);
  fs.unlinkSync(file);
  check("reboundMode defaults to log", R.reboundSettings(config).mode === "log");
  const withVw = R.scoreRebound({ pnl_pct: -4, fee_per_tvl_24h: 48, yield_1h_x24: 4, volume_collapsed: true }, {});
  check("rebound uses the 1h yield for breakeven (24h) and flags a dead pool",
    withVw.features.hours_to_breakeven === 24 && withVw.reasons.includes("vol_dead") && withVw.reasons.includes("be_slow"));
}

console.log("\n[VW] volume watch (log mode)");
{
  const V = await import("../modules/volume-watch.js");
  const vfs = (await import("fs")).default, vos = (await import("os")).default, vpath = (await import("path")).default;
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  const cs = (vols) => vols.map((v) => ({ open: 1, close: 1, volume: v }));
  const quiet = V.volumeCollapse(cs([...Array(48).fill(100), ...Array(12).fill(20)]));
  check("volume 1h at 20% of the 4h before → collapsed", quiet.ratio === 0.2 && quiet.collapsed === true);
  check("steady volume → not collapsed", V.volumeCollapse(cs(Array(60).fill(100))).collapsed === false);
  check("too little history / zero base → null", V.volumeCollapse(cs(Array(20).fill(100))) === null && V.volumeCollapse(cs([...Array(48).fill(0), ...Array(12).fill(5)])) === null);
  check("half the base window is enough", V.volumeCollapse(cs([...Array(24).fill(100), ...Array(12).fill(10)]))?.collapsed === true);
  const y = V.shortYield({ fee: 50, tvl: 10000, active_tvl: 1000 });
  check("1h yield = fee/tvl (API field 'fee'), ×24", near(y.yield_1h_pct, 0.5) && y.yield_1h_x24 === 12);
  check("1h yield null without fee or tvl", V.shortYield({ tvl: 1 }) === null && V.shortYield({ fee: 1, tvl: 0 }) === null && V.shortYield(null) === null);
  const st = { mode: "log", collapseRatio: 0.3, recentMin: 60, baseMin: 240, minFeePerTvl24h: 7 };
  const a = V.assessVolume({}, { candles: cs([...Array(48).fill(100), ...Array(12).fill(20)]), poolRow: { fee: 10, tvl: 10000 }, settings: st });
  check("assess: both flags (yield 0.1%×24 = 2.4% < 7%)", a.volume_flags.join() === "volume_collapse,yield_1h_low" && a.yield_1h_x24 === 2.4);
  check("report line mentions both warnings", /anjlok/.test(V.formatVolumeLine(a)) && /rendah/.test(V.formatVolumeLine(a)) && V.formatVolumeLine(null) === "");

  const file = vpath.join(vos.tmpdir(), `volwatch-${process.pid}.json`);
  const lessons = vpath.join(vos.tmpdir(), `volwatch-lessons-${process.pid}.json`);
  const T = Date.UTC(2026, 11, 1);
  const row = (pos, pnl) => ({ position: pos, pool: "P", pair: pos, pnl_pct: pnl });
  const deps = (candles, poolRow) => ({ getCandles: async () => cs(candles), getPoolRow: async () => poolRow, file, settings: st });
  const pA = row("A", -2);
  const r1 = await V.watchVolume(pA, null, { ...deps([...Array(48).fill(100), ...Array(12).fill(10)], { fee: 100, tvl: 10000 }), now: T });
  check("watchVolume mutates the row + logs the flag with PnL at flag", pA.volume_collapsed === true && r1.volume_flags.includes("volume_collapse")
    && JSON.parse(vfs.readFileSync(file, "utf8")).entries.A.flags.volume_collapse.pnl_at_flag === -2);
  await V.watchVolume(row("A", -5), null, { ...deps([...Array(48).fill(100), ...Array(12).fill(10)], null), now: T + 600_000 });
  const logA = JSON.parse(vfs.readFileSync(file, "utf8"));
  check("first flag kept (time + PnL), count grows; started_at stamped", logA.entries.A.flags.volume_collapse.pnl_at_flag === -2 && logA.entries.A.flags.volume_collapse.count === 2 && logA.started_at);
  await V.watchVolume(row("B", 1), { lineage: { root_position: "BR" } }, { ...deps(Array(60).fill(100), { fee: 100, tvl: 10000 }), now: T });
  check("no flag → no entry", !JSON.parse(vfs.readFileSync(file, "utf8")).entries.BR);
  const off = await V.watchVolume(row("C", 0), null, { ...deps([], null), settings: { ...st, mode: "off" } });
  const broken = await V.watchVolume(row("D", 0), null, { getCandles: async () => { throw new Error("x"); }, getPoolRow: async () => null, file, settings: st });
  check("off → null; fetch errors never throw", off === null && broken !== null && broken.volume_flags.length === 0);
  vfs.writeFileSync(lessons, JSON.stringify({ performance: [
    { position: "OLD", pnl_pct: 9, recorded_at: "2026-11-01T00:00:00Z" },
    { position: "A", pnl_pct: -8, recorded_at: "2026-12-02T00:00:00Z" },
    { position: "B2", lineage_root: "BR", pnl_pct: 3, recorded_at: "2026-12-02T00:00:00Z" },
  ] }));
  const rep = V.buildVolumeReport({ logFile: file, lessonsFile: lessons, paper: false });
  const vc = rep.flags.find((f) => f.flag === "volume_collapse");
  check("report: closes before the watch started are ignored", rep.closes === 2);
  check("report: flagged = A (−8, −6 after flag), not flagged = B (+3)", vc.flagged.n === 1 && vc.flagged.avgPnl === -8 && vc.flagged.avgAfter === -6 && vc.notFlagged.n === 1 && vc.notFlagged.winPct === 100);
  check("report text renders", /volume anjlok/.test(V.formatVolumeReport(rep)) && /setelah flag −?-?6\.0%|setelah flag -6\.0%/.test(V.formatVolumeReport(rep)));
  vfs.unlinkSync(file); vfs.unlinkSync(lessons);
  check("volumeWatchMode defaults to log", V.volumeWatchSettings(config).mode === "log");
}

console.log("\n[V3] v-03 exit fixes — range stop, fast dump, loss confirm, paper fee model");
{
  const { rangeConsumedPct } = await import("../exit-rules.js");
  const { exitConfirmPolicy, lossFirstOrder } = await import("../state.js");
  const { distributeQuote, positionValue, valueNearActive, feeActiveRatePerMinFromPool, tickPosition } = await import("../modules/paper.js");
  const base = { position: "V3X", pool: "P", lower_bin: -68, upper_bin: 0 };
  check("range consumed: at top 0%, mid 50%, bottom 100%, below range >100",
    rangeConsumedPct({ ...base, active_bin: 0 }) === 0 && rangeConsumedPct({ ...base, active_bin: -34 }) === 50
    && rangeConsumedPct({ ...base, active_bin: -68 }) === 100 && rangeConsumedPct({ ...base, active_bin: -80 }) > 100);
  check("range consumed: unknown bins -> null", rangeConsumedPct({ position: "x" }) === null);
  const mc = { ...cfg, rangeExitConsumedPct: 70, rangeExitMaxPnlPct: 0, fastDumpBins: 8, fastDumpMinPnlPct: -1, stopLossPct: -15 };
  const r7 = getDeterministicCloseRule({ ...base, active_bin: -50, pnl_pct: -6 }, mc);
  check("Rule 7 closes at >=70% range consumed with PnL <= 0", r7?.rule === 7, JSON.stringify(r7));
  check("Rule 7 holds at 60% consumed", getDeterministicCloseRule({ ...base, active_bin: -41, pnl_pct: -4 }, mc) === null);
  check("Rule 7 holds when PnL still positive", getDeterministicCloseRule({ ...base, active_bin: -55, pnl_pct: 1.5 }, mc) === null);
  check("Rule 7 off when rangeExitConsumedPct = 0", getDeterministicCloseRule({ ...base, active_bin: -60, pnl_pct: -8 }, { ...mc, rangeExitConsumedPct: 0 }) === null);
  const r8 = getDeterministicCloseRule({ ...base, active_bin: -20, pnl_pct: -2, bins_down_fast: 9 }, mc);
  check("Rule 8 fast dump closes (9 bins/60s, PnL -2%)", r8?.rule === 8, JSON.stringify(r8));
  check("Rule 8 holds when PnL above fastDumpMinPnlPct", getDeterministicCloseRule({ ...base, active_bin: -20, pnl_pct: 0.5, bins_down_fast: 12 }, mc) === null);
  check("Rule 8 holds on a small drop", getDeterministicCloseRule({ ...base, active_bin: -20, pnl_pct: -2, bins_down_fast: 5 }, mc) === null);
  check("Rule 8/7 never act on suspect PnL", getDeterministicCloseRule({ ...base, active_bin: -60, pnl_pct: -9, bins_down_fast: 20, pnl_pct_suspicious: true }, mc) === null);
  const a = exitConfirmPolicy("RULE_0", 2, { lossExitConfirmTicks: 1 }), b = exitConfirmPolicy("STOP_LOSS", 2, {});
  check("loss exits share one key + 1 tick", a.key === "LOSS_EXIT" && b.key === "LOSS_EXIT" && a.ticks === 1 && b.ticks === 1 && a.loss);
  const t = exitConfirmPolicy("TRAILING_TP", 2, {});
  check("TP/trailing keep their key + confirmTicks", t.key === "TRAILING_TP" && t.ticks === 2 && !t.loss && exitConfirmPolicy(null, 2, {}).key === null);
  check("lossFirstOrder puts the worst PnL first (null = 0)",
    lossFirstOrder([{ position: "a", pnl_pct: 2 }, { position: "b", pnl_pct: -9 }, { position: "c", pnl_pct: null }]).map((x) => x.position).join("") === "bca");
  // fast-dump stat from tick history
  forgetPosition("V3F");
  for (let i = 0; i <= 12; i++) recordTick("V3F", { active_bin: i < 10 ? 0 : -10 * (i - 9), pnl_pct: 0 }, T0 + i * 10_000);
  const ms = movementStats("V3F", { binStep: 100, cfg: { ...cfg, fastDumpWindowSec: 60 }, now: T0 + 120_000 });
  check("movementStats.bins_down_fast sees a 30-bin drop inside 60s", ms.bins_down_fast === 30, JSON.stringify(ms));
  forgetPosition("V3F");
  // paper fee model
  const w = distributeQuote(1, -68, 0, "bid_ask");
  const near = valueNearActive({ minBin: -68, weights: w }, 0, 100, 5);
  check("bid-ask: only a small share of value sits near the active bin", near > 0 && near < 0.05, String(near));
  check("feeActiveRatePerMinFromPool reads fee_active_tvl_ratio (%) over 60m", Math.abs(feeActiveRatePerMinFromPool({ fee_active_tvl_ratio: 6 }, 60) - 0.001) < 1e-12
    && feeActiveRatePerMinFromPool({ fee: 60, active_tvl: 1000 }, 60) === 0.001 && feeActiveRatePerMinFromPool(null) === null);
  const mk = () => ({ min_bin: -68, max_bin: 0, bin_step: 100, weights: w, deposit: 1, fees_unclaimed: 0, fees_claimed: 0, last_fee_at: new Date(T0).toISOString() });
  const pActive = mk(), pOld = mk();
  tickPosition(pActive, 0, 0.001, { paper: { feeModel: "active", feeActiveBins: 5 } }, T0 + 10 * MIN, 0.001);
  tickPosition(pOld, 0, 0.001, { paper: { feeModel: "position" } }, T0 + 10 * MIN, 0.001);
  check("active fee model accrues far less than the old whole-position model", pActive.fees_unclaimed > 0 && pActive.fees_unclaimed < pOld.fees_unclaimed / 10,
    `${pActive.fees_unclaimed} vs ${pOld.fees_unclaimed}`);
  const pFallback = mk();
  tickPosition(pFallback, 0, 0.001, { paper: { feeModel: "active" } }, T0 + 10 * MIN, null);
  check("active model falls back to the old one when the active rate is unknown", Math.abs(pFallback.fees_unclaimed - pOld.fees_unclaimed) < 1e-12);
  check("v-03 defaults", config.management.rangeExitConsumedPct === 70 && config.management.lossExitConfirmTicks === 1
    && config.management.oorLeftWaitMinutes === 30 && config.management.lossCloseCooldownHours === 24 && config.paper.feeModel === "active");
}

console.log("\n[V3b] shape selector + OOR-left fast/slow");
{
  const SH = await import("../modules/shape-selector.js");
  const { isFastMove } = await import("../state.js");
  const st = SH.shapeSettings({ management: { shapeSelectorMode: "auto" }, strategy: { strategy: "bid_ask" } });
  const calm = { volatility: 1.5, tokenAgeHours: 72, change1hPct: 2, change15mPct: -1, volumeRatio: 1.1, redCandles: false };
  check("calm established token -> spot", SH.chooseShape(calm, st).strategy === "spot");
  check("young token -> bid_ask", SH.chooseShape({ ...calm, tokenAgeHours: 6 }, st).strategy === "bid_ask");
  check("high volatility -> bid_ask", SH.chooseShape({ ...calm, volatility: 4 }, st).strategy === "bid_ask");
  check("trending 1h -> bid_ask", SH.chooseShape({ ...calm, change1hPct: -8 }, st).strategy === "bid_ask");
  check("volume fading -> bid_ask", SH.chooseShape({ ...calm, volumeRatio: 0.4 }, st).strategy === "bid_ask");
  const unk = SH.chooseShape({ ...calm, volumeRatio: null }, st);
  check("missing data -> bid_ask with reason", unk.strategy === "bid_ask" && /volume\?/.test(unk.reason), unk.reason);
  const a1 = {}; SH.applyShape(a1, SH.chooseShape(calm, st), st);
  check("auto: spot applied with tighter range", a1.strategy === "spot" && a1.bins_below === 35 && a1._shape.deployed === "spot");
  const a2 = { strategy: "curve" }; SH.applyShape(a2, SH.chooseShape(calm, st), st);
  check("explicit non-default strategy is kept", a2.strategy === "curve" && a2._shape.deployed === "curve");
  const a3 = {}; SH.applyShape(a3, SH.chooseShape(calm, st), { ...st, mode: "log" });
  check("log mode records but deploys the default", a3.strategy === undefined && a3._shape.chosen === "spot" && a3._shape.deployed === "bid_ask");
  check("off mode does nothing", SH.applyShape({}, SH.chooseShape(calm, st), { ...st, mode: "off" }) === null);
  const cs = (vols) => vols.map((v) => ({ open: 1, close: 1, volume: v }));
  check("volumeRatio: last hour vs 3h before", SH.volumeRatio(cs([...Array(36).fill(100), ...Array(12).fill(50)])) === 0.5 && SH.volumeRatio(cs([1, 2])) === null);
  check("isFastMove: dump / bins / 15m price", isFastMove({ dump_confirmed: true }) && isFastMove({ bins_down_10m: 9 }, { dumpBinDrop: 8 })
    && isFastMove({ price_change_15m_pct: -6 }, { dumpPriceDropPct: 5 }) && !isFastMove({ bins_down_10m: 3, price_change_15m_pct: -2 }, { dumpBinDrop: 8, dumpPriceDropPct: 5 }));
  check("v-03b defaults", config.management.oorLeftWaitMinutes === 30 && config.management.oorLeftFastWaitMinutes === 10
    && config.management.rangeExitConsumedPctSpot === 45 && config.management.shapeSelectorMode === "auto");
}

console.log(failed === 0 ? "\nALL TESTS PASSED" : `\n${failed} TEST(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
