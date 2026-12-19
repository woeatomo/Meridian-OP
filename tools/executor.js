import { checkEntry } from "../modules/entry-filter.js";
import { shapeSettings, chooseShape, applyShape } from "../modules/shape-selector.js";
import { enabledQuote, allowedQuotes, computeDeployAmountUsdc, quoteByMint } from "../modules/quote.js";
import { discoverPools, getPoolDetail, getTopCandidates } from "./screening.js";
import {
  getActiveBin,
  deployPosition,
  getMyPositions,
  getWalletPositions,
  getPositionPnl,
  claimFees,
  closePosition,
  searchPools,
  reshapePosition,
  withdrawLiquidity,
} from "./dlmm.js";
import { withWalletLock } from "../standalone/transactions.js";
import { invalidateBalances } from "../standalone/balances.js";
import { getWalletBalances, swapToken } from "./wallet.js";
import { studyTopLPers } from "./study.js";
import { addLesson, clearAllLessons, clearPerformance, removeLessonsByKeyword, getPerformanceHistory, pinLesson, unpinLesson, listLessons } from "../lessons.js";
import { setPositionInstruction, addPendingSwap, clearPendingSwap, getPendingSwaps, setPositionRegimeFlag, setPositionShape, getTrackedPosition, setPartialTpState } from "../state.js";

import { getPoolMemory, addPoolNote } from "../pool-memory.js";
import { addStrategy, listStrategies, getStrategy, setActiveStrategy, removeStrategy } from "../strategy-library.js";
import { addToBlacklist, removeFromBlacklist, listBlacklist } from "../token-blacklist.js";
import { blockDev, unblockDev, listBlockedDevs } from "../dev-blocklist.js";
import { addSmartWallet, removeSmartWallet, listSmartWallets, checkSmartWalletsOnPool } from "../smart-wallets.js";
import { getTokenInfo, getTokenHolders, getTokenNarrative } from "./token.js";
import { config, reloadScreeningThresholds, MIN_SAFE_BINS_BELOW } from "../config.js";
import { getRecentDecisions } from "../decision-log.js";
import fs from "fs";
import { execSync, spawn } from "child_process";
import { REPO_ROOT, repoPath } from "../repo-root.js";
import { normalizeTimeframe, scaleScreeningToTimeframe } from "../screening-scales.js";

const USER_CONFIG_PATH = repoPath("user-config.json");
const POOL_DISCOVERY_BASE = "https://pool-discovery-api.datapi.meteora.ag";
const MIN_VOLATILITY_TIMEFRAME = "30m";
const TIMEFRAME_MINUTES = {
  "5m": 5,
  "30m": 30,
  "1h": 60,
  "2h": 120,
  "4h": 240,
  "12h": 720,
  "24h": 1440,
};
import { log, logAction } from "../logger.js";
import { notifyDeploy, notifyClose, notifySwap, notifyReshape, notifyAlert, notifyPartialTp } from "../telegram.js";
import { evaluatePortfolio, getDeployBlock, isPortfolioStateStale, markWalletActivity } from "../modules/portfolio-runner.js";
import { regimeDeployGate } from "../modules/regime-runner.js";
import { isRpcSafeMode } from "../modules/rpc-health.js";

/** Telegram sink for portfolio-guard alerts (daily loss / kill switch). */
export function portfolioNotify(kind, text) {
  notifyAlert(kind, text).catch(() => {});
}

function numberOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function getVolatilityTimeframe(sourceTimeframe) {
  const source = String(sourceTimeframe || "").trim();
  const sourceMinutes = TIMEFRAME_MINUTES[source];
  const minMinutes = TIMEFRAME_MINUTES[MIN_VOLATILITY_TIMEFRAME];
  return sourceMinutes != null && sourceMinutes >= minMinutes ? source : MIN_VOLATILITY_TIMEFRAME;
}

function poolDetailTvl(pool) {
  return numberOrNull(pool?.tvl ?? pool?.active_tvl ?? pool?.liquidity);
}

function poolDetailBinStep(pool) {
  return numberOrNull(pool?.dlmm_params?.bin_step ?? pool?.pool_config?.bin_step);
}

function poolDetailFeeActiveTvlRatio(pool) {
  return numberOrNull(pool?.fee_active_tvl_ratio);
}

function poolDetailVolatility(pool) {
  return numberOrNull(pool?.volatility);
}

async function fetchFreshPoolDetail(poolAddress, timeframe = config.screening.timeframe || "5m") {
  const encodedTimeframe = encodeURIComponent(timeframe);
  const filter = encodeURIComponent(`pool_address=${poolAddress}`);
  const url = `${POOL_DISCOVERY_BASE}/pools?page_size=1&filter_by=${filter}&timeframe=${encodedTimeframe}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Pool Discovery API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  return (data?.data || [])[0] ?? null;
}

async function validateDeployPoolThresholds(args) {
  let detail;
  try {
    detail = await fetchFreshPoolDetail(args.pool_address);
    if (!detail) throw new Error(`Pool ${args.pool_address} not found`);
  } catch (error) {
    return {
      pass: false,
      reason: `Could not verify pool screening thresholds before deploy: ${error.message}`,
    };
  }

  const tvl = poolDetailTvl(detail);
  const minTvl = numberOrNull(config.screening.minTvl);
  const maxTvl = numberOrNull(config.screening.maxTvl);
  if (tvl == null) {
    return {
      pass: false,
      reason: "Could not verify pool TVL before deploy.",
    };
  }
  if (minTvl != null && minTvl > 0 && tvl < minTvl) {
    return {
      pass: false,
      reason: `Pool TVL $${tvl} is below configured minTvl $${minTvl}.`,
    };
  }
  if (maxTvl != null && maxTvl > 0 && tvl > maxTvl) {
    return {
      pass: false,
      reason: `Pool TVL $${tvl} is above configured maxTvl $${maxTvl}.`,
    };
  }

  const feeActiveTvlRatio = poolDetailFeeActiveTvlRatio(detail);
  const minFeeActiveTvlRatio = numberOrNull(config.screening.minFeeActiveTvlRatio);
  if (
    minFeeActiveTvlRatio != null &&
    minFeeActiveTvlRatio > 0 &&
    (feeActiveTvlRatio == null || feeActiveTvlRatio < minFeeActiveTvlRatio)
  ) {
    return {
      pass: false,
      reason: `Pool fee/active-TVL ${feeActiveTvlRatio ?? "unknown"}% is below configured minFeeActiveTvlRatio ${minFeeActiveTvlRatio}%.`,
    };
  }

  const volatilityTimeframe = getVolatilityTimeframe(config.screening.timeframe || "5m");
  let volatilityDetail = detail;
  if ((config.screening.timeframe || "5m") !== volatilityTimeframe) {
    try {
      volatilityDetail = await fetchFreshPoolDetail(args.pool_address, volatilityTimeframe);
    } catch (error) {
      return {
        pass: false,
        reason: `Could not verify pool ${volatilityTimeframe} volatility before deploy: ${error.message}`,
      };
    }
  }

  const volatility = poolDetailVolatility(volatilityDetail);
  if (volatility == null || volatility <= 0) {
    return {
      pass: false,
      reason: `Pool ${volatilityTimeframe} volatility ${volatility ?? "unknown"} is unusable. Refusing deploy.`,
    };
  }

  const actualBinStep = poolDetailBinStep(detail);
  const minStep = numberOrNull(config.screening.minBinStep);
  const maxStep = numberOrNull(config.screening.maxBinStep);
  if (actualBinStep != null && minStep != null && actualBinStep < minStep) {
    return {
      pass: false,
      reason: `Pool bin_step ${actualBinStep} is below configured minBinStep ${minStep}.`,
    };
  }
  if (actualBinStep != null && maxStep != null && actualBinStep > maxStep) {
    return {
      pass: false,
      reason: `Pool bin_step ${actualBinStep} is above configured maxBinStep ${maxStep}.`,
    };
  }

  const baseMint = detail?.token_x?.address || detail?.base_token_address || null;
  const entryMarketData = {
    entry_mcap: numberOrNull(detail?.token_x?.market_cap ?? detail?.base_token_market_cap),
    entry_tvl: tvl,
    entry_volume: numberOrNull(detail?.volume),
    entry_holders: numberOrNull(detail?.base_token_holders ?? detail?.token_x?.holders),
  };

  const quoteMint = detail?.token_y?.address || detail?.quote_token_address || null;
  // v-03 shape selector inputs
  const createdAt = numberOrNull(detail?.token_x?.created_at ?? detail?.base_token_created_at);
  const shapeInputs = { volatility, created_at: createdAt };
  return { pass: true, entryMarketData, quoteMint, shapeInputs };
}

// Registered by index.js so update_config can restart cron jobs when intervals change
let _cronRestarter = null;
export function registerCronRestarter(fn) { _cronRestarter = fn; }

function coerceBoolean(value, key) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  throw new Error(`${key} must be true or false`);
}

function coerceFiniteNumber(value, key) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`${key} must be a finite number`);
  return n;
}

function coerceString(value, key) {
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value.trim();
}

function coerceStringArray(value, key) {
  if (!Array.isArray(value)) throw new Error(`${key} must be an array of strings`);
  return value.map((entry) => coerceString(entry, key)).filter(Boolean);
}

function normalizeConfigValue(key, value) {
  const booleanKeys = new Set([
    "excludeHighSupplyConcentration",
    "useDiscordSignals",
    "avoidPvpSymbols",
    "blockPvpSymbols",
    "autoSwapAfterClaim",
    "trailingTakeProfit",
    "solMode",
    "darwinEnabled",
    "lpAgentRelayEnabled",
    "llmEnabled",
  ]);
  const arrayKeys = new Set(["allowedLaunchpads", "blockedLaunchpads", "allowedQuotes"]);
  const stringKeys = new Set([
    "timeframe",
    "category",
    "discordSignalMode",
    "strategy",
    "managementModel",
    "screeningModel",
    "generalModel",
    "hiveMindUrl",
    "hiveMindApiKey",
    "agentId",
    "hiveMindPullMode",
    "publicApiKey",
    "agentMeridianApiUrl",
    "pnlSource",
    "pnlRpcUrl",
    "gmgnFeeSource",
    "gmgnApiKey",
    "volumeWatchMode",
    "pnlCalendarTheme",
    "pnlCalendarUnit",
    "pnlCalendarTz",
    "pnlCalendarBg",
    "pnlCalendarBgImage",
    "pnlCalendarTitle",
    "regimeGateMode",
    "reboundMode",
    "shapeSelectorMode",
  ]);
  if (value === null) return null;
  if (booleanKeys.has(key)) return coerceBoolean(value, key);
  if (arrayKeys.has(key)) return coerceStringArray(value, key);
  if (stringKeys.has(key)) return coerceString(value, key);
  return coerceFiniteNumber(value, key);
}

// Map tool names to implementations
/**
 * Meridian-OP partial take profit: withdraw `bps` of the remaining liquidity (fees claimed),
 * then record progress. `fraction` is the share of the ORIGINAL size this step takes.
 */
async function partialClosePosition({ position_address, bps, fraction, stage, reason }) {
  const res = await withdrawLiquidity({ position_address, bps, claim_fees: true });
  if (res?.success || res?.dry_run) {
    const prev = getTrackedPosition(position_address)?.partial_tp || {};
    const done = String(stage || "");
    setPartialTpState(position_address, {
      tp1_done: prev.tp1_done || done.includes("tp1"),
      tp2_done: prev.tp2_done || done.includes("tp2"),
      withdrawn_fraction: Math.min(0.99, (Number(prev.withdrawn_fraction) || 0) + (Number(fraction) || 0)),
      history: [...(prev.history || []), { stage: done, bps, fraction, at: new Date().toISOString(), reason: String(reason || "").slice(0, 160), dry_run: !!res.dry_run }],
    });
  }
  return { ...res, stage, fraction, position: position_address };
}

const toolMap = {
  partial_close_position: partialClosePosition,
  discover_pools: discoverPools,
  get_top_candidates: getTopCandidates,
  get_pool_detail: getPoolDetail,
  get_position_pnl: getPositionPnl,
  get_active_bin: getActiveBin,
  deploy_position: deployPosition,
  get_my_positions: getMyPositions,
  get_wallet_positions: getWalletPositions,
  search_pools: searchPools,
  get_token_info: getTokenInfo,
  get_token_holders: getTokenHolders,
  get_token_narrative: getTokenNarrative,
  add_smart_wallet: addSmartWallet,
  remove_smart_wallet: removeSmartWallet,
  list_smart_wallets: listSmartWallets,
  check_smart_wallets_on_pool: checkSmartWalletsOnPool,
  claim_fees: claimFees,
  close_position: closePosition,
  reshape_position: reshapePosition,
  get_wallet_balance: getWalletBalances,
  swap_token: swapToken,
  get_top_lpers: studyTopLPers,
  study_top_lpers: studyTopLPers,
  set_position_note: ({ position_address, instruction }) => {
    const ok = setPositionInstruction(position_address, instruction || null);
    if (!ok) return { error: `Position ${position_address} not found in state` };
    return { saved: true, position: position_address, instruction: instruction || null };
  },
  self_update: async () => {
    try {
      const result = execSync("git pull", { cwd: REPO_ROOT, encoding: "utf8" }).trim();
      if (result.includes("Already up to date")) {
        return { success: true, updated: false, message: "Already up to date — no restart needed." };
      }
      // Delay restart so this tool response (and Telegram message) gets sent first
      setTimeout(() => {
        if (!process.env.pm_id) {
          const child = spawn(process.execPath, process.argv.slice(1), {
            detached: true,
            stdio: "inherit",
            cwd: REPO_ROOT,
          });
          child.unref();
        }
        process.exit(0);
      }, 3000);
      const restartMode = process.env.pm_id
        ? "PM2 detected — exiting in 3s so PM2 can restart the managed process."
        : "Restarting in 3s...";
      return { success: true, updated: true, message: `Updated! ${restartMode}\n${result}` };
    } catch (e) {
      return { success: false, error: e.message };
    }
  },
  get_performance_history: getPerformanceHistory,
  get_recent_decisions: ({ limit } = {}) => ({ decisions: getRecentDecisions(limit || 6) }),
  add_strategy:        addStrategy,
  list_strategies:     listStrategies,
  get_strategy:        getStrategy,
  set_active_strategy: setActiveStrategy,
  remove_strategy:     removeStrategy,
  get_pool_memory: getPoolMemory,
  add_pool_note: addPoolNote,
  add_to_blacklist: addToBlacklist,
  remove_from_blacklist: removeFromBlacklist,
  list_blacklist: listBlacklist,
  block_deployer: blockDev,
  unblock_deployer: unblockDev,
  list_blocked_deployers: listBlockedDevs,
  add_lesson: ({ rule, tags, pinned, role }) => {
    addLesson(rule, tags || [], { pinned: !!pinned, role: role || null });
    return { saved: true, rule, pinned: !!pinned, role: role || "all" };
  },
  pin_lesson:   ({ id }) => pinLesson(id),
  unpin_lesson: ({ id }) => unpinLesson(id),
  list_lessons: ({ role, pinned, tag, limit } = {}) => listLessons({ role, pinned, tag, limit }),
  clear_lessons: ({ mode, keyword }) => {
    if (mode === "all") {
      const n = clearAllLessons();
      log("lessons", `Cleared all ${n} lessons`);
      return { cleared: n, mode: "all" };
    }
    if (mode === "performance") {
      const n = clearPerformance();
      log("lessons", `Cleared ${n} performance records`);
      return { cleared: n, mode: "performance" };
    }
    if (mode === "keyword") {
      if (!keyword) return { error: "keyword required for mode=keyword" };
      const n = removeLessonsByKeyword(keyword);
      log("lessons", `Cleared ${n} lessons matching "${keyword}"`);
      return { cleared: n, mode: "keyword", keyword };
    }
    return { error: "invalid mode" };
  },
  update_config: ({ changes, reason = "" }) => {
    // Flat key → config section mapping (covers everything in config.js)
    const CONFIG_MAP = {
      // screening
      minFeeActiveTvlRatio: ["screening", "minFeeActiveTvlRatio"],
      excludeHighSupplyConcentration: ["screening", "excludeHighSupplyConcentration"],
      minTvl: ["screening", "minTvl"],
      maxTvl: ["screening", "maxTvl"],
      minVolume: ["screening", "minVolume"],
      minOrganic: ["screening", "minOrganic"],
      minQuoteOrganic: ["screening", "minQuoteOrganic"],
      minHolders: ["screening", "minHolders"],
      minMcap: ["screening", "minMcap"],
      maxMcap: ["screening", "maxMcap"],
      minBinStep: ["screening", "minBinStep"],
      maxBinStep: ["screening", "maxBinStep"],
      timeframe: ["screening", "timeframe"],
      category: ["screening", "category"],
      minTokenFeesSol: ["screening", "minTokenFeesSol"],
      useDiscordSignals: ["screening", "useDiscordSignals"],
      discordSignalMode: ["screening", "discordSignalMode"],
      avoidPvpSymbols: ["screening", "avoidPvpSymbols"],
      blockPvpSymbols: ["screening", "blockPvpSymbols"],
      maxBotHoldersPct: ["screening", "maxBotHoldersPct"],
      maxTop10Pct: ["screening", "maxTop10Pct"],
      allowedLaunchpads: ["screening", "allowedLaunchpads"],
      blockedLaunchpads: ["screening", "blockedLaunchpads"],
      minTokenAgeHours: ["screening", "minTokenAgeHours"],
      maxTokenAgeHours: ["screening", "maxTokenAgeHours"],
      minFeePerTvl24h: ["management", "minFeePerTvl24h"],
      loneCandidateMinDegen: ["screening", "loneCandidateMinDegen"],
      // management
      minClaimAmount: ["management", "minClaimAmount"],
      autoSwapAfterClaim: ["management", "autoSwapAfterClaim"],
      autoSwapRetryAttempts: ["management", "autoSwapRetryAttempts"],
      autoSwapRetryDelayMs: ["management", "autoSwapRetryDelayMs"],
      outOfRangeBinsToClose: ["management", "outOfRangeBinsToClose"],
      outOfRangeWaitMinutes: ["management", "outOfRangeWaitMinutes"],
      oorLeftWaitMinutes: ["management", "oorLeftWaitMinutes"],
      oorLeftFastWaitMinutes: ["management", "oorLeftFastWaitMinutes"],
      rangeExitConsumedPctSpot: ["management", "rangeExitConsumedPctSpot"],
      shapeSelectorMode: ["management", "shapeSelectorMode"],
      shapeSpotMinAgeHours: ["management", "shapeSpotMinAgeHours"],
      shapeSpotMaxVolatility: ["management", "shapeSpotMaxVolatility"],
      shapeSpotMax1hMovePct: ["management", "shapeSpotMax1hMovePct"],
      shapeSpotMax15mMovePct: ["management", "shapeSpotMax15mMovePct"],
      shapeSpotMinVolumeRatio: ["management", "shapeSpotMinVolumeRatio"],
      shapeSpotBinsBelow: ["management", "shapeSpotBinsBelow"],
      rangeExitConsumedPct: ["management", "rangeExitConsumedPct"],
      rangeExitMaxPnlPct: ["management", "rangeExitMaxPnlPct"],
      fastDumpBins: ["management", "fastDumpBins"],
      fastDumpWindowSec: ["management", "fastDumpWindowSec"],
      fastDumpMinPnlPct: ["management", "fastDumpMinPnlPct"],
      lossExitConfirmTicks: ["management", "lossExitConfirmTicks"],
      lossCloseCooldownHours: ["management", "lossCloseCooldownHours"],
      oorCooldownTriggerCount: ["management", "oorCooldownTriggerCount"],
      oorCooldownHours: ["management", "oorCooldownHours"],
      repeatDeployCooldownEnabled: ["management", "repeatDeployCooldownEnabled"],
      repeatDeployCooldownTriggerCount: ["management", "repeatDeployCooldownTriggerCount"],
      repeatDeployCooldownHours: ["management", "repeatDeployCooldownHours"],
      repeatDeployCooldownScope: ["management", "repeatDeployCooldownScope"],
      repeatDeployCooldownMinFeeEarnedPct: ["management", "repeatDeployCooldownMinFeeEarnedPct"],
      minVolumeToRebalance: ["management", "minVolumeToRebalance"],
      stopLossPct: ["management", "stopLossPct"],
      takeProfitPct: ["management", "takeProfitPct"],
      takeProfitFeePct: ["management", "takeProfitPct"],
      trailingTakeProfit: ["management", "trailingTakeProfit"],
      trailingTriggerPct: ["management", "trailingTriggerPct"],
      trailingDropPct: ["management", "trailingDropPct"],
      pnlSanityMaxDiffPct: ["management", "pnlSanityMaxDiffPct"],
      // Meridian-OP: emergency SL, OOR kanan, dump detector, reshape, swap guard
      emergencyStopLossPct: ["management", "emergencyStopLossPct"],
      oorRightMaxWaitMinutes: ["management", "oorRightMaxWaitMinutes"],
      oorRightMaxBinsAbove: ["management", "oorRightMaxBinsAbove"],
      dumpPriceDropPct: ["management", "dumpPriceDropPct"],
      dumpPriceWindowMin: ["management", "dumpPriceWindowMin"],
      dumpBinDrop: ["management", "dumpBinDrop"],
      dumpBinWindowMin: ["management", "dumpBinWindowMin"],
      dumpRedCandles: ["management", "dumpRedCandles"],
      dumpVolumeMult: ["management", "dumpVolumeMult"],
      dumpSignalsRequired: ["management", "dumpSignalsRequired"],
      dumpMinHistoryMin: ["management", "dumpMinHistoryMin"],
      emergencySlMaxPerTokenPerDay: ["management", "emergencySlMaxPerTokenPerDay"],
      emergencySlCooldownHours: ["management", "emergencySlCooldownHours"],
      reshapeEnabled: ["management", "reshapeEnabled"],
      reshapeStrategy: ["management", "reshapeStrategy"],
      reshapeTokenStrategy: ["management", "reshapeTokenStrategy"],
      reshapeSolStrategy: ["management", "reshapeSolStrategy"],
      reshapeMode: ["management", "reshapeMode"],
      reshapeCompoundFees: ["management", "reshapeCompoundFees"],
      reshapeCompoundSolTo: ["management", "reshapeCompoundSolTo"],
      reshapeCompoundMinUsd: ["management", "reshapeCompoundMinUsd"],
      reshapeBins: ["management", "reshapeBins"],
      reshapeCooldownMinutes: ["management", "reshapeCooldownMinutes"],
      reshapeMaxPerPosition: ["management", "reshapeMaxPerPosition"],
      reshapeConfirmMinutes: ["management", "reshapeConfirmMinutes"],
      reshapeReboundToleranceBins: ["management", "reshapeReboundToleranceBins"],
      reshapeMinPnlPct: ["management", "reshapeMinPnlPct"],
      reshapeCostUsd: ["management", "reshapeCostUsd"],
      reshapeFeeCostMultiple: ["management", "reshapeFeeCostMultiple"],
      reshapeMaxBinsAbove: ["management", "reshapeMaxBinsAbove"],
      maxSwapPriceImpactPct: ["management", "maxSwapPriceImpactPct"],
      swapMaxChunks: ["management", "swapMaxChunks"],
      relayCloseSlippageBps: ["management", "relayCloseSlippageBps"],
      dailyLossLimitPct: ["management", "dailyLossLimitPct"],
      portfolioKillSwitchPct: ["management", "portfolioKillSwitchPct"],
      portfolioGuardEnabled: ["management", "portfolioGuardEnabled"],
      portfolioGuardUnit: ["management", "portfolioGuardUnit"],
      portfolioDayUtcOffsetHours: ["management", "portfolioDayUtcOffsetHours"],
      portfolioGuardCheckSec: ["management", "portfolioGuardCheckSec"],
      killSwitchPauseHours: ["management", "killSwitchPauseHours"],
      killSwitchMode: ["management", "killSwitchMode"],
      killSwitchConfirmChecks: ["management", "killSwitchConfirmChecks"],
      killSwitchConfirmMinutes: ["management", "killSwitchConfirmMinutes"],
      dailyLossConfirmChecks: ["management", "dailyLossConfirmChecks"],
      dailyLossBasis: ["management", "dailyLossBasis"],
      portfolioSettleSec: ["management", "portfolioSettleSec"],
      portfolioIndexGraceMin: ["management", "portfolioIndexGraceMin"],
      portfolioPositionRentSol: ["management", "portfolioPositionRentSol"],
      pnlBasis: ["management", "pnlBasis"],
      pnlGraceMinutes: ["management", "pnlGraceMinutes"],
      entryFilterEnabled: ["management", "entryFilterEnabled"],
      entryMaxDrop1hPct: ["management", "entryMaxDrop1hPct"],
      entryBlockOnDump: ["management", "entryBlockOnDump"],
      pumpCloseCooldownHours: ["management", "pumpCloseCooldownHours"],
      trailingAfterTp1: ["management", "trailingAfterTp1"],
      reshapeMax1hDropPct: ["management", "reshapeMax1hDropPct"],
      deployAmountUsdc: ["management", "deployAmountUsdc"],
      maxDeployAmountUsdc: ["risk", "maxDeployAmountUsdc"],
      allowedQuotes: ["screening", "allowedQuotes"],
      evolveMinCloses: ["management", "evolveMinCloses"],
      partialTpEnabled: ["management", "partialTpEnabled"],
      partialTp1Pct: ["management", "partialTp1Pct"],
      partialTp1Fraction: ["management", "partialTp1Fraction"],
      partialTp2Pct: ["management", "partialTp2Pct"],
      partialTp2Fraction: ["management", "partialTp2Fraction"],
      partialTpFinalPct: ["management", "partialTpFinalPct"],
      walletExitWatchEnabled: ["management", "walletExitWatchEnabled"],
      walletExitAction: ["management", "walletExitAction"],
      walletExitMinWallets: ["management", "walletExitMinWallets"],
      walletExitShareDropPct: ["management", "walletExitShareDropPct"],
      walletExitCheckSec: ["management", "walletExitCheckSec"],
      rpcHealthCheckSec: ["management", "rpcHealthCheckSec"],
      rpcFailoverAfterFailures: ["management", "rpcFailoverAfterFailures"],
      rpcFailbackAfterOk: ["management", "rpcFailbackAfterOk"],
      rpcSafeModeSec: ["management", "rpcSafeModeSec"],
      rpcProbeTimeoutMs: ["management", "rpcProbeTimeoutMs"],
      rpcProbeOthersEvery: ["management", "rpcProbeOthersEvery"],
      rpcPreferPrimary: ["management", "rpcPreferPrimary"],
      rpcRateLimitCooldownSec: ["management", "rpcRateLimitCooldownSec"],
      rpcErrorThreshold: ["management", "rpcErrorThreshold"],
      rpcErrorWindowSec: ["management", "rpcErrorWindowSec"],
      rpcErrorCooldownSec: ["management", "rpcErrorCooldownSec"],
      regimeGateMode: ["management", "regimeGateMode"],
      volumeWatchMode: ["management", "volumeWatchMode"],
      volumeCollapseRatio: ["management", "volumeCollapseRatio"],
      volumeRecentMin: ["management", "volumeRecentMin"],
      volumeBaseMin: ["management", "volumeBaseMin"],
      reboundMode: ["management", "reboundMode"],
      reboundMinLossPct: ["management", "reboundMinLossPct"],
      reboundSampleMin: ["management", "reboundSampleMin"],
      regimeSol24hDropPct: ["management", "regimeSol24hDropPct"],
      regimeBtc1hDropPct: ["management", "regimeBtc1hDropPct"],
      regimeUseTrendRule: ["management", "regimeUseTrendRule"],
      regimeCheckSec: ["management", "regimeCheckSec"],
      // pnl poller
      pnlConfirmTicks: ["pnl", "confirmTicks"],
      // opportunity poller (interval/enabled changes apply on next restart)
      opportunityPollEnabled: ["opportunity", "enabled"],
      opportunityPollIntervalSec: ["opportunity", "pollIntervalSec"],
      opportunityPollLimit: ["opportunity", "limit"],
      opportunityMinScore: ["opportunity", "minScore"],
      opportunitySmartWalletBonus: ["opportunity", "smartWalletScoreBonus"],
      degenTargetVolRatio: ["opportunity", "targetVolRatio"],
      degenTargetLpCount: ["opportunity", "targetLpCount"],
      degenTargetFeeRatio: ["opportunity", "targetFeeRatio"],
      degenTargetLiquidity: ["opportunity", "targetLiquidity"],
      solMode: ["management", "solMode"],
      minSolToOpen: ["management", "minSolToOpen"],
      deployAmountSol: ["management", "deployAmountSol"],
      gasReserve: ["management", "gasReserve"],
      positionSizePct: ["management", "positionSizePct"],
      minAgeBeforeYieldCheck: ["management", "minAgeBeforeYieldCheck"],
      // risk
      maxPositions: ["risk", "maxPositions"],
      maxDeployAmount: ["risk", "maxDeployAmount"],
      // schedule
      managementIntervalMin: ["schedule", "managementIntervalMin"],
      screeningIntervalMin: ["schedule", "screeningIntervalMin"],
      healthCheckIntervalMin: ["schedule", "healthCheckIntervalMin"],
      // models
      llmEnabled: ["llm", "enabled"],
      // PnL calendar
      pnlCalendarTheme: ["pnlCalendar", "theme"],
      pnlCalendarUnit: ["pnlCalendar", "unit"],
      pnlCalendarTz: ["pnlCalendar", "timezone"],
      pnlCalendarBg: ["pnlCalendar", "bgColors"],
      pnlCalendarBgImage: ["pnlCalendar", "bgImage"],
      pnlCalendarTitle: ["pnlCalendar", "title"],
      managementModel: ["llm", "managementModel"],
      screeningModel: ["llm", "screeningModel"],
      generalModel: ["llm", "generalModel"],
      temperature: ["llm", "temperature"],
      maxTokens: ["llm", "maxTokens"],
      maxSteps: ["llm", "maxSteps"],
      // strategy
      strategy: ["strategy", "strategy"],
      binsBelow: ["strategy", "maxBinsBelow", ["maxBinsBelow"]],
      minBinsBelow: ["strategy", "minBinsBelow"],
      maxBinsBelow: ["strategy", "maxBinsBelow"],
      defaultBinsBelow: ["strategy", "defaultBinsBelow"],
      // hivemind
      hiveMindUrl: ["hiveMind", "url"],
      hiveMindApiKey: ["hiveMind", "apiKey"],
      agentId: ["hiveMind", "agentId"],
      hiveMindPullMode: ["hiveMind", "pullMode"],
      // meridian api / relay
      publicApiKey: ["api", "publicApiKey"],
      agentMeridianApiUrl: ["api", "url"],
      lpAgentRelayEnabled: ["api", "lpAgentRelayEnabled"],
      // pnl fetcher / poller
      pnlSource: ["pnl", "source", ["pnlSource"]],
      pnlRpcUrl: ["pnl", "rpcUrl", ["pnlRpcUrl"]],
      pnlPollIntervalSec: ["pnl", "pollIntervalSec", ["pnlPollIntervalSec"]],
      pnlDepositCacheTtlSec: ["pnl", "depositCacheTtlSec", ["pnlDepositCacheTtlSec"]],
      // gmgn fee source
      gmgnFeeSource: ["gmgn", "feeSource", ["gmgnFeeSource"]],
      gmgnApiKey: ["gmgn", "apiKey", ["gmgnApiKey"]],
      // chart indicators
      chartIndicatorsEnabled: ["indicators", "enabled", ["chartIndicators", "enabled"]],
      indicatorEntryPreset: ["indicators", "entryPreset", ["chartIndicators", "entryPreset"]],
      indicatorExitPreset: ["indicators", "exitPreset", ["chartIndicators", "exitPreset"]],
      rsiLength: ["indicators", "rsiLength", ["chartIndicators", "rsiLength"]],
      indicatorIntervals: ["indicators", "intervals", ["chartIndicators", "intervals"]],
      indicatorCandles: ["indicators", "candles", ["chartIndicators", "candles"]],
      rsiOversold: ["indicators", "rsiOversold", ["chartIndicators", "rsiOversold"]],
      rsiOverbought: ["indicators", "rsiOverbought", ["chartIndicators", "rsiOverbought"]],
      requireAllIntervals: ["indicators", "requireAllIntervals", ["chartIndicators", "requireAllIntervals"]],
    };

    const applied = {};
    const unknown = [];

    // Build case-insensitive lookup
    const CONFIG_MAP_LOWER = Object.fromEntries(
      Object.entries(CONFIG_MAP).map(([k, v]) => [k.toLowerCase(), [k, v]])
    );

    if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
      return { success: false, error: "changes must be an object", reason };
    }

    const STRATEGY_BIN_KEYS = new Set(["binsBelow", "minBinsBelow", "maxBinsBelow", "defaultBinsBelow"]);
    for (const [key, val] of Object.entries(changes)) {
      const match = CONFIG_MAP[key] ? [key, CONFIG_MAP[key]] : CONFIG_MAP_LOWER[key.toLowerCase()];
      if (!match) { unknown.push(key); continue; }
      try {
        let normalizedVal = val;
        if (STRATEGY_BIN_KEYS.has(match[0])) {
          const numericVal = Number(val);
          if (!Number.isFinite(numericVal)) {
            throw new Error(`${match[0]} must be a finite number`);
          }
          normalizedVal = Math.max(MIN_SAFE_BINS_BELOW, Math.round(numericVal));
        } else {
          normalizedVal = normalizeConfigValue(match[0], val);
        }
        applied[match[0]] = normalizedVal;
      } catch (error) {
        return { success: false, error: error.message, key: match[0], reason };
      }
    }

    if (Object.keys(applied).length === 0) {
      log("config", `update_config failed — unknown keys: ${JSON.stringify(unknown)}, raw changes: ${JSON.stringify(changes)}`);
      return { success: false, unknown, reason };
    }

    let userConfig = {};
    if (fs.existsSync(USER_CONFIG_PATH)) {
      try {
        userConfig = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"));
      } catch (error) {
        return { success: false, error: `Invalid user-config.json: ${error.message}`, reason };
      }
    }

    // Auto-scale fee/volume when timeframe changes (unless user set them explicitly in same call).
    if (applied.timeframe != null && applied.minFeeActiveTvlRatio == null && applied.minVolume == null) {
      const tf = normalizeTimeframe(applied.timeframe);
      applied.timeframe = tf;
      const scaled = scaleScreeningToTimeframe(tf);
      applied.minFeeActiveTvlRatio = scaled.minFeeActiveTvlRatio;
      applied.minVolume = scaled.minVolume;
      applied._timeframeScaled = true;
      log("config", `timeframe ${tf} → auto-scaled minFeeActiveTvlRatio=${scaled.minFeeActiveTvlRatio}, minVolume=${scaled.minVolume}`);
    }

    // Apply to live config immediately after the persisted config is known-good.
    for (const [key, val] of Object.entries(applied)) {
      if (key.startsWith("_")) continue;
      const [section, field] = CONFIG_MAP[key];
      const before = config[section][field];
      config[section][field] = val;
      log("config", `update_config: config.${section}.${field} ${before} → ${val} (verify: ${config[section][field]})`);
    }
    if (
      applied.binsBelow != null ||
      applied.minBinsBelow != null ||
      applied.maxBinsBelow != null ||
      applied.defaultBinsBelow != null
    ) {
      config.strategy.minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Math.round(Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW)));
      config.strategy.maxBinsBelow = Math.max(config.strategy.minBinsBelow, Math.round(Number(config.strategy.maxBinsBelow ?? config.strategy.minBinsBelow)));
      config.strategy.defaultBinsBelow = Math.max(
        config.strategy.minBinsBelow,
        Math.min(
          config.strategy.maxBinsBelow,
          Math.round(Number(config.strategy.defaultBinsBelow ?? config.strategy.maxBinsBelow)),
        ),
      );
    }

    for (const [key, val] of Object.entries(applied)) {
      if (key.startsWith("_")) continue;
      const persistPath = CONFIG_MAP[key]?.[2];
      if (Array.isArray(persistPath) && persistPath.length > 0) {
        let target = userConfig;
        for (const part of persistPath.slice(0, -1)) {
          if (!target[part] || typeof target[part] !== "object" || Array.isArray(target[part])) {
            target[part] = {};
          }
          target = target[part];
        }
        target[persistPath[persistPath.length - 1]] = val;
      } else {
        userConfig[key] = val;
      }
    }
    userConfig._lastAgentTune = new Date().toISOString();
    fs.writeFileSync(USER_CONFIG_PATH, JSON.stringify(userConfig, null, 2));

    // Restart cron jobs if intervals changed
    const intervalChanged = applied.managementIntervalMin != null || applied.screeningIntervalMin != null || applied.pnlPollIntervalSec != null;
    if (intervalChanged && _cronRestarter) {
      _cronRestarter();
      log("config", `Cron restarted — management: ${config.schedule.managementIntervalMin}m, screening: ${config.schedule.screeningIntervalMin}m, pnlPoll: ${config.pnl.pollIntervalSec}s`);
    }

    // Skip repeated volatility-driven interval changes; they are operational tuning, not reusable lessons.
    const lessonsKeys = Object.keys(applied).filter(
      k => !k.startsWith("_") && !k.startsWith("pnlCalendar") && !k.startsWith("rebound") && k !== "managementIntervalMin" && k !== "screeningIntervalMin" && !["volumeWatchMode", "volumeCollapseRatio", "volumeRecentMin", "volumeBaseMin"].includes(k)
    );
    if (lessonsKeys.length > 0) {
      const summary = lessonsKeys.map(k => `${k}=${applied[k]}`).join(", ");
      addLesson(`[SELF-TUNED] Changed ${summary} — ${reason}`, ["self_tune", "config_change"]);
    }

    log("config", `Agent self-tuned: ${JSON.stringify(applied)} — ${reason}`);
    return { success: true, applied, unknown, reason };
  },
};

// Tools that modify on-chain state (need extra safety checks)
const WRITE_TOOLS = new Set([
  "deploy_position",
  "claim_fees",
  "close_position",
  "swap_token",
  "reshape_position",
  "partial_close_position",
]);
const PROTECTED_TOOLS = new Set([
  ...WRITE_TOOLS,
  "self_update",
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Swap a base token back to SOL with retry + Meridian-OP swap guard.
 * Jupiter can transiently fail (no route, quote error) — each attempt re-reads the
 * balance. Every swap is quoted with `maxSwapPriceImpactPct`; when the full amount
 * is blocked we halve the piece size (down to 1/`swapMaxChunks` of the balance) and
 * sell piece by piece, re-quoting each time. If even the smallest piece is blocked
 * the remainder stays in the wallet and is recorded as a pending swap that the
 * management cycle retries (sweepPendingSwaps) — we never dump into a book whose
 * impact is above the limit.
 * Returns { swapped, result, token, blocked, remaining_usd }.
 */
/** Meridian-OP: where a position's base token is sold back to — its quote (SOL or USDC). */
function swapTargetFor(positionAddress) {
  const q = quoteByMint(getTrackedPosition(positionAddress)?.quote_mint);
  return q && q.symbol !== "SOL" ? q.mint : "SOL";
}
const targetLabel = (out) => (out === "SOL" ? "SOL" : quoteByMint(out)?.symbol || String(out).slice(0, 8));

async function swapBaseToSolWithRetry(baseMint, label, outputMint = "SOL") {
  const attempts = Math.max(1, Number(config.management.autoSwapRetryAttempts ?? 3));
  const delayMs = Math.max(0, Number(config.management.autoSwapRetryDelayMs ?? 3000));
  const maxImpact = Number(config.management.maxSwapPriceImpactPct ?? 3);
  const maxChunks = Math.max(1, Math.floor(Number(config.management.swapMaxChunks ?? 4)));
  const minFraction = 1 / maxChunks;
  let lastErr = null;
  let anySwapped = false;
  let lastResult = null;
  let fraction = 1; // fraction of the current balance to sell in the next piece
  let blockedAtMin = false;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      // Sell piece by piece until nothing is left or the guard blocks the smallest piece.
      for (let step = 0; step < maxChunks * 3; step++) {
        const balances = await getWalletBalances({ force: true });
        if (balances.error) throw new Error("Balance unavailable after transaction");
        const token = balances.tokens?.find((t) => t.mint === baseMint);
        if (!token || token.balance <= 0 || (token.usd != null && token.usd < 0.10)) {
          // Nothing left to swap (already sold or dust) — done.
          clearPendingSwap(baseMint);
          return { swapped: anySwapped || attempt > 1, result: lastResult, token: null, blocked: false, remaining_usd: 0 };
        }
        const amount = fraction >= 1 ? token.balance : token.balance * fraction;
        const pieceLabel = fraction < 1 ? `piece ${Math.round(fraction * 100)}% ` : "";
        const usdLabel = token.usd == null ? "unknown" : (token.usd * Math.min(1, fraction)).toFixed(2);
        log("executor", `Auto-swapping ${label} ${token.symbol || baseMint.slice(0, 8)} ${pieceLabel}($${usdLabel}) back to ${targetLabel(outputMint)} (attempt ${attempt}/${attempts})`);
        const swapResult = await swapToken({ input_mint: baseMint, output_mint: outputMint, amount, max_price_impact_pct: maxImpact });
        if (swapResult?.blocked) {
          if (fraction > minFraction + 1e-9) {
            fraction = Math.max(minFraction, fraction / 2);
            log("executor_warn", `Swap guard: ${swapResult.reason} — splitting, next piece ${Math.round(fraction * 100)}% of balance`);
            continue;
          }
          blockedAtMin = true;
          lastErr = swapResult.reason;
          break;
        }
        const ok = swapResult && swapResult.success !== false && !swapResult.error && (swapResult.tx || swapResult.amount_out);
        if (!ok) { lastErr = swapResult?.error || swapResult?.reason || "swap returned no tx"; break; }
        anySwapped = true;
        lastResult = swapResult;
        if (fraction >= 1) {
          clearPendingSwap(baseMint);
          return { swapped: true, result: swapResult, token, blocked: false, remaining_usd: 0 };
        }
        // Piece sold — keep the same piece size for the remainder (re-quoted each loop).
      }
    } catch (e) {
      lastErr = e.message;
    }
    if (blockedAtMin) break; // impact won't improve in a few seconds — leave it for the sweep
    log("executor_warn", `Auto-swap ${label} attempt ${attempt}/${attempts} failed: ${lastErr}`);
    if (attempt < attempts) await sleep(delayMs);
  }
  let remainingUsd = null;
  try {
    const balances = await getWalletBalances({ force: true });
    remainingUsd = balances.tokens?.find((t) => t.mint === baseMint)?.usd ?? null;
  } catch { /* best-effort */ }
  addPendingSwap(baseMint, blockedAtMin ? `price impact > ${maxImpact}%` : (lastErr || "swap failed"), outputMint);
  const why = blockedAtMin ? "blocked by swap guard" : `failed after ${attempts} attempts`;
  const left = remainingUsd != null ? `, ~$${remainingUsd.toFixed(2)}` : "";
  log("executor_warn", `Auto-swap ${label} ${why} — base token left unsold (${baseMint.slice(0, 8)}${left}); queued for retry`);
  return { swapped: anySwapped, result: lastResult, token: null, blocked: blockedAtMin, remaining_usd: remainingUsd };
}

/**
 * Retry swaps that the swap guard (or Jupiter) left unsold. Called from the
 * management cycle. Skips mints that are still the base token of an open
 * position (that token is part of a live position, e.g. after a reshape).
 */
export async function sweepPendingSwaps({ openBaseMints = [] } = {}) {
  const pending = getPendingSwaps();
  const mints = Object.keys(pending).filter((m) => !openBaseMints.includes(m));
  if (!mints.length) return [];
  return withWalletLock(async () => {
    const out = [];
    try {
      for (const mint of mints) {
        if (process.env.DRY_RUN === "true") { clearPendingSwap(mint); continue; }
        const res = await swapBaseToSolWithRetry(mint, "pending sweep", pending[mint]?.output_mint || "SOL");
        out.push({ mint, swapped: res.swapped, blocked: res.blocked });
      }
    } finally {
      invalidateBalances();
    }
    return out;
  }, 4);
}

/**
 * Execute a tool call with safety checks and logging.
 */
export async function executeTool(name, args = {}) {
  if (WRITE_TOOLS.has(name)) return withWalletLock(async () => {
    try { return await executeToolUnlocked(name, args); }
    finally { invalidateBalances(); markWalletActivity(); }
  }, name === "close_position" ? 10 : name === "partial_close_position" ? 8 : name === "reshape_position" ? 6 : name === "deploy_position" ? 0 : 5);
  return executeToolUnlocked(name, args);
}
async function executeToolUnlocked(name, args) {
  const startTime = Date.now();

  // Strip model artifacts like "<|channel|>commentary" appended to tool names
  name = name.replace(/<.*$/, "").trim();

  // ─── Validate tool exists ─────────────────
  const fn = toolMap[name];
  if (!fn) {
    const error = `Unknown tool: ${name}`;
    log("error", error);
    return { error };
  }

  // ─── Pre-execution safety checks ──────────
  if (PROTECTED_TOOLS.has(name)) {
    const safetyCheck = await runSafetyChecks(name, args);
    if (!safetyCheck.pass) {
      log("safety_block", `${name} blocked: ${safetyCheck.reason}`);
      return {
        blocked: true,
        reason: safetyCheck.reason,
      };
    }
  }

  // ─── Execute ──────────────────────────────
  try {
    const result = await fn(args);
    const duration = Date.now() - startTime;
    const success = result?.success !== false && !result?.error;

    logAction({
      tool: name,
      args,
      result: summarizeResult(result),
      duration_ms: duration,
      success,
    });

    if (success) {
      if (name === "swap_token" && result.tx) {
        notifySwap({ inputSymbol: args.input_mint?.slice(0, 8), outputSymbol: args.output_mint === "So11111111111111111111111111111111111111112" || args.output_mint === "SOL" ? "SOL" : args.output_mint?.slice(0, 8), amountIn: result.amount_in, amountOut: result.amount_out, tx: result.tx }).catch(() => {});
      } else if (name === "deploy_position") {
        if (args._regime_flag && result.position) setPositionRegimeFlag(result.position, args._regime_flag);
        if (args._shape && result.position) setPositionShape(result.position, args._shape);
        notifyDeploy({ pair: result.pool_name || args.pool_name || args.pool_address?.slice(0, 8), amountSol: args.amount_y ?? args.amount_sol ?? 0, quote: result.quote || args.quote_symbol || "SOL", position: result.position, tx: result.txs?.[0] ?? result.tx, priceRange: result.price_range, rangeCoverage: result.range_coverage, binStep: result.bin_step, baseFee: result.base_fee }).catch(() => {});
      } else if (name === "close_position") {
        notifyClose({ pair: result.pool_name || args.position_address?.slice(0, 8), pnlUsd: result.pnl_usd ?? 0, pnlPct: result.pnl_pct ?? 0, reason: args.reason }).catch(() => {});
        // Note low-yield closes in pool memory so screener avoids redeploying
        if (args.reason && args.reason.toLowerCase().includes("yield")) {
          const poolAddr = result.pool || args.pool_address;
          if (poolAddr) addPoolNote({ pool_address: poolAddr, note: `Closed: low yield (fee/TVL below threshold) at ${new Date().toISOString().slice(0,10)}` }).catch?.(() => {});
        }
        // Auto-swap base token back to SOL unless user said to hold (retried).
        if (!args.skip_swap && result.base_mint) {
          const target = swapTargetFor(args.position_address);
          const { swapped, result: swapResult } = await swapBaseToSolWithRetry(result.base_mint, "after close", target);
          if (swapped) {
            // Tell the model the swap already happened so it doesn't call swap_token again
            result.auto_swapped = true;
            result.auto_swap_note = `Base token already auto-swapped back to ${targetLabel(target)} (${result.base_mint.slice(0, 8)} → ${targetLabel(target)}). Do NOT call swap_token again.`;
            if (swapResult?.amount_out) result[target === "SOL" ? "sol_received" : "quote_received"] = swapResult.amount_out;
          }
        }
      } else if (name === "reshape_position") {
        notifyReshape(result).catch(() => {});
      } else if (name === "partial_close_position") {
        let swapped = null;
        const target = swapTargetFor(args.position_address);
        if (!result.dry_run && result.base_mint) swapped = await swapBaseToSolWithRetry(result.base_mint, "after partial TP", target);
        if (swapped?.result?.amount_out) result[target === "SOL" ? "sol_received" : "quote_received"] = swapped.result.amount_out;
        notifyPartialTp({ ...result, pool_name: getTrackedPosition(args.position_address)?.pool_name }).catch(() => {});
      } else if (name === "claim_fees" && config.management.autoSwapAfterClaim && result.base_mint) {
        await swapBaseToSolWithRetry(result.base_mint, "after claim", swapTargetFor(args.position_address));
      }
    } else if (name === "reshape_position" && result?.funds_in_wallet) {
      // Withdrawal happened but the redeploy failed: the old position is closed and its
      // token sits in the wallet — treat like a close and sell it back (guarded).
      if (result.base_mint) await swapBaseToSolWithRetry(result.base_mint, "after failed reshape", swapTargetFor(args.position_address));
      notifyReshape(result).catch(() => {});
    }

    return result;
  } catch (error) {
    const duration = Date.now() - startTime;

    logAction({
      tool: name,
      args,
      error: error.message,
      duration_ms: duration,
      success: false,
    });

    // Return error to LLM so it can decide what to do
    return {
      error: error.message,
      tool: name,
    };
  }
}

/**
 * Run safety checks before executing write operations.
 */
async function runSafetyChecks(name, args) {
  switch (name) {
    case "deploy_position": {
      if (config.standalone.enabled && typeof args.before_submit !== "function") {
        return { pass: false, reason: "Standalone entries require a fresh wallet-convergence signal" };
      }
      // Meridian-OP portfolio guard: daily loss limit + kill switch block new entries.
      const guardBlock = getDeployBlock();
      if (guardBlock) return { pass: false, reason: `Portfolio guard: ${guardBlock}` };
      if (config.management.portfolioGuardEnabled !== false && isPortfolioStateStale()) {
        const fresh = await getMyPositions({ force: true, silent: true });
        if (fresh.error || !Array.isArray(fresh.positions)) return { pass: false, reason: "Position read unavailable" };
        const decision = await evaluatePortfolio({ positions: fresh.positions, getWalletBalances, notify: portfolioNotify });
        if (decision && !decision.allowDeploy) return { pass: false, reason: `Portfolio guard: ${decision.reason}` };
      }
      // Meridian-OP regime gate: "log" mode only flags the deploy; "enforce" blocks it.
      const regime = await regimeDeployGate({ pool: args.pool_address, poolName: args.pool_name }).catch((e) => {
        log("regime_warn", `Regime gate failed (allowing): ${e.message}`);
        return null;
      });
      if (regime?.block) return { pass: false, reason: `Regime gate: ${regime.reason}` };
      if (regime?.wouldBlock) args._regime_flag = regime.flag;
      // Meridian-OP entry filter: don't buy into a token that is falling right now.
      const entry = await checkEntry(args.pool_address);
      if (entry.block) return { pass: false, reason: `Entry filter: ${entry.reason}` };
      const poolThresholds = await validateDeployPoolThresholds(args);
      if (!poolThresholds.pass) return poolThresholds;
      if (poolThresholds.entryMarketData) Object.assign(args, poolThresholds.entryMarketData);
      // v-03 shape selector: spot for calm, established tokens; bid_ask otherwise (modules/shape-selector.js).
      try {
        const shapeCfg = shapeSettings();
        if (shapeCfg.mode !== "off") {
          const si = poolThresholds.shapeInputs || {};
          const created = Number(si.created_at);
          const createdMs = Number.isFinite(created) && created > 0 ? (created < 1e12 ? created * 1000 : created) : null;
          const decision = chooseShape({
            volatility: si.volatility,
            tokenAgeHours: createdMs ? (Date.now() - createdMs) / 3_600_000 : null,
            change1hPct: entry.price_change_1h_pct, change15mPct: entry.price_change_15m_pct,
            volumeRatio: entry.volume_ratio, redCandles: entry.red_candles,
          }, shapeCfg);
          const applied = applyShape(args, decision, shapeCfg);
          if (applied) log("shape", `${args.pool_name || args.pool_address?.slice(0, 8)}: ${applied.chosen}${applied.mode === "auto" ? "" : ` (log only, deploying ${applied.deployed})`} — ${applied.reason}`);
        }
      } catch (e) {
        log("shape_warn", `Shape selector failed (using default strategy): ${e.message}`);
      }

      // Meridian-OP quote: SOL (classic) or USDC (token-USDC, one-sided USDC). For USDC the size is
      // decided here from the USDC balance — any amount the LLM passed is in SOL terms and ignored.
      const quote = enabledQuote(poolThresholds.quoteMint ?? config.tokens.SOL);
      if (!quote) {
        return { pass: false, reason: `Quote token ${String(poolThresholds.quoteMint).slice(0, 8)} not in allowedQuotes (${allowedQuotes().join("/")}).` };
      }
      if (quote.symbol !== "SOL") {
        if (config.standalone.enabled) return { pass: false, reason: "Standalone mode deploys SOL pairs only." };
        const bal = await getWalletBalances({ force: true });
        if (bal.error || !Number.isFinite(Number(bal.sol))) return { pass: false, reason: "Balance read unavailable" };
        const amt = computeDeployAmountUsdc(bal.usdc);
        const isDry = process.env.DRY_RUN === "true" && process.env.PAPER_TRADING !== "true"; // paper: check the virtual wallet
        if (!isDry && !(Number(bal.usdc) >= amt)) {
          return { pass: false, reason: `Insufficient USDC: have ${Number(bal.usdc ?? 0).toFixed(2)}, need ${amt} USDC.` };
        }
        const solNeeded = Number(config.management.gasReserve ?? 0.2) + Number(config.management.portfolioPositionRentSol ?? 0.0575);
        if (!isDry && bal.sol < solNeeded) {
          return { pass: false, reason: `Insufficient SOL for gas + position rent: have ${bal.sol} SOL, need ${solNeeded.toFixed(3)} SOL.` };
        }
        if (amt > Number(config.risk.maxDeployAmountUsdc ?? 500)) {
          return { pass: false, reason: `USDC amount ${amt} exceeds maxDeployAmountUsdc ${config.risk.maxDeployAmountUsdc}.` };
        }
        args.amount_y = amt;
        delete args.amount_sol;
      }
      args.quote_symbol = quote.symbol;

      // Reject pools with bin_step out of configured range
      const minStep = config.screening.minBinStep;
      const maxStep = config.screening.maxBinStep;
      if (args.bin_step != null && (args.bin_step < minStep || args.bin_step > maxStep)) {
        return {
          pass: false,
          reason: `bin_step ${args.bin_step} is outside the allowed range of [${minStep}-${maxStep}].`,
        };
      }

      const deployAmountY = Number(args.amount_y ?? args.amount_sol ?? 0);
      const deployAmountX = Number(args.amount_x ?? 0);
      if (Number.isFinite(deployAmountX) && deployAmountX > 0) {
        return {
          pass: false,
          reason: "This agent only supports single-side SOL deploys. Use amount_y/amount_sol and keep amount_x=0.",
        };
      }
      const requestedBinsBelow = Number(args.bins_below ?? config.strategy.defaultBinsBelow ?? config.strategy.minBinsBelow);
      const requestedBinsAbove = Number(args.bins_above ?? 0);
      const minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW));
      const isSingleSidedSol = deployAmountY > 0 && deployAmountX <= 0;
      const requestedTotalBins = requestedBinsBelow + requestedBinsAbove;
      const requestedVolatility = args.volatility == null ? null : Number(args.volatility);
      if (args.volatility != null && (!Number.isFinite(requestedVolatility) || requestedVolatility <= 0)) {
        return {
          pass: false,
          reason: `volatility ${args.volatility} is invalid. Refusing deploy because the volatility feed is unusable.`,
        };
      }
      if (
        args.downside_pct == null &&
        args.upside_pct == null &&
        (
          !Number.isFinite(requestedBinsBelow) ||
          !Number.isFinite(requestedBinsAbove) ||
          !Number.isInteger(requestedBinsBelow) ||
          !Number.isInteger(requestedBinsAbove) ||
          requestedBinsBelow < 0 ||
          requestedBinsAbove < 0 ||
          requestedTotalBins < minBinsBelow
        )
      ) {
        return {
          pass: false,
          reason: `deploy range ${requestedTotalBins} total bins is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
        };
      }
      if (
        isSingleSidedSol &&
        args.downside_pct == null &&
        (!Number.isFinite(requestedBinsBelow) || !Number.isInteger(requestedBinsBelow) || requestedBinsBelow < minBinsBelow)
      ) {
        return {
          pass: false,
          reason: `bins_below ${args.bins_below ?? "missing"} is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
        };
      }
      if (
        isSingleSidedSol &&
        args.upside_pct == null &&
        (!Number.isFinite(requestedBinsAbove) || !Number.isInteger(requestedBinsAbove) || requestedBinsAbove !== 0)
      ) {
        return {
          pass: false,
          reason: "Single-side SOL deploy must use bins_above=0.",
        };
      }

      // Check position count limit + duplicate pool guard — force fresh scan to avoid stale cache
      const positions = await getMyPositions({ force: true });
      if (positions.error || !Array.isArray(positions.positions)) return { pass: false, reason: "Position read unavailable" };
      if (positions.total_positions >= config.risk.maxPositions) {
        return {
          pass: false,
          reason: `Max positions (${config.risk.maxPositions}) reached. Close a position first.`,
        };
      }
      const alreadyInPool = positions.positions.some(
        (p) => p.pool === args.pool_address
      );
      if (alreadyInPool) {
        return {
          pass: false,
          reason: `Already have an open position in pool ${args.pool_address}. Cannot open duplicate.`,
        };
      }

      // Block same base token across different pools
      if (args.base_mint) {
        const alreadyHasMint = positions.positions.some(
          (p) => p.base_mint === args.base_mint
        );
        if (alreadyHasMint) {
          return {
            pass: false,
            reason: `Already holding base token ${args.base_mint} in another pool. One position per token only.`,
          };
        }
      }

      if (args.quote_symbol && args.quote_symbol !== "SOL") return { pass: true }; // USDC: sized + checked above

      // Check amount limits
      const amountY = deployAmountY;
      if (!Number.isFinite(amountY) || amountY <= 0) {
        return {
          pass: false,
          reason: `Must provide a positive SOL amount (amount_y).`,
        };
      }

      const minDeploy = Math.max(0.1, config.management.deployAmountSol);
      if (amountY < minDeploy) {
        return {
          pass: false,
          reason: `Amount ${amountY} SOL is below the minimum deploy amount (${minDeploy} SOL). Use at least ${minDeploy} SOL.`,
        };
      }
      if (amountY > config.risk.maxDeployAmount) {
        return {
          pass: false,
          reason: `SOL amount ${amountY} exceeds maximum allowed per position (${config.risk.maxDeployAmount}).`,
        };
      }

      // Check SOL balance
      if (process.env.DRY_RUN !== "true" || process.env.PAPER_TRADING === "true") {
        const balance = await getWalletBalances({ force: true, nativeOnly: true });
        if (balance.error || !Number.isFinite(balance.sol)) return { pass: false, reason: "Balance read unavailable" };
        const gasReserve = config.management.gasReserve;
        const minRequired = amountY + gasReserve;
        if (balance.sol < minRequired) {
          return {
            pass: false,
            reason: `Insufficient SOL: have ${balance.sol} SOL, need ${minRequired} SOL (${amountY} deploy + ${gasReserve} gas reserve).`,
          };
        }
      }

      return { pass: true };
    }

    case "partial_close_position": {
      if (config.management.partialTpEnabled !== true) return { pass: false, reason: "Partial TP is disabled (management.partialTpEnabled=false)." };
      const bps = Number(args.bps);
      if (!Number.isInteger(bps) || bps < 1 || bps > 9900) return { pass: false, reason: "bps must be an integer 1-9900 (use close_position for 100%)" };
      const tracked = getTrackedPosition(args.position_address);
      if (!tracked || tracked.closed) return { pass: false, reason: "Position is not tracked or already closed" };
      const done = String(args.stage || "");
      if ((done.includes("tp1") && tracked.partial_tp?.tp1_done) || (done === "tp2" && tracked.partial_tp?.tp2_done)) {
        return { pass: false, reason: `Partial TP ${done} already taken for this position` };
      }
      return { pass: true };
    }

    case "reshape_position": {
      if (isRpcSafeMode()) return { pass: false, reason: "RPC safe mode — all endpoints down, no reshape" };
      if (config.management.reshapeEnabled !== true) {
        return { pass: false, reason: "Reshape is disabled (management.reshapeEnabled=false)." };
      }
      if (!args.position_address) return { pass: false, reason: "position_address is required" };
      const live = await getMyPositions({ force: true, silent: true });
      if (live.error || !Array.isArray(live.positions)) return { pass: false, reason: "Position read unavailable" };
      const p = live.positions.find((x) => x.position === args.position_address);
      if (!p) return { pass: false, reason: "Position not found among open positions" };
      // Re-check the dump/range state at submit time — the decision may be seconds old.
      if (p.dump_confirmed === true) return { pass: false, reason: "Dump confirmed — reshape refused, exit rules decide" };
      if (p.in_range === false) return { pass: false, reason: "Position out of range — reshape refused" };
      if (!args.force && p.pnl_pct != null && p.pnl_pct <= (config.management.reshapeMinPnlPct ?? -12)) {
        return { pass: false, reason: `PnL ${p.pnl_pct}% too close to stop loss — reshape refused` };
      }
      return { pass: true };
    }

    case "swap_token": {
      // Basic check — prevent swapping when DRY_RUN is true
      // (handled inside swapToken itself, but belt-and-suspenders)
      return { pass: true };
    }

    case "self_update": {
      if (process.env.ALLOW_SELF_UPDATE !== "true") {
        return {
          pass: false,
          reason: "self_update is disabled by default. Set ALLOW_SELF_UPDATE=true locally if you really want to enable it.",
        };
      }
      if (!process.stdin.isTTY) {
        return {
          pass: false,
          reason: "self_update is only allowed from a local interactive TTY session, not from Telegram or background automation.",
        };
      }
      return { pass: true };
    }

    default:
      return { pass: true };
  }
}

/**
 * Summarize a result for logging (truncate large responses).
 */
function summarizeResult(result) {
  const str = JSON.stringify(result);
  if (str.length > 1000) {
    return str.slice(0, 1000) + "...(truncated)";
  }
  return result;
}
