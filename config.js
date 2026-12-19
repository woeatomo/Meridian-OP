import fs from "fs";
import { REPO_ROOT, repoPath } from "./repo-root.js";
import { readEndpointsFile } from "./modules/rpc-endpoints-file.js";
import { getScreeningDefaultsForTimeframe, normalizeTimeframe, scaleScreeningToTimeframe, TIMEFRAME_SCREENING_SCALES } from "./screening-scales.js";

export { REPO_ROOT, repoPath, getScreeningDefaultsForTimeframe, normalizeTimeframe, scaleScreeningToTimeframe, TIMEFRAME_SCREENING_SCALES };

const USER_CONFIG_PATH = repoPath("user-config.json");
const DEFAULT_HIVEMIND_URL = "https://api.agentmeridian.xyz";
const DEFAULT_AGENT_MERIDIAN_API_URL = "https://api.agentmeridian.xyz/api";
const DEFAULT_AGENT_MERIDIAN_PUBLIC_KEY = "bWVyaWRpYW4taXMtdGhlLWJlc3QtYWdlbnRz";
const DEFAULT_HIVEMIND_API_KEY = DEFAULT_AGENT_MERIDIAN_PUBLIC_KEY;

const u = fs.existsSync(USER_CONFIG_PATH)
  ? JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"))
  : {};
export const MIN_SAFE_BINS_BELOW = 35;

function numericConfig(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const legacyBinsBelow = numericConfig(u.binsBelow);
const configuredMinBinsBelow = numericConfig(u.minBinsBelow) ?? MIN_SAFE_BINS_BELOW;
const configuredMaxBinsBelow = numericConfig(u.maxBinsBelow)
  ?? (legacyBinsBelow != null ? Math.max(legacyBinsBelow, configuredMinBinsBelow) : 69);
const configuredDefaultBinsBelow = numericConfig(u.defaultBinsBelow) ?? legacyBinsBelow ?? configuredMaxBinsBelow;
const strategyMinBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Math.round(configuredMinBinsBelow));
const strategyMaxBinsBelow = Math.max(strategyMinBinsBelow, Math.round(configuredMaxBinsBelow));
const strategyDefaultBinsBelow = Math.max(
  strategyMinBinsBelow,
  Math.min(strategyMaxBinsBelow, Math.round(configuredDefaultBinsBelow)),
);

// Apply wallet/RPC from user-config if not already in env
if (u.rpcUrl)    process.env.RPC_URL            ||= u.rpcUrl;
if (u.walletKey) process.env.WALLET_PRIVATE_KEY ||= u.walletKey;
if (u.llmModel)  process.env.LLM_MODEL          ||= u.llmModel;
if (u.llmBaseUrl) process.env.LLM_BASE_URL      ||= u.llmBaseUrl;
if (u.llmApiKey)  process.env.LLM_API_KEY       ||= u.llmApiKey;
if (u.dryRun !== undefined) process.env.DRY_RUN ||= String(u.dryRun);
if (u.publicApiKey) process.env.PUBLIC_API_KEY ||= u.publicApiKey;
if (u.agentMeridianApiUrl) process.env.AGENT_MERIDIAN_API_URL ||= u.agentMeridianApiUrl;
if (u.telegramChatId) process.env.TELEGRAM_CHAT_ID ||= String(u.telegramChatId);

// Meridian-OP: rpc-endpoints.json is the single place for RPC settings. When neither
// .env nor user-config sets RPC_URL, the first enabled endpoint becomes RPC_URL (and its
// "ws" the monitor websocket), so every module that reads RPC_URL keeps working.
// modules/rpc-health.js then fails over across the whole list.
{
  const rpcFile = readEndpointsFile(repoPath("rpc-endpoints.json"));
  if (rpcFile.error) console.warn(`[config] rpc-endpoints.json unreadable: ${rpcFile.error}`);
  // Tools that still read HELIUS_API_KEY (e.g. the setup wizard) get the file's Helius key.
  if (rpcFile.heliusApiKey && !process.env.HELIUS_API_KEY) process.env.HELIUS_API_KEY = rpcFile.heliusApiKey;
  const first = rpcFile.list[0];
  if (!process.env.RPC_URL && first) {
    process.env.RPC_URL = first.url;
    process.env.RPC_URL_FROM_FILE = "1";
    if (first.ws && !process.env.MONITOR_WS_URL && !u.monitorWsUrl) process.env.MONITOR_WS_URL = first.ws;
  }
}

const indicatorUserConfig = u.chartIndicators ?? {};

// Optional standalone GMGN config file (mirrors user-config layering)
const GMGN_CONFIG_PATH = repoPath("gmgn-config.json");
const gmgnUserConfig = fs.existsSync(GMGN_CONFIG_PATH)
  ? JSON.parse(fs.readFileSync(GMGN_CONFIG_PATH, "utf8"))
  : {};
if (gmgnUserConfig.apiKey || u.gmgnApiKey) {
  process.env.GMGN_API_KEY ||= gmgnUserConfig.apiKey || u.gmgnApiKey;
}

function nonEmptyString(...values) {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

export const config = {
  // Meridian-OP: paper trading (modules/paper.js) — virtual wallet, simulated positions, never signs.
  paper: {
    enabled:       u.paperTrading === true || process.env.PAPER_TRADING === "true",
    startSol:      u.paperStartSol      ?? 2,
    startUsdc:     u.paperStartUsdc     ?? 100,
    txFeeSol:      u.paperTxFeeSol      ?? 0.0002, // per simulated transaction
    swapCostPct:   u.paperSwapCostPct   ?? 0.5,    // token -> quote on withdraw/close
    feeMultiplier: u.paperFeeMultiplier ?? 1,      // scales the fee estimate (pool fees/TVL)
    // v-03: "active" = fee hanya untuk likuiditas di sekitar active bin (fee/active TVL × nilai dalam
    // ±feeActiveBins bin). "position" = model lama (fee/TVL pool × seluruh nilai posisi — terlalu optimis untuk bid-ask).
    feeModel:      u.paperFeeModel      ?? "active",
    feeActiveBins: u.paperFeeActiveBins ?? 5,
  },
  // Telegram /pnl calendar image (modules/pnl-calendar.js).
  pnlCalendar: {
    theme:    u.pnlCalendarTheme   ?? "midnight", // midnight | ocean | sunset | aurora | gold | carbon | light
    unit:     u.pnlCalendarUnit    ?? "USD",      // USD | SOL
    timezone: u.pnlCalendarTz      ?? "Asia/Jakarta",
    bgColors: u.pnlCalendarBg      ?? "",         // custom gradient, e.g. "#0f2027,#2c5364"
    bgImage:  u.pnlCalendarBgImage ?? "",         // png/jpg path (relative to repo), set by /pnlbg
    title:    u.pnlCalendarTitle   ?? "Meridian",
  },
  // Standalone is the default. Shadow mode never submits transactions.
  standalone: {
    enabled: u.standaloneEnabled !== false && !(u.paperTrading === true || process.env.PAPER_TRADING === "true"), // paper trading runs the legacy loop
    shadow: u.shadowMode !== false,
    monitorRpcUrl: nonEmptyString(process.env.MONITOR_RPC_URL, u.monitorRpcUrl, process.env.RPC_URL),
    monitorWsUrl: nonEmptyString(process.env.MONITOR_WS_URL, u.monitorWsUrl),
    balanceRpcUrl: nonEmptyString(process.env.BALANCE_RPC_URL, u.balanceRpcUrl, process.env.RPC_URL),
    fallbackRpcUrl: nonEmptyString(process.env.FALLBACK_RPC_URL, u.fallbackRpcUrl),
    walletAddress: nonEmptyString(process.env.WALLET_ADDRESS, u.walletAddress),
    walletThreshold: u.walletThreshold ?? 2,
    windowSec: u.walletWindowSec ?? 120,
    screeningDeadlineSec: u.screeningDeadlineSec ?? 120,
    retrySec: u.screeningRetrySec ?? 15,
    reconcileSec: u.walletReconcileSec ?? 30,
    minDepositSol: u.minSmartWalletDepositSol ?? 0.1,
    maxPriceMovePct: u.maxEntryPriceMovePct ?? 5,
    cooldownSec: u.walletSignalCooldownSec ?? 300,
    maxPendingTransactions: u.maxPendingWalletTransactions ?? 1000,
    walletGroups: u.walletGroups ?? {},
  },
  // ─── Risk Limits ─────────────────────────
  risk: {
    maxPositions:    u.maxPositions    ?? 3,
    maxDeployAmount: u.maxDeployAmount ?? 50,
    maxDeployAmountUsdc: u.maxDeployAmountUsdc ?? 500, // Meridian-OP: cap per USDC position
  },

  // ─── Pool Screening Thresholds ───────────
  screening: {
    excludeHighSupplyConcentration: u.excludeHighSupplyConcentration ?? true,
    minFeeActiveTvlRatio: u.minFeeActiveTvlRatio ?? 0.05,
    minTvl:            u.minTvl            ?? 10_000,
    maxTvl:            u.maxTvl !== undefined ? u.maxTvl : 150_000,
    minVolume:         u.minVolume         ?? 500,
    minOrganic:        u.minOrganic        ?? 60,
    minQuoteOrganic:   u.minQuoteOrganic   ?? 60,
    // Meridian-OP: quote tokens we LP against, one-sided. ["SOL"] (default) or ["SOL","USDC"] / ["USDC"].
    allowedQuotes:     Array.isArray(u.allowedQuotes) && u.allowedQuotes.length ? u.allowedQuotes : ["SOL"],
    minHolders:        u.minHolders        ?? 500,
    minMcap:           u.minMcap           ?? 150_000,
    maxMcap:           u.maxMcap           ?? 10_000_000,
    minBinStep:        u.minBinStep        ?? 80,
    maxBinStep:        u.maxBinStep        ?? 125,
    timeframe:         u.timeframe         ?? "5m",
    category:          u.category          ?? "trending",
    minTokenFeesSol:   u.minTokenFeesSol   ?? 30,  // global fees paid (priority+jito tips). below = bundled/scam
    useDiscordSignals: u.useDiscordSignals ?? false,
    discordSignalMode: u.discordSignalMode ?? "merge", // merge | only
    avoidPvpSymbols:   u.avoidPvpSymbols   ?? true, // avoid exact-symbol rivals with real active pools
    blockPvpSymbols:   u.blockPvpSymbols   ?? false, // hard-filter PVP rivals before the LLM sees them
    maxBotHoldersPct:  u.maxBotHoldersPct  ?? 30,  // max bot holder addresses % (Jupiter audit)
    maxTop10Pct:       u.maxTop10Pct       ?? 60,  // max top 10 holders concentration
    loneCandidateMinDegen: u.loneCandidateMinDegen ?? 50, // degen score that lets a SOLO candidate deploy without a narrative
    allowedLaunchpads: u.allowedLaunchpads ?? [],  // allow-list launchpads, [] = no allow-list
    blockedLaunchpads:  u.blockedLaunchpads  ?? [],  // e.g. ["letsbonk.fun", "pump.fun"]
    minTokenAgeHours:   u.minTokenAgeHours   ?? null, // null = no minimum
    maxTokenAgeHours:   u.maxTokenAgeHours   ?? null, // null = no maximum
  },

  // ─── Position Management ────────────────
  management: {
    minClaimAmount:        u.minClaimAmount        ?? 5,
    autoSwapAfterClaim:    u.autoSwapAfterClaim    ?? false,
    autoSwapRetryAttempts: u.autoSwapRetryAttempts ?? 3,    // retries for base→SOL auto-swap on Jupiter failure
    autoSwapRetryDelayMs:  u.autoSwapRetryDelayMs  ?? 3000, // delay between auto-swap retries
    outOfRangeBinsToClose: u.outOfRangeBinsToClose ?? 10,
    outOfRangeWaitMinutes: u.outOfRangeWaitMinutes ?? 30,
    oorCooldownTriggerCount: u.oorCooldownTriggerCount ?? 3,
    oorCooldownHours:       u.oorCooldownHours       ?? 12,
    repeatDeployCooldownEnabled: u.repeatDeployCooldownEnabled ?? true,
    repeatDeployCooldownTriggerCount: u.repeatDeployCooldownTriggerCount ?? 3,
    repeatDeployCooldownHours: u.repeatDeployCooldownHours ?? 12,
    repeatDeployCooldownScope: u.repeatDeployCooldownScope ?? "token", // pool | token | both
    repeatDeployCooldownMinFeeEarnedPct: u.repeatDeployCooldownMinFeeEarnedPct ?? u.repeatDeployCooldownMinFeeYieldPct ?? 0,
    minVolumeToRebalance:  u.minVolumeToRebalance  ?? 1000,
    stopLossPct:           u.stopLossPct           ?? -15,
    // Meridian-OP: Emergency SL — hanya aktif bila dump terkonfirmasi (exit-rules.js).
    emergencyStopLossPct:  u.emergencyStopLossPct  ?? -10,
    // Meridian-OP v-03: exit berbasis RANGE (exit-rules Rule 7). Di bid-ask SOL-only PnL baru anjlok
    // di dasar range (range 50 bin: dasar range ≈ −14%), jadi SL −15% baru jalan setelah OOR kiri.
    // Tutup saat active bin sudah memakan >= X% range dari atas (dan PnL <= rangeExitMaxPnlPct). 0 = mati.
    rangeExitConsumedPct:  u.rangeExitConsumedPct  ?? 70,
    rangeExitMaxPnlPct:    u.rangeExitMaxPnlPct    ?? 0,
    // Meridian-OP v-03: dump cepat (exit-rules Rule 8) — active bin turun >= N bin dalam M detik
    // DAN PnL <= fastDumpMinPnlPct -> close tanpa menunggu dump_confirmed (yang butuh 10-15 mnt). 0 = mati.
    fastDumpBins:          u.fastDumpBins          ?? 8,
    fastDumpWindowSec:     u.fastDumpWindowSec     ?? 60,
    fastDumpMinPnlPct:     u.fastDumpMinPnlPct     ?? -1,
    // Meridian-OP v-03: exit rugi (SL, Emergency SL, range, dump cepat, OOR kiri) cukup N tick (default 1);
    // TP / trailing / partial tetap pakai pnlConfirmTicks.
    lossExitConfirmTicks:  u.lossExitConfirmTicks  ?? 1,
    // Meridian-OP v-03: OOR kiri (posisi penuh token) ditutup setelah N menit (dulu ikut outOfRangeWaitMinutes 30).
    // OOR kiri (posisi penuh token): tunggu oorLeftWaitMinutes (30) kalau harga turun pelan, oorLeftFastWaitMinutes (10)
    // kalau candle bergerak kencang (dump terkonfirmasi / bin turun >= dumpBinDrop dalam 10 mnt / harga <= -dumpPriceDropPct
    // dalam 15 mnt). Status "kencang" dikunci sampai posisi kembali in range. Dicek tiap tick poller (3 dtk), bukan per 10 mnt.
    oorLeftWaitMinutes:    u.oorLeftWaitMinutes    ?? 30,
    oorLeftFastWaitMinutes: u.oorLeftFastWaitMinutes ?? 10,
    // v-03: range stop khusus posisi spot (PnL spot turun lebih cepat: 50% range ≈ −7,7%).
    rangeExitConsumedPctSpot: u.rangeExitConsumedPctSpot ?? 45,
    // v-03: shape selector (modules/shape-selector.js) — "off" | "log" | "auto".
    shapeSelectorMode:      u.shapeSelectorMode      ?? "auto",
    shapeSpotMinAgeHours:   u.shapeSpotMinAgeHours   ?? 24,
    shapeSpotMaxVolatility: u.shapeSpotMaxVolatility ?? 2.5,
    shapeSpotMax1hMovePct:  u.shapeSpotMax1hMovePct  ?? 5,
    shapeSpotMax15mMovePct: u.shapeSpotMax15mMovePct ?? 3,
    shapeSpotMinVolumeRatio: u.shapeSpotMinVolumeRatio ?? 0.7,
    shapeSpotBinsBelow:     u.shapeSpotBinsBelow     ?? 35,
    // Meridian-OP v-03: cooldown pool + token setelah SATU exit rugi (SL/emergency/range/dump cepat). 0 = mati.
    lossCloseCooldownHours: u.lossCloseCooldownHours ?? 24,
    takeProfitPct:         u.takeProfitPct         ?? u.takeProfitFeePct ?? 5,
    // Meridian-OP: OOR kanan (pump di atas range) — guard untuk HOLD bila PnL minus.
    oorRightMaxWaitMinutes: u.oorRightMaxWaitMinutes ?? 240,
    oorRightMaxBinsAbove:   u.oorRightMaxBinsAbove   ?? 25,
    // Meridian-OP: Dump detector (modules/dump-detector.js) — 2 dari 3 sinyal = dump terkonfirmasi.
    dumpPriceDropPct:       u.dumpPriceDropPct       ?? 5,   // sinyal A: harga turun >= X% ...
    dumpPriceWindowMin:     u.dumpPriceWindowMin     ?? 15,  // ... dalam N menit
    dumpBinDrop:            u.dumpBinDrop            ?? 8,   // sinyal B: active bin turun >= X bin ...
    dumpBinWindowMin:       u.dumpBinWindowMin       ?? 10,  // ... dalam N menit
    dumpRedCandles:         u.dumpRedCandles         ?? 3,   // sinyal C: N candle 5m merah ...
    dumpVolumeMult:         u.dumpVolumeMult         ?? 2,   // ... + volume > X kali rata-rata
    dumpSignalsRequired:    u.dumpSignalsRequired    ?? 2,
    dumpMinHistoryMin:      u.dumpMinHistoryMin      ?? 2,   // riwayat minimal sebelum sinyal A/B dipercaya
    // Meridian-OP: max Emergency SL per token per hari -> cooldown token.
    emergencySlMaxPerTokenPerDay: u.emergencySlMaxPerTokenPerDay ?? 2,
    emergencySlCooldownHours:     u.emergencySlCooldownHours     ?? 24,
    // Meridian-OP: entry filter (modules/entry-filter.js) + pump-close cooldown.
    deployAmountUsdc:        u.deployAmountUsdc        ?? 25,   // min USDC per token-USDC position
    entryFilterEnabled:      u.entryFilterEnabled      ?? true,
    entryMaxDrop1hPct:       u.entryMaxDrop1hPct       ?? 10,   // no entry if price fell >= X% in 1h
    entryBlockOnDump:        u.entryBlockOnDump        ?? true, // no entry during a 15m dump
    pumpCloseCooldownHours:  u.pumpCloseCooldownHours  ?? 2,    // pool+token cooldown after a pump close
    // Meridian-OP: trailing TP only arms after partial TP1 (when partial TP is on).
    trailingAfterTp1:        u.trailingAfterTp1        ?? true,
    // Meridian-OP: evolveThresholds waits for this many closed positions.
    evolveMinCloses:         u.evolveMinCloses         ?? 20,
    // Meridian-OP: Reshape (modules/reshape-manager.js) — satu arah ke bawah, Spot -> Bid-Ask.
    reshapeEnabled:         u.reshapeEnabled         ?? false,
    reshapeMax1hDropPct:    u.reshapeMax1hDropPct    ?? 8,     // no reshape when price fell >= X% in 1h
    reshapeStrategy:        u.reshapeStrategy        ?? "bid_ask", // legacy alias for reshapeTokenStrategy
    reshapeTokenStrategy:   u.reshapeTokenStrategy   ?? u.reshapeStrategy ?? "bid_ask", // token above price
    reshapeSolStrategy:     u.reshapeSolStrategy     ?? "spot",    // SOL below price (reshapeMode "full" only)
    reshapeCompoundFees:    u.reshapeCompoundFees    ?? true,         // token_only reshape: claim fees and put them back in
    reshapeCompoundSolTo:   u.reshapeCompoundSolTo   ?? "spot_below", // SOL fee: "spot_below" (into SOL bins, spot) | "wallet"
    reshapeCompoundMinUsd:  u.reshapeCompoundMinUsd  ?? null,         // min unclaimed fees to compound (null = 2x reshapeCostUsd)
    reshapeMode:            u.reshapeMode            ?? "token_only", // "token_only": same position, only token bins re-shaped | "full": new position, re-centred
    reshapeBins:            u.reshapeBins            ?? 10,   // trigger: price N bins below the low; also min token-side width
    reshapeCooldownMinutes: u.reshapeCooldownMinutes ?? 45,
    reshapeMaxPerPosition:  u.reshapeMaxPerPosition  ?? 3,
    reshapeConfirmMinutes:  u.reshapeConfirmMinutes  ?? 2,   // kondisi reshape harus bertahan N menit (hysteresis)
    reshapeReboundToleranceBins: u.reshapeReboundToleranceBins ?? 2, // > low 10 mnt + X bin = rebound, jangan reshape
    reshapeMinPnlPct:       u.reshapeMinPnlPct       ?? -12, // di bawah ini biarkan SL yang memutuskan
    reshapeCostUsd:         u.reshapeCostUsd         ?? 0.25,// estimasi biaya tx reshape (rent posisi kembali)
    reshapeFeeCostMultiple: u.reshapeFeeCostMultiple ?? 2,   // fee posisi harus >= X * biaya reshape
    reshapeMaxBinsAbove:    u.reshapeMaxBinsAbove    ?? 69,  // batas bin sisi token di atas harga
    // Meridian-OP: Swap guard (modules/swap-guard.js)
    maxSwapPriceImpactPct:  u.maxSwapPriceImpactPct  ?? 3,
    swapMaxChunks:          u.swapMaxChunks          ?? 4,   // pecah swap sampai N bagian bila impact tinggi
    relayCloseSlippageBps:  u.relayCloseSlippageBps  ?? 1000,// zap-out relay (dulu hardcode 5000 = 50%)
    // Meridian-OP: Portfolio guard (modules/portfolio-guard.js)
    dailyLossLimitPct:      u.dailyLossLimitPct      ?? -5,
    portfolioKillSwitchPct: u.portfolioKillSwitchPct ?? -10,
    portfolioGuardEnabled:  u.portfolioGuardEnabled  ?? true,
    portfolioGuardUnit:     u.portfolioGuardUnit     ?? "sol",  // "sol" | "usd" — ekuitas diukur dalam satuan ini
    portfolioDayUtcOffsetHours: u.portfolioDayUtcOffsetHours ?? 7, // hari trading = WIB
    portfolioGuardCheckSec: u.portfolioGuardCheckSec ?? 60,     // evaluasi dari poller maks tiap N detik
    killSwitchPauseHours:   u.killSwitchPauseHours   ?? 24,
    killSwitchMode:         u.killSwitchMode         ?? "log", // "off" | "log" (only logs a would-trip) | "enforce" (closes all + pauses)
    killSwitchConfirmChecks: u.killSwitchConfirmChecks ?? 3,  // drawdown must hold N consecutive checks ...
    killSwitchConfirmMinutes: u.killSwitchConfirmMinutes ?? 3, // ... spanning at least M minutes
    dailyLossConfirmChecks: u.dailyLossConfirmChecks ?? 2,
    dailyLossBasis:         u.dailyLossBasis         ?? "realized", // "realized": only closed positions count | "equity": open positions marked to market
    portfolioSettleSec:     u.portfolioSettleSec     ?? 120,   // skip equity checks right after a transaction
    portfolioIndexGraceMin: u.portfolioIndexGraceMin ?? 10,    // new position not yet listed by Meteora -> skip, not a loss
    portfolioPositionRentSol: u.portfolioPositionRentSol ?? 0.0575, // fallback rent per position if the on-chain read fails
    pnlBasis:               u.pnlBasis               ?? "own_sol", // "own_sol": PnL % = absolute SOL PnL / SOL committed (not diluted by reshape) | "meteora": legacy
    pnlGraceMinutes:        u.pnlGraceMinutes        ?? 3,         // PnL rules ignore a position for N minutes after deploy/reshape
    // Meridian-OP: Partial TP (modules/partial-tp.js). Saat aktif, TP penuh pindah ke partialTpFinalPct.
    partialTpEnabled:       u.partialTpEnabled       ?? false,
    partialTp1Pct:          u.partialTp1Pct          ?? 5,
    partialTp1Fraction:     u.partialTp1Fraction     ?? 0.5,
    partialTp2Pct:          u.partialTp2Pct          ?? 10,
    partialTp2Fraction:     u.partialTp2Fraction     ?? 0.25,
    partialTpFinalPct:      u.partialTpFinalPct      ?? 20,
    // Meridian-OP: Smart Wallet Exit Watch (modules/wallet-exit-watch.js) — standalone entries.
    walletExitWatchEnabled: u.walletExitWatchEnabled ?? true,
    walletExitAction:       u.walletExitAction       ?? "close", // "close" | "log"
    walletExitMinWallets:   u.walletExitMinWallets   ?? 2,
    walletExitShareDropPct: u.walletExitShareDropPct ?? 50,
    walletExitCheckSec:     u.walletExitCheckSec     ?? 60,
    // Meridian-OP: RPC failover (modules/rpc-health.js). Cadangan = FALLBACK_RPC_URL / fallbackRpcUrl.
    rpcHealthCheckSec:        u.rpcHealthCheckSec        ?? 15,
    rpcFailoverAfterFailures: u.rpcFailoverAfterFailures ?? 2,
    rpcFailbackAfterOk:       u.rpcFailbackAfterOk       ?? 3,
    rpcSafeModeSec:           u.rpcSafeModeSec           ?? 60,
    rpcProbeTimeoutMs:        u.rpcProbeTimeoutMs        ?? 8000,
    rpcProbeOthersEvery:      u.rpcProbeOthersEvery      ?? 4,    // probe endpoint cadangan tiap N tick (hemat kredit)
    rpcPreferPrimary:         u.rpcPreferPrimary         ?? true, // kembali ke RPC_URL setelah sehat lagi
    rpcRateLimitCooldownSec:  u.rpcRateLimitCooldownSec  ?? 60,   // HTTP 429 -> istirahatkan endpoint
    rpcErrorThreshold:        u.rpcErrorThreshold        ?? 3,    // error 5xx/timeout dalam window -> pindah
    rpcErrorWindowSec:        u.rpcErrorWindowSec        ?? 30,
    rpcErrorCooldownSec:      u.rpcErrorCooldownSec      ?? 120,
    // Meridian-OP: rebound score (modules/rebound-score.js) — "off" | "log". Log only: never changes exits.
    reboundMode:            u.reboundMode            ?? "log",
    reboundMinLossPct:      u.reboundMinLossPct      ?? 1,     // score/sample once PnL <= -X%
    reboundSampleMin:       u.reboundSampleMin       ?? 5,     // min minutes between samples per position
    // Meridian-OP: volume watch (modules/volume-watch.js) — "off" | "log". Log only: never changes exits.
    volumeWatchMode:        u.volumeWatchMode        ?? "log",
    volumeCollapseRatio:    u.volumeCollapseRatio    ?? 0.3,   // last-hour volume < 30% of the 4h before
    volumeRecentMin:        u.volumeRecentMin        ?? 60,
    volumeBaseMin:          u.volumeBaseMin          ?? 240,
    // Meridian-OP: Regime gate (modules/regime-runner.js) — "off" | "log" | "enforce".
    regimeGateMode:         u.regimeGateMode         ?? "log",
    regimeSol24hDropPct:    u.regimeSol24hDropPct    ?? -10,
    regimeBtc1hDropPct:     u.regimeBtc1hDropPct     ?? -5,
    regimeUseTrendRule:     u.regimeUseTrendRule     ?? false, // EMA200 trend rule (bisa blok berminggu-minggu)
    regimeCheckSec:         u.regimeCheckSec         ?? 300,   // cache data market
    maxHoldMinutes:         u.maxHoldMinutes         ?? 2880,
    minFeePerTvl24h:       u.minFeePerTvl24h       ?? 7,
    minAgeBeforeYieldCheck: u.minAgeBeforeYieldCheck ?? 60, // minutes before low yield can trigger close
    minSolToOpen:          u.minSolToOpen          ?? 0.55,
    deployAmountSol:       u.deployAmountSol       ?? 0.5,
    gasReserve:            u.gasReserve            ?? 0.2,
    positionSizePct:       u.positionSizePct       ?? 0.35,
    // Trailing take-profit
    trailingTakeProfit:    u.trailingTakeProfit    ?? true,
    trailingTriggerPct:    u.trailingTriggerPct    ?? 3,    // activate trailing at X% PnL
    trailingDropPct:       u.trailingDropPct       ?? 1.5,  // close when drops X% from peak
    pnlSanityMaxDiffPct:   u.pnlSanityMaxDiffPct   ?? 5,    // max allowed diff between reported and derived pnl % before ignoring a tick
    // SOL mode — positions, PnL, and balances reported in SOL instead of USD
    solMode:               u.solMode               ?? false,
  },

  // ─── Strategy Mapping ───────────────────
  strategy: {
    strategy:     u.strategy     ?? "bid_ask",
    minBinsBelow: strategyMinBinsBelow,
    maxBinsBelow: strategyMaxBinsBelow,
    defaultBinsBelow: strategyDefaultBinsBelow,
  },

  // ─── Scheduling ─────────────────────────
  schedule: {
    managementIntervalMin:  u.managementIntervalMin  ?? 10,
    screeningIntervalMin:   u.screeningIntervalMin   ?? 30,
    healthCheckIntervalMin: u.healthCheckIntervalMin ?? 60,
  },

  // ─── LLM Settings ──────────────────────
  llm: {
    // Meridian-OP: false = rules only, no LLM call anywhere (screening picks by rule, chat replies with a notice).
    enabled: process.env.LLM_ENABLED === "false" ? false : (u.llmEnabled ?? true) !== false,
    temperature: u.temperature ?? 0.15,
    maxTokens:   u.maxTokens   ?? 8192,
    maxSteps:    u.maxSteps    ?? 20,
    managementModel: u.managementModel ?? process.env.LLM_MODEL ?? "deepseek/deepseek-v4.1-flash-1017",
    screeningModel:  u.screeningModel  ?? process.env.LLM_MODEL ?? "deepseek/deepseek-v4.1-flash-1017",
    generalModel:    u.generalModel    ?? process.env.LLM_MODEL ?? "deepseek/deepseek-v4.1-flash-1017",
    // Meridian-OP (P0/P1): reasoning effort per peran, DeepSeek V4.1 Flash via OpenRouter.
    reasoningEffortScreener: u.reasoningEffortScreener ?? "high",
    reasoningEffortManager:  u.reasoningEffortManager  ?? "low",
    reasoningEffortGeneral:  u.reasoningEffortGeneral  ?? "low",
    // Pin provider ke DeepSeek langsung, jangan dilempar ke provider pihak ketiga.
    // OpenRouter routing: [] = let OpenRouter pick any tool-capable provider (recommended).
    // Set e.g. ["deepseek"] to prefer a provider; llmAllowFallbacks:false pins strictly to it.
    llmProviderOrder: u.llmProviderOrder ?? [],
    llmAllowFallbacks: u.llmAllowFallbacks ?? true,
  },

  // ─── Darwinian Signal Weighting ───────
  darwin: {
    enabled:        u.darwinEnabled     ?? true,
    windowDays:     u.darwinWindowDays  ?? 60,
    recalcEvery:    u.darwinRecalcEvery ?? 5,    // recalc every N closes
    boostFactor:    u.darwinBoost       ?? 1.05,
    decayFactor:    u.darwinDecay       ?? 0.95,
    weightFloor:    u.darwinFloor       ?? 0.3,
    weightCeiling:  u.darwinCeiling     ?? 2.5,
    minSamples:     u.darwinMinSamples  ?? 10,
  },

  // ─── Common Token Mints ────────────────
  tokens: {
    SOL:  "So11111111111111111111111111111111111111112",
    USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    USDT: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  },

  // ─── HiveMind ─────────────────────────
  hiveMind: {
    url: nonEmptyString(u.hiveMindUrl, DEFAULT_HIVEMIND_URL),
    apiKey: nonEmptyString(u.hiveMindApiKey, process.env.HIVEMIND_API_KEY, DEFAULT_HIVEMIND_API_KEY),
    agentId: u.agentId ?? null,
    pullMode: u.hiveMindPullMode ?? "auto",
  },

  api: {
    url: nonEmptyString(u.agentMeridianApiUrl, process.env.AGENT_MERIDIAN_API_URL, DEFAULT_AGENT_MERIDIAN_API_URL),
    publicApiKey: nonEmptyString(u.publicApiKey, process.env.PUBLIC_API_KEY, DEFAULT_AGENT_MERIDIAN_PUBLIC_KEY),
    lpAgentRelayEnabled: u.lpAgentRelayEnabled ?? false,
  },

  // ─── PnL fetcher / poller (public infra: Meteora APIs) ──
  pnl: {
    // Position discovery, value, fees, and PnL come from the Meteora portfolio
    // + /pnl APIs — no per-tick on-chain reads, so the poller stays cheap.
    // "rpc" keeps the on-chain engine (DLMM SDK + Jupiter) available as an
    // explicit opt-in.
    rpcUrl: nonEmptyString(u.pnlRpcUrl, process.env.PNL_RPC_URL, process.env.RPC_URL, "https://api.mainnet-beta.solana.com"),
    source: nonEmptyString(u.pnlSource, process.env.PNL_SOURCE, "meteora"), // meteora | rpc
    pollIntervalSec: Number(u.pnlPollIntervalSec ?? 3),
    depositCacheTtlSec: Number(u.pnlDepositCacheTtlSec ?? 300),
    // Consecutive confirming polls required before a peak is raised or an exit fires.
    // At a 3s poll cadence, 2 ticks ≈ 3-6s — filters single-tick noise without the
    // old fixed 15s setTimeout recheck.
    confirmTicks: Number(u.pnlConfirmTicks ?? 2),
  },

  // ─── Opportunity poller (catches strong pools between screening cycles) ──
  opportunity: {
    enabled: u.opportunityPollEnabled ?? true,
    pollIntervalSec: Number(u.opportunityPollIntervalSec ?? 45),
    limit: Number(u.opportunityPollLimit ?? 10),
    // Pre-gate: only trigger the full deploy decision when the best candidate's
    // Degen Score (0..100) clears this bar — avoids running screening every 45s.
    minScore: Number(u.opportunityMinScore ?? 40),
    // A smart wallet (from the agentmeridian server) sitting on the pool LOWERS the
    // effective minScore by this much — a strong signal nudges a borderline pool through.
    smartWalletScoreBonus: Number(u.opportunitySmartWalletBonus ?? 20),
    // Degen Score targets (each sub-score saturates at its target). Tune to calibrate.
    // Inputs are normalized to a fixed 30m reference window, so these are timeframe-independent.
    targetVolRatio: Number(u.degenTargetVolRatio ?? 20),     // (30m) volume/active_tvl for full trading sub-score
    targetLpCount: Number(u.degenTargetLpCount ?? 40),       // (30m) unique_lps + positions_created for full LP sub-score
    targetFeeRatio: Number(u.degenTargetFeeRatio ?? 0.20),   // (30m) fee/active_tvl for full fee sub-score (tune per timeframe; fees don't normalize as cleanly as volume)
    // active_tvl ($) for full liquidity sub-score. NOT timeframe-scaled. Set near your
    // active-TVL floor (≈ minTvl) so it acts as a dust floor, not a stretch goal — the
    // screening minTvl filter already removes tiny pools.
    targetLiquidity: Number(u.degenTargetLiquidity ?? 20000),
  },

  // ─── GMGN (fee source for minTokenFeesSol gate) ──────────────
  gmgn: {
    apiKey: nonEmptyString(gmgnUserConfig.apiKey, u.gmgnApiKey, process.env.GMGN_API_KEY),
    baseUrl: nonEmptyString(gmgnUserConfig.baseUrl, u.gmgnBaseUrl, "https://openapi.gmgn.ai"),
    requestDelayMs: Number(gmgnUserConfig.requestDelayMs ?? u.gmgnRequestDelayMs ?? 2500),
    maxRetries: Number(gmgnUserConfig.maxRetries ?? u.gmgnMaxRetries ?? 2),
    // gmgn = use GMGN total_fee for global_fees_sol; jupiter = legacy Jupiter fees
    feeSource: nonEmptyString(gmgnUserConfig.feeSource, u.gmgnFeeSource, "gmgn"),
  },

  jupiter: {
    // Internal Jupiter Ultra settings; override by env only, do not expose in user-config.
    apiKey: process.env.JUPITER_API_KEY ?? "",
    referralAccount:
      process.env.JUPITER_REFERRAL_ACCOUNT ??
      "9MzhDUnq3KxecyPzvhguQMMPbooXQ3VAoCMPDnoijwey",
    referralFeeBps: Number(
      process.env.JUPITER_REFERRAL_FEE_BPS ?? 0, // Meridian-OP: no referral fee by default
    ),
  },

  indicators: {
    enabled: indicatorUserConfig.enabled ?? false,
    entryPreset: indicatorUserConfig.entryPreset ?? "supertrend_break",
    exitPreset: indicatorUserConfig.exitPreset ?? "supertrend_break",
    rsiLength: indicatorUserConfig.rsiLength ?? 2,
    intervals: Array.isArray(indicatorUserConfig.intervals)
      ? indicatorUserConfig.intervals
      : ["5_MINUTE"],
    candles: indicatorUserConfig.candles ?? 298,
    rsiOversold: indicatorUserConfig.rsiOversold ?? 30,
    rsiOverbought: indicatorUserConfig.rsiOverbought ?? 80,
    requireAllIntervals: indicatorUserConfig.requireAllIntervals ?? false,
  },
};

// Shadow applies to every existing transaction path, including CLI commands.
if (config.standalone.enabled && config.standalone.shadow) process.env.DRY_RUN = "true";
// Paper trading never signs: it rides on DRY_RUN, so every real transaction path stays a no-op.
if (config.paper.enabled) { process.env.DRY_RUN = "true"; process.env.PAPER_TRADING = "true"; }

/**
 * Compute the optimal deploy amount for a given wallet balance.
 * Scales position size with wallet growth (compounding).
 *
 * Formula: clamp(deployable × positionSizePct, floor=deployAmountSol, ceil=maxDeployAmount)
 *
 * Examples (defaults: gasReserve=0.2, positionSizePct=0.35, floor=0.5):
 *   0.8 SOL wallet → 0.6 SOL deploy  (floor)
 *   2.0 SOL wallet → 0.63 SOL deploy
 *   3.0 SOL wallet → 0.98 SOL deploy
 *   4.0 SOL wallet → 1.33 SOL deploy
 */
export function computeDeployAmount(walletSol) {
  const reserve  = config.management.gasReserve      ?? 0.2;
  const pct      = config.management.positionSizePct ?? 0.35;
  const floor    = config.management.deployAmountSol;
  const ceil     = config.risk.maxDeployAmount;
  const deployable = Math.max(0, walletSol - reserve);
  const dynamic    = deployable * pct;
  const result     = Math.min(ceil, Math.max(floor, dynamic));
  return parseFloat(result.toFixed(2));
}

/**
 * Reload user-config.json and apply updated screening thresholds to the
 * in-memory config object. Called after threshold evolution so the next
 * agent cycle uses the evolved values without a restart.
 */
export function reloadScreeningThresholds() {
  try {
    if (!fs.existsSync(USER_CONFIG_PATH)) return;
    const fresh = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"));
    const s = config.screening;
    if (fresh.minFeeActiveTvlRatio != null) s.minFeeActiveTvlRatio = fresh.minFeeActiveTvlRatio;
    if (fresh.minTokenFeesSol  != null) s.minTokenFeesSol  = fresh.minTokenFeesSol;
    if (fresh.maxTop10Pct      != null) s.maxTop10Pct      = fresh.maxTop10Pct;
    if (fresh.useDiscordSignals !== undefined) s.useDiscordSignals = fresh.useDiscordSignals;
    if (fresh.discordSignalMode != null) s.discordSignalMode = fresh.discordSignalMode;
    if (fresh.excludeHighSupplyConcentration !== undefined) s.excludeHighSupplyConcentration = fresh.excludeHighSupplyConcentration;
    if (fresh.minOrganic     != null) s.minOrganic     = fresh.minOrganic;
    if (fresh.minQuoteOrganic != null) s.minQuoteOrganic = fresh.minQuoteOrganic;
    if (Array.isArray(fresh.allowedQuotes) && fresh.allowedQuotes.length) s.allowedQuotes = fresh.allowedQuotes;
    if (fresh.minHolders     != null) s.minHolders     = fresh.minHolders;
    if (fresh.minMcap        != null) s.minMcap        = fresh.minMcap;
    if (fresh.maxMcap        != null) s.maxMcap        = fresh.maxMcap;
    if (fresh.minTvl         != null) s.minTvl         = fresh.minTvl;
    if (fresh.maxTvl         !== undefined) s.maxTvl   = fresh.maxTvl;
    if (fresh.minVolume      != null) s.minVolume      = fresh.minVolume;
    if (fresh.minBinStep     != null) s.minBinStep     = fresh.minBinStep;
    if (fresh.maxBinStep     != null) s.maxBinStep     = fresh.maxBinStep;
    if (fresh.timeframe         != null) s.timeframe         = fresh.timeframe;
    if (fresh.category          != null) s.category          = fresh.category;
    if (fresh.minTokenAgeHours  !== undefined) s.minTokenAgeHours = fresh.minTokenAgeHours;
    if (fresh.maxTokenAgeHours  !== undefined) s.maxTokenAgeHours = fresh.maxTokenAgeHours;
    if (fresh.avoidPvpSymbols   !== undefined) s.avoidPvpSymbols = fresh.avoidPvpSymbols;
    if (fresh.blockPvpSymbols   !== undefined) s.blockPvpSymbols = fresh.blockPvpSymbols;
    if (fresh.maxBotHoldersPct  != null) s.maxBotHoldersPct = fresh.maxBotHoldersPct;
    if (fresh.allowedLaunchpads !== undefined) s.allowedLaunchpads = fresh.allowedLaunchpads;
    if (fresh.blockedLaunchpads !== undefined) s.blockedLaunchpads = fresh.blockedLaunchpads;
    const minBinsBelow = numericConfig(fresh.minBinsBelow) ?? config.strategy.minBinsBelow;
    const maxBinsBelow = numericConfig(fresh.maxBinsBelow) ?? numericConfig(fresh.binsBelow) ?? config.strategy.maxBinsBelow;
    const defaultBinsBelow = numericConfig(fresh.defaultBinsBelow) ?? numericConfig(fresh.binsBelow) ?? config.strategy.defaultBinsBelow ?? maxBinsBelow;
    config.strategy.minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Math.round(minBinsBelow));
    config.strategy.maxBinsBelow = Math.max(config.strategy.minBinsBelow, Math.round(maxBinsBelow));
    config.strategy.defaultBinsBelow = Math.max(
      config.strategy.minBinsBelow,
      Math.min(config.strategy.maxBinsBelow, Math.round(defaultBinsBelow)),
    );
  } catch { /* ignore */ }
}
