import {
  Connection,
  Keypair,
  PublicKey,
  SystemInstruction,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import BN from "bn.js";
import bs58 from "bs58";
import { enabledQuote, allowedQuotes, computeDeployAmountUsdc, toRawAmount, isSolQuote } from "../modules/quote.js";
import { config, computeDeployAmount, MIN_SAFE_BINS_BELOW } from "../config.js";
import { log } from "../logger.js";
import {
  trackPosition,
  markOutOfRange,
  markInRange,
  recordClaim,
  recordClose,
  getTrackedPosition,
  minutesOutOfRange,
  syncOpenPositions,
  setPositionLineage,
  setTriggerWallets,
  setPartialTpState,
  recordInPlaceReshape,
} from "../state.js";
import { recordPerformance } from "../lessons.js";
import { isBaseMintOnCooldown, isPoolOnCooldown } from "../pool-memory.js";
import { normalizeMint } from "./wallet.js";
import { appendDecision } from "../decision-log.js";
import { agentMeridianJson, getAgentIdForRequests, getAgentMeridianHeaders } from "./agent-meridian.js";
import { getAndClearStagedSignals } from "../signal-tracker.js";
import { computePositions, fetchDlmmPnlForPool } from "./pnl.js";
import { annotatePositions } from "../modules/position-annotate.js";
import { rpcConnection } from "../modules/rpc-health.js";
import { planReshapeRange, nextPnlFactor } from "../modules/reshape-manager.js";
import { isPaper, paperOpen, paperPositionRows, paperClaim, paperWithdraw, isPaperPosition, feeRatePerMinFromPool, feeActiveRatePerMinFromPool } from "../modules/paper.js";
import { priceBalances } from "../standalone/balances.js";

// ─── Lazy SDK loader ───────────────────────────────────────────
// @meteora-ag/dlmm → @coral-xyz/anchor uses CJS directory imports
// that break in ESM on Node 24. Dynamic import defers loading until
// an actual on-chain call is needed (never triggered in dry-run).
let _DLMM = null;
let _StrategyType = null;
let _getBinIdFromPrice = null;
let _getPriceOfBinByBinId = null;
let _getBinArrayKeysCoverage = null;
let _getBinArrayIndexesCoverage = null;
let _deriveBinArrayBitmapExtension = null;
let _isOverflowDefaultBinArrayBitmap = null;
let _BIN_ARRAY_FEE = null;
let _BIN_ARRAY_BITMAP_FEE = null;

async function getDLMM() {
  if (!_DLMM) {
    const mod = await import("@meteora-ag/dlmm");
    _DLMM = mod.default;
    _StrategyType = mod.StrategyType;
    _getBinIdFromPrice = mod.default?.getBinIdFromPrice;
    _getPriceOfBinByBinId = mod.getPriceOfBinByBinId;
    _getBinArrayKeysCoverage = mod.getBinArrayKeysCoverage;
    _getBinArrayIndexesCoverage = mod.getBinArrayIndexesCoverage;
    _deriveBinArrayBitmapExtension = mod.deriveBinArrayBitmapExtension;
    _isOverflowDefaultBinArrayBitmap = mod.isOverflowDefaultBinArrayBitmap;
    _BIN_ARRAY_FEE = mod.BIN_ARRAY_FEE;
    _BIN_ARRAY_BITMAP_FEE = mod.BIN_ARRAY_BITMAP_FEE;
  }
  return {
    DLMM: _DLMM,
    StrategyType: _StrategyType,
    getBinIdFromPrice: _getBinIdFromPrice,
    getPriceOfBinByBinId: _getPriceOfBinByBinId,
    getBinArrayKeysCoverage: _getBinArrayKeysCoverage,
    getBinArrayIndexesCoverage: _getBinArrayIndexesCoverage,
    deriveBinArrayBitmapExtension: _deriveBinArrayBitmapExtension,
    isOverflowDefaultBinArrayBitmap: _isOverflowDefaultBinArrayBitmap,
    BIN_ARRAY_FEE: _BIN_ARRAY_FEE,
    BIN_ARRAY_BITMAP_FEE: _BIN_ARRAY_BITMAP_FEE,
  };
}

// ─── Lazy wallet/connection init ──────────────────────────────
// Avoids crashing on import when WALLET_PRIVATE_KEY is not yet set
// (e.g. during screening-only tests).
let _connection = null;
let _wallet = null;

function getConnection() {
  // Meridian-OP: active endpoint from the RPC health monitor (primary / fallback).
  return rpcConnection("confirmed");
}

function getWallet() {
  if (!_wallet) {
    if (!process.env.WALLET_PRIVATE_KEY) {
      throw new Error("WALLET_PRIVATE_KEY not set");
    }
    _wallet = Keypair.fromSecretKey(bs58.decode(process.env.WALLET_PRIVATE_KEY));
    log("init", `Wallet: ${_wallet.publicKey.toString()}`);
  }
  return _wallet;
}

function shouldUseLpAgentRelay() {
  return !config.standalone.enabled && !!config.api.lpAgentRelayEnabled;
}

function shouldUseLpAgentRelayForDeploy() {
  // Zap-in relay is intentionally disabled; deploys use the local Meteora SDK path.
  return false;
}

function signSerializedTransaction(serialized, wallet) {
  const bytes = Buffer.from(serialized, "base64");
  try {
    const versioned = VersionedTransaction.deserialize(bytes);
    versioned.sign([wallet]);
    return Buffer.from(versioned.serialize()).toString("base64");
  } catch {
    const legacy = Transaction.from(bytes);
    legacy.partialSign(wallet);
    return legacy
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64");
  }
}

function deserializeSignedTransaction(signedBase64) {
  const bytes = Buffer.from(signedBase64, "base64");
  try {
    return VersionedTransaction.deserialize(bytes);
  } catch {
    return Transaction.from(bytes);
  }
}

function getStaticAccountKeyStrings(tx) {
  if (tx instanceof VersionedTransaction) {
    return tx.message.staticAccountKeys.map((key) => key.toString());
  }
  return tx.compileMessage().accountKeys.map((key) => key.toString());
}

function getTransactionInstructions(tx) {
  if (!(tx instanceof VersionedTransaction)) return tx.instructions;

  const keys = tx.message.staticAccountKeys;
  return tx.message.compiledInstructions
    .map((ix) => {
      const programId = keys[ix.programIdIndex];
      if (!programId) return null;
      const indexes = ix.accountKeyIndexes || ix.accounts || [];
      const accounts = indexes
        .map((accountIndex) => keys[accountIndex])
        .filter(Boolean);
      return new TransactionInstruction({
        programId,
        keys: accounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })),
        data: Buffer.from(ix.data),
      });
    })
    .filter(Boolean);
}

function assertNoUnsafeSystemTransfer(tx, wallet, allowedDestinations = []) {
  const owner = wallet.publicKey.toString();
  const allowed = new Set(allowedDestinations.filter(Boolean).map(String));

  for (const ix of getTransactionInstructions(tx)) {
    if (!ix.programId.equals(SystemProgram.programId)) continue;

    let type = null;
    try {
      type = SystemInstruction.decodeInstructionType(ix);
    } catch {
      continue;
    }
    if (type !== "Transfer" && type !== "TransferWithSeed") continue;

    const decoded = type === "Transfer"
      ? SystemInstruction.decodeTransfer(ix)
      : SystemInstruction.decodeTransferWithSeed(ix);
    const source = decoded.fromPubkey?.toString();
    const destination = decoded.toPubkey?.toString();
    if (source === owner && !allowed.has(destination)) {
      throw new Error(
        `Relay transaction contains direct SOL transfer from owner to ${destination?.slice(0, 8) || "unknown"}.`,
      );
    }
  }
}

function signSerializedTransactions(serializedTxs, wallet) {
  return (serializedTxs || [])
    .filter((entry) => typeof entry === "string" && entry.length > 0)
    .map((entry) => signSerializedTransaction(entry, wallet));
}

async function signAndSimulateRelayTransactions(serializedTxs, wallet, {
  label,
  allowedDebitMints = [],
  allowedSystemTransferDestinations = [],
  maxSolLoss = 0.05,
  requiredStaticAccounts = [],
} = {}) {
  const signed = [];
  const owner = wallet.publicKey.toString();
  const allowedMints = new Set(allowedDebitMints.filter(Boolean).map(String));
  const maxLamportLoss = Math.floor(Number(maxSolLoss) * 1e9);

  for (const [index, serialized] of (serializedTxs || []).entries()) {
    if (typeof serialized !== "string" || serialized.length === 0) continue;

    const signedBase64 = signSerializedTransaction(serialized, wallet);
    const tx = deserializeSignedTransaction(signedBase64);
    assertNoUnsafeSystemTransfer(tx, wallet, allowedSystemTransferDestinations);
    const staticKeys = getStaticAccountKeyStrings(tx);
    for (const account of requiredStaticAccounts.filter(Boolean)) {
      if (!staticKeys.includes(String(account))) {
        throw new Error(`Relay ${label || "transaction"} ${index + 1} missing required account ${String(account).slice(0, 8)}.`);
      }
    }

    const ownerIndex = staticKeys.indexOf(owner);
    const simulation = await getConnection().simulateTransaction(tx, {
      sigVerify: false,
      replaceRecentBlockhash: false,
    });
    const value = simulation.value;
    if (value.err) {
      throw new Error(`Relay ${label || "transaction"} ${index + 1} simulation failed: ${JSON.stringify(value.err)}`);
    }

    if (ownerIndex >= 0 && value.preBalances?.[ownerIndex] != null && value.postBalances?.[ownerIndex] != null) {
      const lamportDelta = value.postBalances[ownerIndex] - value.preBalances[ownerIndex];
      if (lamportDelta < -maxLamportLoss) {
        throw new Error(
          `Relay ${label || "transaction"} ${index + 1} would debit ${(Math.abs(lamportDelta) / 1e9).toFixed(6)} SOL from owner.`,
        );
      }
    }

    const preByMint = new Map();
    for (const balance of value.preTokenBalances || []) {
      if (balance.owner !== owner) continue;
      preByMint.set(balance.mint, BigInt(balance.uiTokenAmount?.amount || "0"));
    }
    for (const balance of value.postTokenBalances || []) {
      if (balance.owner !== owner) continue;
      const preAmount = preByMint.get(balance.mint) ?? 0n;
      const postAmount = BigInt(balance.uiTokenAmount?.amount || "0");
      if (postAmount < preAmount && !allowedMints.has(balance.mint)) {
        throw new Error(
          `Relay ${label || "transaction"} ${index + 1} would debit unrelated token mint ${balance.mint}.`,
        );
      }
      preByMint.delete(balance.mint);
    }
    for (const [mint, preAmount] of preByMint) {
      if (preAmount > 0n && !allowedMints.has(mint)) {
        throw new Error(`Relay ${label || "transaction"} ${index + 1} would close/debit unrelated token mint ${mint}.`);
      }
    }

    signed.push(signedBase64);
  }

  return signed;
}

function normalizeExecutionSignatures(result) {
  const signatures = [];
  const seen = new Set();
  for (const value of []
    .concat(result?.signatures || [])
    .concat(result?.result?.txHashes || [])
    .concat(result?.result?.signatures || [])
    .concat(result?.result?.signature ? [result.result.signature] : [])) {
    if (typeof value !== "string" || !value) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    signatures.push(value);
  }
  return signatures;
}

const METEORA_INIT_BIN_ARRAY_DISCRIMINATOR = Buffer.from([35, 86, 19, 185, 78, 212, 75, 211]).toString("hex");
const METEORA_INIT_BITMAP_EXTENSION_DISCRIMINATOR = Buffer.from([47, 157, 226, 180, 12, 240, 33, 71]).toString("hex");

function getDlmmProgramId() {
  return new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
}

function formatSolFee(value) {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number.toFixed(8).replace(/0+$/, "").replace(/\.$/, "") : "unknown";
}

async function assertRangeDoesNotRequireBinArrayInitialization(pool, minBinId, maxBinId) {
  const {
    getBinArrayKeysCoverage,
    getBinArrayIndexesCoverage,
    deriveBinArrayBitmapExtension,
    isOverflowDefaultBinArrayBitmap,
    BIN_ARRAY_FEE,
    BIN_ARRAY_BITMAP_FEE,
  } = await getDLMM();

  if (!getBinArrayKeysCoverage || !getBinArrayIndexesCoverage) {
    throw new Error("Cannot verify Meteora bin-array initialization risk; refusing deploy.");
  }

  const programId = getDlmmProgramId();
  const poolPubkey = new PublicKey(pool.pubkey?.toString?.() || pool.lbPair?.publicKey?.toString?.() || pool.lbPair?.pubkey?.toString?.());
  const lower = new BN(Math.min(minBinId, maxBinId));
  const upper = new BN(Math.max(minBinId, maxBinId));
  const indexes = getBinArrayIndexesCoverage(lower, upper);
  const keys = getBinArrayKeysCoverage(lower, upper, poolPubkey, programId);
  const accounts = await getConnection().getMultipleAccountsInfo(keys, "confirmed");
  const missing = accounts
    .map((account, index) => account ? null : {
      index: indexes[index]?.toString?.() ?? String(index),
      address: keys[index].toString(),
    })
    .filter(Boolean);

  if (missing.length > 0) {
    const totalFee = missing.length * Number(BIN_ARRAY_FEE ?? 0.07143744);
    const sample = missing.slice(0, 3).map((entry) => `${entry.index}:${entry.address.slice(0, 8)}`).join(", ");
    throw new Error(
      `Deploy skipped: selected range requires ${missing.length} missing Meteora bin-array initialization(s) ` +
      `(~${formatSolFee(totalFee)} SOL non-refundable pool rent; ${formatSolFee(BIN_ARRAY_FEE ?? 0.07143744)} SOL each). ` +
      `Missing indexes: ${sample}${missing.length > 3 ? ", ..." : ""}. Pick an already-initialized range/pool.`,
    );
  }

  if (deriveBinArrayBitmapExtension && isOverflowDefaultBinArrayBitmap) {
    const needsBitmapExtension = indexes.some((index) => isOverflowDefaultBinArrayBitmap(index));
    if (needsBitmapExtension) {
      const [bitmapExtension] = deriveBinArrayBitmapExtension(poolPubkey, programId);
      const account = await getConnection().getAccountInfo(bitmapExtension, "confirmed");
      if (!account) {
        throw new Error(
          `Deploy skipped: selected range requires Meteora bin-array bitmap extension initialization ` +
          `(~${formatSolFee(BIN_ARRAY_BITMAP_FEE ?? 0.01180416)} SOL non-refundable pool rent). Pick a closer initialized range/pool.`,
        );
      }
    }
  }
}

function assertNoInitializeBinArrayInstructions(serializedTxs) {
  const offenders = [];
  for (const serialized of serializedTxs || []) {
    if (typeof serialized !== "string" || serialized.length === 0) continue;
    for (const discriminator of getDlmmInstructionDiscriminators(serialized)) {
      if (discriminator === METEORA_INIT_BIN_ARRAY_DISCRIMINATOR) {
        offenders.push("initializeBinArray");
      } else if (discriminator === METEORA_INIT_BITMAP_EXTENSION_DISCRIMINATOR) {
        offenders.push("initializeBinArrayBitmapExtension");
      }
    }
  }
  if (offenders.length > 0) {
    throw new Error(
      `Deploy skipped: generated transaction includes Meteora ${[...new Set(offenders)].join(" / ")} ` +
      "instruction(s), which would charge non-refundable pool initialization rent.",
    );
  }
}

function getDlmmInstructionDiscriminators(serialized) {
  const bytes = Buffer.from(serialized, "base64");
  const dlmmProgramId = getDlmmProgramId().toString();
  try {
    const versioned = VersionedTransaction.deserialize(bytes);
    return versioned.message.compiledInstructions
      .map((ix) => {
        const programId = versioned.message.staticAccountKeys[ix.programIdIndex]?.toString();
        if (programId !== dlmmProgramId) return null;
        return Buffer.from(ix.data || []).subarray(0, 8).toString("hex");
      })
      .filter(Boolean);
  } catch {
    const legacy = Transaction.from(bytes);
    return legacy.instructions
      .map((ix) => ix.programId.toString() === dlmmProgramId ? Buffer.from(ix.data || []).subarray(0, 8).toString("hex") : null)
      .filter(Boolean);
  }
}

// ─── Pool Cache ────────────────────────────────────────────────
const poolCache = new Map();
const poolMetadataCache = new Map();

async function getPool(poolAddress) {
  const key = poolAddress.toString();
  if (!poolCache.has(key)) {
    const { DLMM } = await getDLMM();
    const pool = await DLMM.create(getConnection(), new PublicKey(poolAddress));
    poolCache.set(key, pool);
  }
  return poolCache.get(key);
}

setInterval(() => poolCache.clear(), 5 * 60 * 1000);

// Bin step is immutable per pool — memoize forever (used by the dump detector).
const binStepMemo = new Map();
export async function getPoolBinStep(poolAddress) {
  if (!poolAddress) return null;
  const key = poolAddress.toString();
  if (binStepMemo.has(key)) return binStepMemo.get(key);
  const pool = await getPool(key);
  const step = Number(pool?.lbPair?.binStep);
  if (Number.isFinite(step) && step > 0) binStepMemo.set(key, step);
  return Number.isFinite(step) && step > 0 ? step : null;
}
setInterval(() => poolMetadataCache.clear(), 15 * 60 * 1000);

async function getPoolMetadata(poolAddress) {
  const key = String(poolAddress);
  if (poolMetadataCache.has(key)) {
    return poolMetadataCache.get(key);
  }

  try {
    const res = await fetch(`https://dlmm.datapi.meteora.ag/pools/${key}`);
    if (!res.ok) {
      throw new Error(`Pool metadata API ${res.status}`);
    }

    const data = await res.json();
    const tokenX = data?.token_x?.symbol || null;
    const tokenY = data?.token_y?.symbol || null;
    const pair = data?.name || (tokenX && tokenY ? `${tokenX}-${tokenY}` : null);
    const meta = {
      address: data?.address || key,
      name: pair,
      token_x_symbol: tokenX,
      token_y_symbol: tokenY,
    };
    poolMetadataCache.set(key, meta);
    return meta;
  } catch (error) {
    log("pool_meta_warn", `Pool metadata lookup failed for ${key.slice(0, 8)}: ${error.message}`);
    const fallback = { address: key, name: null, token_x_symbol: null, token_y_symbol: null };
    poolMetadataCache.set(key, fallback);
    return fallback;
  }
}

// ─── Get Active Bin ────────────────────────────────────────────
export async function getActiveBin({ pool_address }) {
  pool_address = normalizeMint(pool_address);
  const pool = await getPool(pool_address);
  const activeBin = await pool.getActiveBin();

  return {
    binId: activeBin.binId,
    price: pool.fromPricePerLamport(Number(activeBin.price)),
    pricePerLamport: activeBin.price.toString(),
  };
}

// ─── Deploy Position ───────────────────────────────────────────
/**
 * Create a new position over [minBinId, maxBinId] and add liquidity with the given
 * strategy. Shared by deployPosition and reshapePosition.
 * - Standard path (≤69 bins): initializePositionAndAddLiquidityByStrategy (1 tx).
 * - Wide path (>69 bins): Solana limits inner instruction realloc to 10240 bytes, so a
 *   large position can't be created in one initializePosition ix — use
 *   createExtendedEmptyPosition, then addLiquidityByStrategyChunkable.
 * Returns the confirmed tx signatures.
 */
async function submitNewPositionTxs({
  pool,
  wallet,
  positionKeypair,
  minBinId,
  maxBinId,
  totalXLamports,
  totalYLamports,
  strategyType,
  before_submit = null,
  label = "deploy",
}) {
  const txHashes = [];
  const slippage = config.standalone.enabled ? 1 : 10; // SDK expects percent, not bps
  if (maxBinId - minBinId > 69) {
    // Phase 1: Create empty position (may be multiple txs)
    const createTxs = await pool.createExtendedEmptyPosition(
      minBinId,
      maxBinId,
      positionKeypair.publicKey,
      wallet.publicKey,
    );
    const createTxArray = Array.isArray(createTxs) ? createTxs : [createTxs];
    for (let i = 0; i < createTxArray.length; i++) {
      const signers = i === 0 ? [wallet, positionKeypair] : [wallet];
      await before_submit?.();
      const txHash = await sendAndConfirmTransaction(getConnection(), createTxArray[i], signers);
      txHashes.push(txHash);
      log(label, `Create tx ${i + 1}/${createTxArray.length}: ${txHash}`);
    }

    // Phase 2: Add liquidity (may be multiple txs)
    const addTxs = await pool.addLiquidityByStrategyChunkable({
      positionPubKey: positionKeypair.publicKey,
      user: wallet.publicKey,
      totalXAmount: totalXLamports,
      totalYAmount: totalYLamports,
      strategy: { minBinId, maxBinId, strategyType },
      slippage,
    });
    const addTxArray = Array.isArray(addTxs) ? addTxs : [addTxs];
    for (let i = 0; i < addTxArray.length; i++) {
      await before_submit?.();
      const txHash = await sendAndConfirmTransaction(getConnection(), addTxArray[i], [wallet]);
      txHashes.push(txHash);
      log(label, `Add liquidity tx ${i + 1}/${addTxArray.length}: ${txHash}`);
    }
  } else {
    const tx = await pool.initializePositionAndAddLiquidityByStrategy({
      positionPubKey: positionKeypair.publicKey,
      user: wallet.publicKey,
      totalXAmount: totalXLamports,
      totalYAmount: totalYLamports,
      strategy: { maxBinId, minBinId, strategyType },
      slippage,
    });
    await before_submit?.();
    const txHash = await sendAndConfirmTransaction(getConnection(), tx, [wallet, positionKeypair]);
    txHashes.push(txHash);
  }
  return txHashes;
}

export async function deployPosition({
  pool_address,
  amount_sol, // legacy: will be used as amount_y if amount_y is not provided
  amount_x,
  amount_y,
  strategy,
  bins_below,
  bins_above,
  downside_pct,
  upside_pct,
  // optional pool metadata for learning (passed by agent when available)
  pool_name,
  bin_step,
  base_fee,
  volatility,
  fee_tvl_ratio,
  organic_score,
  initial_value_usd,
  // entry market conditions (injected by executor safety checks)
  entry_mcap,
  entry_tvl,
  entry_volume,
  entry_holders,
  before_submit,
  on_prepared,
}) {
  pool_address = normalizeMint(pool_address);
  if (config.standalone.enabled && typeof before_submit !== "function") throw new Error("Standalone deploy requires a wallet signal");
  const activeStrategy = strategy || config.strategy.strategy;
  let activeBinsBelow = bins_below ?? config.strategy.defaultBinsBelow ?? config.strategy.minBinsBelow;
  let activeBinsAbove = bins_above ?? 0;
  const parsedVolatility = volatility == null ? null : Number(volatility);
  const normalizedVolatility = parsedVolatility != null && Number.isFinite(parsedVolatility) ? parsedVolatility : null;

  if (volatility != null && (normalizedVolatility == null || normalizedVolatility <= 0)) {
    throw new Error(`Invalid volatility ${volatility} — refusing deploy because the volatility feed is unusable.`);
  }

  if (isPoolOnCooldown(pool_address)) {
    log("deploy", `Pool ${pool_address.slice(0, 8)} is on cooldown — skipping`);
    return { success: false, error: "Pool on cooldown — was recently closed with a cooldown reason. Try a different pool." };
  }

  const { StrategyType, getBinIdFromPrice, getPriceOfBinByBinId } = await getDLMM();
  const pool = await getPool(pool_address);
  const baseMint = pool.lbPair.tokenXMint.toString();
  // Meridian-OP: quote token (Y) must be an enabled quote (allowedQuotes: SOL, USDC). Amounts are in
  // that quote's own units/decimals (USDC: 6) — never convert a USDC amount with SOL's 9 decimals.
  const quote = enabledQuote(pool.lbPair.tokenYMint.toString());
  if (!quote) {
    return { success: false, error: `Quote token ${pool.lbPair.tokenYMint.toString().slice(0, 8)} is not an enabled quote (allowedQuotes: ${allowedQuotes().join("/")}).` };
  }
  const isSolPair = quote.symbol === "SOL";
  if (!isSolPair && config.standalone.enabled) throw new Error("Standalone execution requires SOL as token Y");
  if (isBaseMintOnCooldown(baseMint)) {
    log("deploy", `Base mint ${baseMint.slice(0, 8)} is on cooldown — skipping deploy for pool ${pool_address.slice(0, 8)}`);
    return { success: false, error: "Token on cooldown — recently closed out-of-range too many times. Try a different token." };
  }
  const activeBin = await pool.getActiveBin();
  const actualBinStep = pool.lbPair.binStep;
  const activePrice = Number(getPriceOfBinByBinId(activeBin.binId, actualBinStep).toString());

  if (downside_pct != null || upside_pct != null) {
    const downsidePct = Math.max(0, Number(downside_pct ?? 0));
    const upsidePct = Math.max(0, Number(upside_pct ?? 0));

    if (!Number.isFinite(downsidePct) || !Number.isFinite(upsidePct)) {
      throw new Error("downside_pct and upside_pct must be valid numbers.");
    }
    if (downsidePct >= 100) {
      throw new Error("downside_pct must be less than 100.");
    }

    const lowerTargetPrice = activePrice * (1 - downsidePct / 100);
    const upperTargetPrice = activePrice * (1 + upsidePct / 100);
    const lowerBinId = getBinIdFromPrice(lowerTargetPrice, actualBinStep, true);
    const upperBinId = getBinIdFromPrice(upperTargetPrice, actualBinStep, false);

    activeBinsBelow = Math.max(0, activeBin.binId - lowerBinId);
    activeBinsAbove = Math.max(0, upperBinId - activeBin.binId);
  }

  const strategyMap = {
    spot: StrategyType.Spot,
    curve: StrategyType.Curve,
    bid_ask: StrategyType.BidAsk,
  };

  const strategyType = strategyMap[activeStrategy];
  if (strategyType === undefined) {
    throw new Error(`Invalid strategy: ${activeStrategy}. Use spot, curve, or bid_ask.`);
  }

  // Calculate amounts
  // If no explicit SOL amount is provided, fall back to the configured dynamic deploy size.
  const fallbackAmountY =
    amount_y == null && amount_sol == null
      ? (isSolPair ? computeDeployAmount((await getWalletBalances()).sol) : computeDeployAmountUsdc((await getWalletBalances()).usdc))
      : 0;
  const finalAmountY = Number(amount_y ?? amount_sol ?? fallbackAmountY);
  const finalAmountX = Number(amount_x ?? 0);
  if (!Number.isFinite(finalAmountY) || !Number.isFinite(finalAmountX) || finalAmountY < 0 || finalAmountX < 0) {
    throw new Error("Invalid deploy amount: amount_x and amount_y must be valid non-negative numbers.");
  }
  if (finalAmountX > 0) {
    throw new Error("Unsupported deploy amount: this agent only supports single-side SOL deploys. Use amount_y/amount_sol and keep amount_x=0.");
  }
  if (finalAmountY <= 0) {
    throw new Error("Invalid deploy amount: provide a positive amount_y/amount_sol.");
  }
  const isSingleSidedSol = finalAmountX <= 0 && finalAmountY > 0;
  if (isSingleSidedSol && (Number(bins_above ?? 0) > 0 || Number(upside_pct ?? 0) > 0)) {
    throw new Error(
      "Single-side SOL deploy cannot use bins_above or upside_pct. Use amount_y with bins_below only; the upper bin is the SDK active bin.",
    );
  }
  if (isSingleSidedSol) {
    activeBinsAbove = 0;
  }
  activeBinsBelow = Number(activeBinsBelow);
  activeBinsAbove = Number(activeBinsAbove);
  if (!Number.isFinite(activeBinsBelow) || !Number.isFinite(activeBinsAbove)) {
    throw new Error("Invalid bin range: bins_below and bins_above must be valid numbers.");
  }
  if (activeBinsBelow < 0 || activeBinsAbove < 0) {
    throw new Error("Invalid bin range: bins_below and bins_above cannot be negative.");
  }
  if (!Number.isInteger(activeBinsBelow) || !Number.isInteger(activeBinsAbove)) {
    throw new Error("Invalid bin range: bins_below and bins_above must be whole-bin integers.");
  }
  const minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW));
  const totalBins = activeBinsBelow + activeBinsAbove;
  if (totalBins < minBinsBelow) {
    throw new Error(
      `Invalid deploy range: total bins ${totalBins} is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
    );
  }

  if (process.env.DRY_RUN === "true" && !isPaper()) {
    return {
      dry_run: true,
      would_deploy: {
        pool_address,
        strategy: activeStrategy,
        bins_below: activeBinsBelow,
        bins_above: activeBinsAbove,
        downside_pct: downside_pct ?? null,
        upside_pct: upside_pct ?? null,
        amount_x: finalAmountX,
        amount_y: finalAmountY,
        quote: quote.symbol,
        wide_range: totalBins > 69,
      },
      message: "DRY RUN — no transaction sent",
    };
  }

  const isWideRange = totalBins > 69;
  const minBinId = activeBin.binId - activeBinsBelow;
  const maxBinId = isSingleSidedSol ? activeBin.binId : activeBin.binId + activeBinsAbove;

  if (minBinId > maxBinId) {
    throw new Error(`Invalid bin range: ${minBinId} -> ${maxBinId}`);
  }
  if (isSingleSidedSol && maxBinId !== activeBin.binId) {
    throw new Error(
      `Single-side SOL deploy must end at the SDK active bin. Expected ${activeBin.binId}, got ${maxBinId}.`,
    );
  }

  await assertRangeDoesNotRequireBinArrayInitialization(pool, minBinId, maxBinId);

  const minPrice = Number(getPriceOfBinByBinId(minBinId, actualBinStep).toString());
  const maxPrice = Number(getPriceOfBinByBinId(maxBinId, actualBinStep).toString());
  const downsideCoveragePct = activePrice > 0 ? ((activePrice - minPrice) / activePrice) * 100 : null;
  const upsideCoveragePct = activePrice > 0 ? ((maxPrice - activePrice) / activePrice) * 100 : null;
  const totalWidthPct = minPrice > 0 ? ((maxPrice - minPrice) / minPrice) * 100 : null;

  // Read base fee directly from pool — baseFactor * binStep / 10^6 gives fee in %
  const baseFactor = pool.lbPair.parameters?.baseFactor ?? 0;
  const actualBaseFee = base_fee ?? (baseFactor > 0 ? parseFloat((baseFactor * actualBinStep / 1e6 * 100).toFixed(4)) : null);

  const totalYLamports = new BN(toRawAmount(finalAmountY, quote.decimals));
  // Token X amount uses mint decimals when available, falling back to 9.
  let totalXLamports = new BN(0);
  if (finalAmountX > 0) {
    const mintInfo = await getConnection().getParsedAccountInfo(new PublicKey(pool.lbPair.tokenXMint));
    const decimals = mintInfo.value?.data?.parsed?.info?.decimals ?? 9;
    totalXLamports = new BN(Math.floor(finalAmountX * Math.pow(10, decimals)));
  }

  if (!isPaper() && !isSolPair && shouldUseLpAgentRelayForDeploy()) {
    return { success: false, error: "LPAgent relay deploy is SOL-only — disable lpAgentRelayEnabled to deploy USDC pairs." };
  }
  if (!isPaper() && shouldUseLpAgentRelayForDeploy()) {
    try {
      const wallet = getWallet();
      log(
        "deploy",
        `Relay deploy via Agent Meridian: ${pool_address} activeBin ${activeBin.binId} bins ${minBinId}->${maxBinId} amountY=${finalAmountY}`,
      );
      const order = await agentMeridianJson("/execution/zap-in/order", {
        method: "POST",
        headers: getAgentMeridianHeaders({ json: true }),
        body: JSON.stringify({
          agentId: getAgentIdForRequests(),
          idempotencyKey: `deploy:${pool_address}:${minBinId}:${maxBinId}:${finalAmountY}:${finalAmountX}`,
          poolId: pool_address,
          owner: wallet.publicKey.toString(),
          strategy: activeStrategy === "spot" ? "Spot" : "BidAsk",
          inputSOL: finalAmountY,
          amountY: finalAmountY,
          amountX: finalAmountX,
          percentX: finalAmountX > 0 && finalAmountY > 0 ? 0.5 : 0,
          fromBinId: minBinId,
          toBinId: maxBinId,
          slippageBps: 500,
          provider: "JUPITER_ULTRA",
        }),
      });

      const addLiquidityUnsigned = order?.order?.transactions?.addLiquidity || [];
      const swapUnsigned = order?.order?.transactions?.swap || [];
      if (addLiquidityUnsigned.length + swapUnsigned.length === 0) {
        throw new Error("LPAgent order returned no transactions. Check the pool address, deploy amount, and selected range.");
      }
      assertNoInitializeBinArrayInstructions(addLiquidityUnsigned);

      const addLiquidity = signSerializedTransactions(addLiquidityUnsigned, wallet);
      const swap = signSerializedTransactions(swapUnsigned, wallet);
      const submit = await agentMeridianJson("/execution/zap-in/submit", {
        method: "POST",
        headers: getAgentMeridianHeaders({ json: true }),
        body: JSON.stringify({
          requestId: order.requestId,
          lastValidBlockHeight: order?.order?.lastValidBlockHeight,
          transactions: {
            addLiquidity,
            swap,
          },
          meta: {
            pool: pool_address,
            strategy: activeStrategy,
          },
        }),
      });

      await new Promise((resolve) => setTimeout(resolve, 5000));
      _positionsCacheAt = 0;
      const refreshed = await getMyPositions({ force: true, silent: true }).catch(() => null);
      const matching = refreshed?.positions?.find(
        (position) => position.pool === pool_address && position.lower_bin === minBinId && position.upper_bin === maxBinId,
      ) || refreshed?.positions?.find((position) => position.pool === pool_address);

      const positionAddress = matching?.position || null;
      if (positionAddress) {
        const signalSnapshot = config.darwin?.enabled
          ? getAndClearStagedSignals(pool_address, baseMint)
          : null;
        trackPosition({
          position: positionAddress,
          pool: pool_address,
          pool_name,
          strategy: activeStrategy,
          bin_range: { min: minBinId, max: maxBinId, bins_below: activeBinsBelow, bins_above: activeBinsAbove },
          bin_step,
          volatility: normalizedVolatility,
          fee_tvl_ratio,
          organic_score,
          amount_sol: finalAmountY,
          amount_x: finalAmountX,
          active_bin: activeBin.binId,
          initial_value_usd,
          signal_snapshot: signalSnapshot,
          entry_mcap,
          entry_tvl,
          entry_volume,
          entry_holders,
        });
      }

      appendDecision({
        type: "deploy",
        actor: "SCREENER",
        pool: pool_address,
        pool_name,
        position: positionAddress,
        summary: `Relay deployed ${finalAmountY} SOL with ${activeStrategy}`,
        reason: `Chosen range ${minBinId}→${maxBinId} around active bin ${activeBin.binId}`,
        risks: [
          normalizedVolatility != null ? `volatility ${normalizedVolatility}` : null,
          fee_tvl_ratio != null ? `fee/TVL ${fee_tvl_ratio}%` : null,
        ].filter(Boolean),
        metrics: {
          amount_sol: finalAmountY,
          strategy: activeStrategy,
          active_bin: activeBin.binId,
          min_bin: minBinId,
          max_bin: maxBinId,
          downside_pct: downside_pct ?? downsideCoveragePct,
          upside_pct: upside_pct ?? upsideCoveragePct,
        },
      });

      return {
        success: true,
        relay: true,
        request_id: order.requestId,
        position: positionAddress,
        pool: pool_address,
        pool_name,
        bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId },
        price_range: { min: minPrice, max: maxPrice },
        range_coverage: {
          downside_pct: downsideCoveragePct,
          upside_pct: upsideCoveragePct,
          width_pct: totalWidthPct,
          active_price: activePrice,
        },
        bin_step: actualBinStep,
        base_fee: actualBaseFee,
        strategy: activeStrategy,
        wide_range: isWideRange,
        amount_x: finalAmountX,
        amount_y: finalAmountY,
        txs: normalizeExecutionSignatures(submit),
      };
    } catch (error) {
      log("deploy_error", `Relay deploy failed: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  const wallet = isPaper() ? null : getWallet();
  const newPosition = Keypair.generate();
  await on_prepared?.(newPosition.publicKey.toString());

  log("deploy", `Pool: ${pool_address}`);
  log("deploy", `Strategy: ${activeStrategy}, Bins: ${minBinId} to ${maxBinId} (${totalBins} bins${isWideRange ? " — WIDE RANGE" : ""})`);
  log("deploy", `Amount: ${finalAmountX} X, ${finalAmountY} Y`);
  log("deploy", `Position: ${newPosition.publicKey.toString()}`);

  try {
    // Meridian-OP paper trading: debit the virtual wallet instead of signing.
    const txHashes = isPaper()
      ? [`paper:${paperOpen({
          position: newPosition.publicKey.toString(), pool: pool_address, pool_name, base_mint: baseMint,
          quote_mint: quote.mint, minBin: minBinId, maxBin: maxBinId, activeBin: activeBin.binId,
          binStep: actualBinStep, strategy: activeStrategy, amount: finalAmountY,
        })}`]
      : await submitNewPositionTxs({
      pool,
      wallet,
      positionKeypair: newPosition,
      minBinId,
      maxBinId,
      totalXLamports,
      totalYLamports,
      strategyType,
      before_submit,
      label: "deploy",
    });

    log("deploy", `SUCCESS — ${txHashes.length} tx(s): ${txHashes[0]}`);

    _positionsCacheAt = 0;
    const signalSnapshot = config.darwin?.enabled
      ? getAndClearStagedSignals(pool_address, baseMint)
      : null;
    trackPosition({
      position: newPosition.publicKey.toString(),
      pool: pool_address,
      pool_name,
      strategy: activeStrategy,
      bin_range: { min: minBinId, max: maxBinId, bins_below: activeBinsBelow, bins_above: activeBinsAbove },
      bin_step,
      volatility: normalizedVolatility,
      fee_tvl_ratio,
      organic_score,
      amount_sol: isSolPair ? finalAmountY : null,
      quote_symbol: quote.symbol,
      quote_mint: quote.mint,
      amount_quote: isSolPair ? null : finalAmountY,
      amount_x: finalAmountX,
      active_bin: activeBin.binId,
      initial_value_usd,
      signal_snapshot: signalSnapshot,
      entry_mcap,
      entry_tvl,
      entry_volume,
      entry_holders,
    });

    appendDecision({
      type: "deploy",
      actor: "SCREENER",
      pool: pool_address,
      pool_name,
      position: newPosition.publicKey.toString(),
      summary: `Deployed ${finalAmountY} ${quote.symbol} with ${activeStrategy}`,
      reason: `Chosen range ${minBinId}→${maxBinId} around active bin ${activeBin.binId}`,
      risks: [
        normalizedVolatility != null ? `volatility ${normalizedVolatility}` : null,
        fee_tvl_ratio != null ? `fee/TVL ${fee_tvl_ratio}%` : null,
      ].filter(Boolean),
      metrics: {
        amount_sol: isSolPair ? finalAmountY : null,
        ...(isSolPair ? {} : { amount_quote: finalAmountY, quote: quote.symbol }),
        strategy: activeStrategy,
        active_bin: activeBin.binId,
        min_bin: minBinId,
        max_bin: maxBinId,
        downside_pct: downside_pct ?? null,
        upside_pct: upside_pct ?? null,
      },
    });

    return {
      success: true,
      position: newPosition.publicKey.toString(),
      pool: pool_address,
      pool_name,
      bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId },
      price_range: { min: minPrice, max: maxPrice },
      range_coverage: {
        downside_pct: downsideCoveragePct,
        upside_pct: upsideCoveragePct,
        width_pct: totalWidthPct,
        active_price: activePrice,
      },
      bin_step: actualBinStep,
      base_fee: actualBaseFee,
      strategy: activeStrategy,
      wide_range: isWideRange,
      amount_x: finalAmountX,
      amount_y: finalAmountY,
      quote: quote.symbol,
      quote_mint: quote.mint,
      txs: txHashes,
    };
  } catch (error) {
    log("deploy_error", error.message);
    return { success: false, error: error.message };
  }
}

const POSITIONS_CACHE_TTL = 5 * 60_000; // 5 minutes

let _positionsCache = null;
let _positionsCacheAt = 0;
let _positionsInflight = null; // deduplicates concurrent calls
const LPAGENT_API = "https://api.lpagent.io/open-api/v1";

async function fetchLpAgentOpenPositions(walletAddress) {
  if (!process.env.LPAGENT_API_KEY) return {};

  const url = `${LPAGENT_API}/lp-positions/opening?owner=${walletAddress}`;
  try {
    const res = await fetch(url, {
      headers: {
        "x-api-key": process.env.LPAGENT_API_KEY,
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      log("lpagent_api", `HTTP ${res.status} for owner ${walletAddress.slice(0, 8)}: ${body.slice(0, 160)}`);
      return {};
    }
    const data = await res.json();
    const positions = data?.data || [];
    const byAddress = {};
    for (const p of positions) {
      const addr = p.position || p.id || p.tokenId;
      if (addr) byAddress[addr] = p;
    }
    return byAddress;
  } catch (e) {
    log("lpagent_api", `Fetch error for owner ${walletAddress.slice(0, 8)}: ${e.message}`);
    return {};
  }
}

// ─── Get Position PnL (Meteora API) ─────────────────────────────
export async function getPositionPnl({ pool_address, position_address }) {
  pool_address = normalizeMint(pool_address);
  position_address = normalizeMint(position_address);
  if (isPaper()) {
    const p = (await getMyPositions({ force: true, silent: true }))?.positions?.find((x) => x.position === position_address);
    if (!p) return { error: "Paper position not found", position: position_address };
    return { ...p, paper: true };
  }
  const walletAddress = getWallet().publicKey.toString();
  // When pnl.source=rpc, prefer the shared on-chain engine; otherwise (default)
  // this whole lookup goes straight to the Meteora /pnl API below.
  if (config.pnl.source === "rpc") {
    try {
      const payload = await getMyPositions({ force: true, silent: true });
      const p = payload?.positions?.find((position) => position.position === position_address);
      if (p) {
        return {
          pnl_usd: p.pnl_usd,
          pnl_pct: p.pnl_pct,
          current_value_usd: p.total_value_usd,
          unclaimed_fee_usd: p.unclaimed_fees_usd,
          all_time_fees_usd: p.collected_fees_usd,
          fee_per_tvl_24h: p.fee_per_tvl_24h,
          in_range: p.in_range,
          lower_bin: p.lower_bin,
          upper_bin: p.upper_bin,
          active_bin: p.active_bin,
          age_minutes: p.age_minutes,
        };
      }
    } catch (error) {
      log("pnl_warn", `RPC PnL lookup failed; falling back to direct Meteora PnL path: ${error.message}`);
    }
  }
  try {
    const byAddress = await fetchDlmmPnlForPool(pool_address, walletAddress);
    const p = byAddress[position_address];
    if (!p) return { error: "Position not found in PnL API" };

    const solMode = config.management.solMode;
    const unclaimedValue = solMode
      ? safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.amountSol) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.amountSol)
      : safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.usd) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.usd);
    const currentValue = solMode
      ? safeNum(p.unrealizedPnl?.balancesSol)
      : safeNum(p.unrealizedPnl?.balances);
    const reportedPnlPct = solMode
      ? maybeNum(p.pnlSolPctChange)
      : maybeNum(p.pnlPctChange);
    const derivedPnlPct = deriveOpenPnlPct(p, solMode);
    return {
      pnl_usd:           roundNum(solMode ? p.pnlSol : p.pnlUsd, 4),
      pnl_pct:           roundNum(reportedPnlPct ?? derivedPnlPct ?? 0, 2),
      current_value_usd: roundNum(currentValue, 4),
      unclaimed_fee_usd: roundNum(unclaimedValue, 4),
      all_time_fees_usd: roundNum(solMode ? p.allTimeFees?.total?.sol : p.allTimeFees?.total?.usd, 4),
      fee_per_tvl_24h:   Math.round(parseFloat(p.feePerTvl24h || 0) * 100) / 100,
      in_range:    !p.isOutOfRange,
      lower_bin:   p.lowerBinId      ?? null,
      upper_bin:   p.upperBinId      ?? null,
      active_bin:  p.poolActiveBinId ?? null,
      age_minutes: p.createdAt ? Math.floor((Date.now() - p.createdAt * 1000) / 60000) : null,
    };
  } catch (error) {
    log("pnl_error", error.message);
    return { error: error.message };
  }
}

function safeNum(value) {
  const n = parseFloat(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function maybeNum(value) {
  if (value == null || value === "") return null;
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

function roundNum(value, decimals = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** decimals;
  return Math.round(n * factor) / factor;
}

const PERFORMANCE_SIGNAL_FIELDS = [
  "organic_score",
  "fee_tvl_ratio",
  "volume",
  "mcap",
  "holder_count",
  "smart_wallets_present",
  "narrative_quality",
  "study_win_rate",
  "hive_consensus",
  "volatility",
];

function resolvePerformanceSignalSnapshot({ poolAddress, baseMint, tracked }) {
  const staged = config.darwin?.enabled
    ? getAndClearStagedSignals(poolAddress, baseMint)
    : null;
  const snapshot = {
    ...(staged || {}),
    ...(tracked?.signal_snapshot || {}),
  };

  if (baseMint && snapshot.base_mint == null) snapshot.base_mint = baseMint;
  for (const field of PERFORMANCE_SIGNAL_FIELDS) {
    if (snapshot[field] == null && tracked?.[field] != null) {
      snapshot[field] = tracked[field];
    }
  }

  return Object.values(snapshot).some((value) => value != null) ? snapshot : null;
}

function getClosedPnlValue(posEntry, solMode = false) {
  return solMode
    ? maybeNum(posEntry?.pnlSol) ?? maybeNum(posEntry?.pnl?.valueNative) ?? 0
    : maybeNum(posEntry?.pnlUsd) ?? maybeNum(posEntry?.pnl?.value) ?? 0;
}

function getClosedPnlPct(posEntry, solMode = false) {
  const reported = solMode
    ? maybeNum(posEntry?.pnlSolPctChange) ?? maybeNum(posEntry?.pnl?.percentNative)
    : maybeNum(posEntry?.pnlPctChange) ?? maybeNum(posEntry?.pnl?.percent);
  if (reported != null) return reported;

  const pnl = getClosedPnlValue(posEntry, solMode);
  const deposit = solMode
    ? maybeNum(posEntry?.allTimeDeposits?.total?.sol)
    : maybeNum(posEntry?.allTimeDeposits?.total?.usd);
  return deposit && deposit > 0 ? (pnl / deposit) * 100 : 0;
}

function deriveOpenPnlPct(binData, solMode = false) {
  if (!binData) return null;

  const deposit = solMode
    ? safeNum(binData.allTimeDeposits?.total?.sol)
    : safeNum(binData.allTimeDeposits?.total?.usd);
  if (deposit <= 0) return null;

  const balances = solMode
    ? safeNum(binData.unrealizedPnl?.balancesSol)
    : safeNum(binData.unrealizedPnl?.balances);
  const unclaimedFees = solMode
    ? safeNum(binData.unrealizedPnl?.unclaimedFeeTokenX?.amountSol) + safeNum(binData.unrealizedPnl?.unclaimedFeeTokenY?.amountSol)
    : safeNum(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd) + safeNum(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd);
  const withdrawals = solMode
    ? safeNum(binData.allTimeWithdrawals?.total?.sol)
    : safeNum(binData.allTimeWithdrawals?.total?.usd);
  const fees = solMode
    ? safeNum(binData.allTimeFees?.total?.sol)
    : safeNum(binData.allTimeFees?.total?.usd);

  const pnl = balances + unclaimedFees + withdrawals + fees - deposit;
  return (pnl / deposit) * 100;
}

function deriveLpAgentPnlPct(lpData, solMode = false) {
  if (!lpData) return null;
  const deposit = solMode ? safeNum(lpData.inputNative) : safeNum(lpData.inputValue);
  if (deposit <= 0) return null;

  const currentValue = solMode ? safeNum(lpData.valueNative) : safeNum(lpData.value);
  const unclaimedFees = solMode ? safeNum(lpData.unCollectedFeeNative) : safeNum(lpData.unCollectedFee);
  const pnl = currentValue + unclaimedFees - deposit;
  return (pnl / deposit) * 100;
}

async function fetchRawOpenPositionsFromMeridian({ walletAddress, agentId }) {
  const search = new URLSearchParams({
    owner: walletAddress,
    agentId: agentId || "agent-local",
  });
  const payload = await agentMeridianJson(`/positions/open/raw?${search.toString()}`, {
    headers: getAgentMeridianHeaders(),
    retry: {
      maxElapsedMs: 30_000,
      perAttemptTimeoutMs: 10_000,
    },
  });
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const byPosition = {};
  for (const row of rows) {
    const addr = row?.position || row?.id || row?.tokenId;
    if (addr) byPosition[addr] = row;
  }
  return {
    ...payload,
    data: rows,
    byPosition,
  };
}

// ─── Get My Positions ──────────────────────────────────────────
export async function getMyPositions({ force = false, silent = false, wallet_address = null } = {}) {
  let walletOverride = null;
  try {
    walletOverride = wallet_address ? new PublicKey(wallet_address).toString() : null;
  } catch {
    return { wallet: wallet_address || null, total_positions: 0, positions: [], error: "Invalid wallet address" };
  }

  const useLocalWallet = !walletOverride;
  if (useLocalWallet && !force && _positionsCache && Date.now() - _positionsCacheAt < POSITIONS_CACHE_TTL) {
    return _positionsCache;
  }
  if (useLocalWallet && _positionsInflight) return _positionsInflight;

  let walletAddress;
  try {
    walletAddress = walletOverride || (isPaper() ? "PAPER" : (config.standalone.walletAddress || getWallet().publicKey.toString()));
  } catch {
    return { wallet: null, total_positions: 0, positions: [], error: "Wallet not configured" };
  }

  const loadPositions = async () => { try {
    // Meridian-OP paper trading: simulated positions valued from the pool's live active bin.
    if (isPaper() && useLocalWallet) {
      const rows = await paperPositionRows(await paperDeps());
      for (const r of rows) {
        if (r.in_range) markInRange(r.position); else markOutOfRange(r.position);
        r.minutes_out_of_range = minutesOutOfRange(r.position);
      }
      const result = { wallet: "PAPER", total_positions: rows.length, positions: rows, source: "paper" };
      syncOpenPositions(rows.map((r) => r.position));
      _positionsCache = result;
      _positionsCacheAt = Date.now();
      return result;
    }
    // ── Primary path: Meteora portfolio + /pnl APIs (no per-tick RPC reads) ──
    // Full precomputed position data — discovery, value, fees, PnL, bins.
    // Falls back to the on-chain RPC engine only if the APIs are unreachable.
    if (config.pnl.source === "rpc") {
      try {
        if (!silent) log("positions", `Computing PnL from RPC (${config.pnl.rpcUrl})...`);
        const rpcResult = await computePositions(walletAddress);
        if (useLocalWallet) {
          syncOpenPositions(rpcResult.positions.map((p) => p.position));
          _positionsCache = rpcResult;
          _positionsCacheAt = Date.now();
        }
        return rpcResult;
      } catch (error) {
        log("positions_warn", `RPC PnL path failed; falling back to Meteora portfolio API: ${error.message}`);
      }
    }

    // ── Fallback path (or primary when pnl.source=meteora): Meteora portfolio + /pnl APIs ──
    let portfolio;
    try {
      if (!silent) log("positions", "Fetching portfolio via Meteora portfolio API...");
      const portfolioUrl = `https://dlmm.datapi.meteora.ag/portfolio/open?user=${walletAddress}`;
      const res = await fetch(portfolioUrl);
      if (!res.ok) throw new Error(`Portfolio API ${res.status}: ${await res.text().catch(() => "")}`);
      portfolio = await res.json();
    } catch (error) {
      if (config.pnl.source === "meteora") {
        // Last resort: the on-chain engine. Runs only while the APIs are down,
        // so the cheap path stays the norm and exits keep working.
        log("positions_warn", `Meteora PnL path failed (${error.message}); falling back to on-chain RPC engine`);
        const rpcResult = await computePositions(walletAddress);
        if (useLocalWallet) {
          syncOpenPositions(rpcResult.positions.map((p) => p.position));
          _positionsCache = rpcResult;
          _positionsCacheAt = Date.now();
        }
        return rpcResult;
      }
      throw error;
    }

    const pools = portfolio.pools || [];
    log("positions", `Found ${pools.length} pool(s) with open positions`);

    // Fetch bin data (lowerBinId, upperBinId, poolActiveBinId) for all pools in parallel
    // Needed for rules 3 & 4 (active_bin vs upper_bin comparison)
    const binDataByPool = {};
    const pnlMaps = await Promise.all(pools.map(pool => fetchDlmmPnlForPool(pool.poolAddress, walletAddress)));
    pools.forEach((pool, i) => { binDataByPool[pool.poolAddress] = pnlMaps[i]; });
    const lpAgentByPosition = {}; // LPAgent removed — Meteora binData only

    const positions = [];
    for (const pool of pools) {
      for (const positionAddress of (pool.listPositions || [])) {
        const tracked = getTrackedPosition(positionAddress);
        const isOOR = pool.outOfRange || pool.positionsOutOfRange?.includes(positionAddress);

        if (isOOR) markOutOfRange(positionAddress);
        else markInRange(positionAddress);

        // Bin data: from supplemental PnL call (OOR) or tracked state (in-range)
        const binData = binDataByPool[pool.poolAddress]?.[positionAddress];
        if (!binData) {
          log("positions_warn", `PnL API missing data for ${positionAddress.slice(0, 8)} in pool ${pool.poolAddress.slice(0, 8)} — using portfolio only for open-position discovery`);
        }
        const lowerBin  = binData?.lowerBinId      ?? tracked?.bin_range?.min ?? null;
        const upperBin  = binData?.upperBinId      ?? tracked?.bin_range?.max ?? null;
        const activeBin = binData?.poolActiveBinId ?? tracked?.bin_range?.active ?? null;
        const lpData = lpAgentByPosition[positionAddress] || null;

        const ageFromState = tracked?.deployed_at
          ? Math.floor((Date.now() - new Date(tracked.deployed_at).getTime()) / 60000)
          : null;
        const reportedPnlPct = lpData
          ? parseFloat(config.management.solMode ? (lpData.pnl?.percentNative || 0) : (lpData.pnl?.percent || 0))
          : binData
            ? parseFloat(config.management.solMode ? (binData.pnlSolPctChange || 0) : (binData.pnlPctChange || 0))
            : null;
        const derivedPnlPct = lpData
          ? deriveLpAgentPnlPct(lpData, config.management.solMode)
          : binData
            ? deriveOpenPnlPct(binData, config.management.solMode)
            : null;
        const pnlPctDiff = reportedPnlPct != null && derivedPnlPct != null
          ? Math.abs(reportedPnlPct - derivedPnlPct)
          : null;
        // Gate PnL rules ONLY when the tick is genuinely unpriceable (no real number
        // from either method — e.g. missing deposits / data outage). Reported-vs-derived
        // divergence is normal noise on volatile pools, so it is logged but NOT gated —
        // gating on it froze all exits (stop-loss/trailing/close) and stranded positions.
        const pnlPctSuspicious = reportedPnlPct == null && derivedPnlPct == null;
        if (pnlPctSuspicious) {
          log("positions_warn", `Unpriceable pnl_pct for ${positionAddress.slice(0, 8)}: no valid reported/derived value this tick — PnL rules paused`);
        } else if (pnlPctDiff != null && pnlPctDiff > (config.management.pnlSanityMaxDiffPct ?? 5)) {
          // Informational only — does not gate rules.
          log("positions_warn", `pnl_pct divergence for ${positionAddress.slice(0, 8)}: reported=${reportedPnlPct.toFixed(2)} derived=${derivedPnlPct.toFixed(2)} diff=${pnlPctDiff.toFixed(2)} (informational)`);
        }

        positions.push({
          position:           positionAddress,
          pool:               pool.poolAddress,
          pair:               tracked?.pool_name || `${pool.tokenX}/${pool.tokenY}`,
          base_mint:          pool.tokenXMint,
          // Meridian-OP: quote side (SOL classic, USDC for token-USDC pools).
          quote_mint:         pool.tokenYMint ?? tracked?.quote_mint ?? null,
          quote:              tracked?.quote_symbol ?? (pool.tokenY === "USDC" ? "USDC" : "SOL"),
          lower_bin:          lowerBin,
          upper_bin:          upperBin,
          active_bin:         activeBin,
          in_range:           binData ? !binData.isOutOfRange : !isOOR,
          unclaimed_fees_usd: lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.unCollectedFeeNative)
                  : safeNum(lpData.unCollectedFee)
              ) * 10000) / 10000
            : binData
            ? Math.round((
                config.management.solMode
                  ? parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.amountSol || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.amountSol || 0)
                  : parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0)
              ) * 10000) / 10000
            : null,
          total_value_usd:    lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.valueNative)
                  : safeNum(lpData.value)
              ) * 10000) / 10000
            : binData
            ? Math.round((
                config.management.solMode
                  ? parseFloat(binData.unrealizedPnl?.balancesSol || 0)
                  : parseFloat(binData.unrealizedPnl?.balances || 0)
              ) * 10000) / 10000
            : null,
          // Always-USD fields for internal accounting and lesson recording.
          total_value_true_usd: lpData
            ? Math.round(safeNum(lpData.value) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.unrealizedPnl?.balances || 0) * 10000) / 10000
            : null,
          collected_fees_usd: lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.collectedFeeNative)
                  : safeNum(lpData.collectedFee)
              ) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(config.management.solMode ? (binData.allTimeFees?.total?.sol || 0) : (binData.allTimeFees?.total?.usd || 0)) * 10000) / 10000
            : null,
          collected_fees_true_usd: lpData
            ? Math.round(safeNum(lpData.collectedFee) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.allTimeFees?.total?.usd || 0) * 10000) / 10000
            : null,
          pnl_usd:            lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.pnl?.valueNative)
                  : safeNum(lpData.pnl?.value)
              ) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(config.management.solMode ? (binData.pnlSol || 0) : (binData.pnlUsd || 0)) * 10000) / 10000
            : null,
          pnl_true_usd:       lpData
            ? Math.round(safeNum(lpData.pnl?.value) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.pnlUsd || 0) * 10000) / 10000
            : null,
          // Meridian-OP: absolute PnL / value in SOL — basis for our own PnL % (modules/position-annotate.js).
          // Absolute PnL is not diluted by withdraw + re-deposit (reshape / compound), unlike Meteora's %.
          pnl_sol:            lpData
            ? (Number.isFinite(Number(lpData.pnl?.valueNative)) ? Math.round(Number(lpData.pnl.valueNative) * 1e6) / 1e6 : null)
            : binData && binData.pnlSol != null && Number.isFinite(Number(binData.pnlSol))
            ? Math.round(Number(binData.pnlSol) * 1e6) / 1e6
            : null,
          total_value_sol:    binData && binData.unrealizedPnl?.balancesSol != null
            ? Math.round(parseFloat(binData.unrealizedPnl.balancesSol || 0) * 1e6) / 1e6
            : (lpData ? safeNum(lpData.valueNative) : null),
          pnl_pct:            (lpData || binData)
            ? Math.round(reportedPnlPct * 100) / 100
            : null,
          pnl_pct_derived:    derivedPnlPct != null ? Math.round(derivedPnlPct * 100) / 100 : null,
          pnl_pct_diff:       pnlPctDiff != null ? Math.round(pnlPctDiff * 100) / 100 : null,
          pnl_pct_suspicious: !!pnlPctSuspicious,
          unclaimed_fees_true_usd: lpData
            ? Math.round(safeNum(lpData.unCollectedFee) * 10000) / 10000
            : binData
            ? Math.round((parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0)) * 10000) / 10000
            : null,
          fee_per_tvl_24h:    binData
            ? Math.round(parseFloat(binData.feePerTvl24h || 0) * 100) / 100
            : null,
          age_minutes:        binData?.createdAt ? Math.floor((Date.now() - binData.createdAt * 1000) / 60000) : ageFromState,
          minutes_out_of_range: minutesOutOfRange(positionAddress),
          instruction:        tracked?.instruction ?? null,
        });
      }
    }

    const result = {
      wallet: walletAddress,
      total_positions: positions.length,
      positions,
      source: "meteora",
    };
    if (useLocalWallet) {
      syncOpenPositions(positions.map(p => p.position));
      _positionsCache = result;
      _positionsCacheAt = Date.now();
    }
    return result;
  } catch (error) {
    log("positions_error", `Portfolio fetch failed: ${error.stack || error.message}`);
    return { wallet: walletAddress, total_positions: 0, positions: [], error: error.message };
  } finally {
    if (useLocalWallet) _positionsInflight = null;
  }
  };

  if (useLocalWallet) {
    // Meridian-OP: annotate fresh loads (lineage PnL, dump detector, OOR side) before any
    // exit rule sees them. Cached hits return the already-annotated objects.
    _positionsInflight = loadPositions().then(async (result) => {
      if (result?.positions?.length) await annotatePositions(result.positions, { binStepFor: getPoolBinStep });
      return result;
    });
    return _positionsInflight;
  }

  return loadPositions();
}

// ─── Get Positions for Any Wallet ─────────────────────────────
export async function getWalletPositions({ wallet_address }) {
  try {
    const DLMM_PROGRAM = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");

    const accounts = await getConnection().getProgramAccounts(DLMM_PROGRAM, {
      filters: [{ memcmp: { offset: 40, bytes: new PublicKey(wallet_address).toBase58() } }],
    });

    if (accounts.length === 0) {
      return { wallet: wallet_address, total_positions: 0, positions: [] };
    }

    const raw = accounts.map((acc) => ({
      position: acc.pubkey.toBase58(),
      pool: new PublicKey(acc.account.data.slice(8, 40)).toBase58(),
    }));

    // Enrich with PnL API
    const uniquePools = [...new Set(raw.map((r) => r.pool))];
    const pnlMaps = await Promise.all(uniquePools.map((pool) => fetchDlmmPnlForPool(pool, wallet_address)));
    const pnlByPool = {};
    uniquePools.forEach((pool, i) => { pnlByPool[pool] = pnlMaps[i]; });

    const positions = raw.map((r) => {
      const p = pnlByPool[r.pool]?.[r.position] || null;
      const solMode = config.management.solMode;
      const unclaimedValue = p
        ? solMode
          ? safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.amountSol) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.amountSol)
          : safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.usd) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.usd)
        : 0;
      const currentValue = p
        ? solMode
          ? safeNum(p.unrealizedPnl?.balancesSol)
          : safeNum(p.unrealizedPnl?.balances)
        : 0;
      const reportedPnlPct = p
        ? solMode
          ? maybeNum(p.pnlSolPctChange)
          : maybeNum(p.pnlPctChange)
        : null;
      const derivedPnlPct = p ? deriveOpenPnlPct(p, solMode) : null;

      return {
        position:           r.position,
        pool:               r.pool,
        lower_bin:          p?.lowerBinId      ?? null,
        upper_bin:          p?.upperBinId      ?? null,
        active_bin:         p?.poolActiveBinId ?? null,
        in_range:           p ? !p.isOutOfRange : null,
        unclaimed_fees_usd: roundNum(unclaimedValue, 4),
        total_value_usd:    roundNum(currentValue, 4),
        pnl_usd:            roundNum(p ? (solMode ? p.pnlSol : p.pnlUsd) : 0, 4),
        pnl_pct:            roundNum(reportedPnlPct ?? derivedPnlPct ?? 0, 2),
        age_minutes:        p?.createdAt ? Math.floor((Date.now() - p.createdAt * 1000) / 60000) : null,
      };
    });

    return { wallet: wallet_address, total_positions: positions.length, positions };
  } catch (error) {
    log("wallet_positions_error", error.message);
    return { wallet: wallet_address, total_positions: 0, positions: [], error: error.message };
  }
}

// ─── Search Pools by Query ─────────────────────────────────────
export async function searchPools({ query, limit = 10 }) {
  const url = `https://dlmm.datapi.meteora.ag/pools?query=${encodeURIComponent(query)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Pool search API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  const pools = (Array.isArray(data) ? data : data.data || []).slice(0, limit);
  return {
    query,
    total: pools.length,
    pools: pools.map((p) => ({
      pool: p.address || p.pool_address,
      name: p.name,
      bin_step: p.bin_step ?? p.dlmm_params?.bin_step,
      fee_pct: p.base_fee_percentage ?? p.fee_pct,
      tvl: p.liquidity,
      volume_24h: p.trade_volume_24h,
      token_x: { symbol: p.mint_x_symbol ?? p.token_x?.symbol, mint: p.mint_x ?? p.token_x?.address },
      token_y: { symbol: p.mint_y_symbol ?? p.token_y?.symbol, mint: p.mint_y ?? p.token_y?.address },
    })),
  };
}

// ─── Claim Fees ────────────────────────────────────────────────
export async function claimFees({ position_address }) {
  position_address = normalizeMint(position_address);
  if (isPaper()) {
    const res = paperClaim(position_address);
    if (!res) return { success: false, error: "Paper position not found" };
    recordClaim(position_address, res.quote === "SOL" ? res.claimed * ((await paperDeps()).solPrice || 0) : res.claimed);
    _positionsCacheAt = 0;
    return { success: true, paper: true, position: position_address, claimed: res.claimed, quote: res.quote, txs: ["paper:claim"] };
  }
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_claim: position_address, message: "DRY RUN — no transaction sent" };
  }

  const tracked = getTrackedPosition(position_address);
  if (tracked?.closed) {
    return { success: false, error: "Position already closed — fees were claimed during close" };
  }

  try {
    log("claim", `Claiming fees for position: ${position_address}`);
    const wallet = getWallet();
    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    // Clear cached pool so SDK loads fresh position fee state
    poolCache.delete(poolAddress.toString());
    const pool = await getPool(poolAddress);

    const positionData = await pool.getPosition(new PublicKey(position_address));
    const txs = await pool.claimSwapFee({
      owner: wallet.publicKey,
      position: positionData,
    });

    if (!txs || txs.length === 0) {
      return { success: false, error: "No fees to claim — transaction is empty" };
    }

    const txHashes = [];
    for (const tx of txs) {
      const txHash = await sendAndConfirmTransaction(getConnection(), tx, [wallet]);
      txHashes.push(txHash);
    }
    log("claim", `SUCCESS txs: ${txHashes.join(", ")}`);
    _positionsCacheAt = 0; // invalidate cache after claim
    recordClaim(position_address);

    return { success: true, position: position_address, txs: txHashes, base_mint: pool.lbPair.tokenXMint.toString() };
  } catch (error) {
    log("claim_error", error.message);
    return { success: false, error: error.message };
  }
}

// ─── Paper trading helpers (modules/paper.js) ───────────────────
const _paperFeeRate = new Map(); // pool -> { rate, at }
async function paperDeps() {
  let solPrice = null;
  try { solPrice = (await priceBalances({ sol: 0, tokens: [] })).sol_price; } catch { /* unpriced tick */ }
  return {
    solPrice,
    tracked: getTrackedPosition,
    getActiveBinId: async (poolAddress) => (await (await getPool(poolAddress)).getActiveBin()).binId,
    // Fee estimate: pool fees / TVL over the last hour, per minute. Cached 5 min per pool.
    getFeeRatePerMin: async (poolAddress) => {
      const hit = _paperFeeRate.get(poolAddress);
      if (hit && Date.now() - hit.at < 5 * 60_000) return hit.rate;
      let d = null;
      try {
        const res = await fetch(`https://pool-discovery-api.datapi.meteora.ag/pools?page_size=1&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}&timeframe=1h`,
          { signal: AbortSignal.timeout(15_000) });
        d = res.ok ? (await res.json())?.data?.[0] ?? null : null;
        if (!res.ok) log("paper", `Fee rate fetch HTTP ${res.status} for ${poolAddress.slice(0, 8)}`);
      } catch (e) {
        log("paper", `Fee rate fetch failed for ${poolAddress.slice(0, 8)}: ${e?.cause?.code || e?.name || e?.message}`);
      }
      const fresh = feeRatePerMinFromPool(d, 60);
      if (fresh == null && d) log("paper", `No fee/TVL fields for ${poolAddress.slice(0, 8)} — fees not accrued this tick`);
      const rate = fresh ?? hit?.rate ?? null;
      const activeFresh = feeActiveRatePerMinFromPool(d, 60);
      const activeRate = activeFresh ?? hit?.activeRate ?? null;
      // Cache a miss only briefly (1 min) so a transient failure doesn't freeze fees for 5 min.
      _paperFeeRate.set(poolAddress, { rate, activeRate, at: fresh == null ? Date.now() - 4 * 60_000 : Date.now() });
      return rate;
    },
    // v-03: fee rate vs active TVL, filled by getFeeRatePerMin (called first for the same pool).
    getActiveFeeRatePerMin: async (poolAddress) => _paperFeeRate.get(poolAddress)?.activeRate ?? null,
  };
}

async function closePaperPosition(position_address, reason) {
  const live = (await getMyPositions({ force: true, silent: true }))?.positions?.find((p) => p.position === position_address);
  if (!live || !isPaperPosition(position_address)) return { success: false, error: "Paper position not found" };
  _preCloseLive.set(position_address, live);
  const tracked = getTrackedPosition(position_address);
  const deps = await paperDeps();
  const res = paperWithdraw(position_address, 10000);
  const c = res.closed;
  const usd = (x) => (c.quote === "SOL" ? (deps.solPrice != null ? x * deps.solPrice : 0) : x);
  _positionsCacheAt = 0;
  recordClose(position_address, reason || "agent decision");
  if (tracked) {
    const minutesHeld = Math.floor((Date.now() - new Date(tracked.deployed_at).getTime()) / 60000);
    const minutesOOR = tracked.out_of_range_since ? Math.floor((Date.now() - new Date(tracked.out_of_range_since).getTime()) / 60000) : 0;
    await recordPerformance(withLineagePerformance(tracked, {
      position: position_address,
      pool: c.pool,
      pool_name: tracked.pool_name || c.pool_name || c.pool.slice(0, 8),
      base_mint: live.base_mint,
      strategy: tracked.strategy,
      bin_range: tracked.bin_range,
      bin_step: tracked.bin_step || null,
      volatility: tracked.volatility ?? null,
      fee_tvl_ratio: tracked.fee_tvl_ratio || null,
      organic_score: tracked.organic_score || null,
      amount_sol: tracked.amount_sol,
      fees_earned_usd: usd(c.fees),
      final_value_usd: usd(c.final_value),
      initial_value_usd: usd(c.deposit),
      minutes_in_range: minutesHeld - minutesOOR,
      minutes_held: minutesHeld,
      close_reason: reason || "agent decision",
      signal_snapshot: tracked.signal_snapshot ?? null,
      paper: true,
    })).catch((e) => log("close_warn", `paper performance record failed: ${e.message}`));
  }
  appendDecision({
    type: "close", actor: "MANAGER", pool: c.pool, pool_name: tracked?.pool_name || c.pool_name,
    position: position_address, summary: `[PAPER] Closed at ${c.pnl_pct.toFixed(2)}%`, reason: reason || "agent decision",
    risks: [], metrics: { pnl_quote: c.pnl, quote: c.quote, pnl_pct: c.pnl_pct, fees_quote: c.fees },
  });
  log("close", `[PAPER] closed ${position_address.slice(0, 8)}: ${c.pnl >= 0 ? "+" : ""}${c.pnl.toFixed(4)} ${c.quote} (${c.pnl_pct.toFixed(2)}%)`);
  return {
    success: true, paper: true, position: position_address, pool: c.pool, pool_name: tracked?.pool_name || c.pool_name,
    pnl_usd: Math.round(usd(c.pnl) * 100) / 100, pnl_pct: Math.round(c.pnl_pct * 100) / 100,
    pnl_quote: c.pnl, quote: c.quote, quote_received: res.quote_received, txs: ["paper:close"],
  };
}

// ─── Close Position ────────────────────────────────────────────
/**
 * Meridian-OP: a position born from reshape(s) records performance for the WHOLE
 * lineage — initial capital of the first deploy and total hold time — so lessons and
 * pool-memory judge the trade, not the last re-deposit. Falls back to
 * deposits / pnl_factor when the original USD value wasn't recorded.
 */
// Meridian-OP: last annotated snapshot of a position, captured just before close (the post-close
// refresh drops it from the cache), so performance records carry our own SOL PnL.
const _preCloseLive = new Map();

function withLineagePerformance(tracked, perf) {
  const pre = _preCloseLive.get(perf.position);
  _preCloseLive.delete(perf.position);
  if (pre && String(pre.pnl_basis || "").startsWith("own_")) {
    const own = pre.pnl_pct ?? pre.pnl_pct_unconfirmed;
    if (Number.isFinite(Number(own))) {
      perf = pre.pnl_basis === "own_sol"
        ? { ...perf, pnl_pct_own: Number(own), pnl_sol_own: pre.pnl_sol ?? null }
        : { ...perf, pnl_pct_own: Number(own), pnl_basis_own: pre.pnl_basis, pnl_quote_own: pre.pnl_true_usd ?? null };
    }
  }
  if (tracked?.quote_symbol && tracked.quote_symbol !== "SOL") perf = { ...perf, quote: tracked.quote_symbol, amount_quote: tracked.amount_quote ?? null };
  const lin = tracked?.lineage;
  if (!lin) return perf;
  const startedAt = new Date(lin.started_at).getTime();
  const minutesHeld = Number.isFinite(startedAt) ? Math.floor((Date.now() - startedAt) / 60000) : perf.minutes_held;
  const oorMinutes = Math.max(0, (perf.minutes_held ?? 0) - (perf.minutes_in_range ?? 0));
  const factor = Number(lin.pnl_factor) > 0 ? Number(lin.pnl_factor) : 1;
  const initial = Number(lin.initial_value_usd) > 0
    ? Number(lin.initial_value_usd)
    : (Number(perf.initial_value_usd) > 0 ? Number(perf.initial_value_usd) / factor : perf.initial_value_usd);
  return {
    ...perf,
    initial_value_usd: initial,
    minutes_held: minutesHeld,
    minutes_in_range: Math.max(0, minutesHeld - oorMinutes),
    reshape_count: lin.reshape_count ?? 0,
    lineage_root: lin.root_position ?? null,
  };
}

export async function closePosition({ position_address, reason }) {
  position_address = normalizeMint(position_address);
  if (isPaper()) return closePaperPosition(position_address, reason);
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_close: position_address, message: "DRY RUN — no transaction sent" };
  }
  const preLive = _positionsCache?.positions?.find((p) => p.position === position_address);
  if (preLive) _preCloseLive.set(position_address, preLive);

  const tracked = getTrackedPosition(position_address);

  try {
    log("close", `Closing position: ${position_address}`);
    const wallet = getWallet();
    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    const poolMeta = await getPoolMetadata(poolAddress);
    if (shouldUseLpAgentRelay()) {
      let relaySubmitted = false;
      try {
      const pool = await getPool(poolAddress);
      const relayAllowedDebitMints = [
        pool.lbPair.tokenXMint.toString(),
        pool.lbPair.tokenYMint.toString(),
        config.tokens.SOL,
      ];
      const livePositions = await getMyPositions({ force: true, silent: true });
      const livePosition = livePositions?.positions?.find((position) => position.position === position_address);
      const closeFromBinId = livePosition?.lower_bin ?? tracked?.bin_range?.min ?? -887272;
      const closeToBinId = livePosition?.upper_bin ?? tracked?.bin_range?.max ?? 887272;
      const closeOutput = "allToken1";

      const order = await agentMeridianJson("/execution/zap-out/order", {
        method: "POST",
        headers: getAgentMeridianHeaders({ json: true }),
        body: JSON.stringify({
          agentId: getAgentIdForRequests(),
          idempotencyKey: `close:${position_address}:10000`,
          positionId: position_address,
          owner: wallet.publicKey.toString(),
          bps: 10000,
          slippageBps: Math.max(50, Math.min(5000, Number(config.management.relayCloseSlippageBps ?? 1000))),
          output: closeOutput,
          provider: "OKX",
          type: "meteora",
          fromBinId: closeFromBinId,
          toBinId: closeToBinId,
        }),
      });

      const closeUnsigned = order?.order?.transactions?.close || [];
      const swapUnsigned = order?.order?.transactions?.swap || [];
      if (closeUnsigned.length + swapUnsigned.length === 0) {
        throw new Error("LPAgent close order returned no transactions. Check the position, selected output, and relay order response.");
      }

      const closeSigned = await signAndSimulateRelayTransactions(closeUnsigned, wallet, {
        label: "zap-out close",
        allowedDebitMints: relayAllowedDebitMints,
        maxSolLoss: 0.05,
        requiredStaticAccounts: [wallet.publicKey.toString(), position_address],
      });
      const swapSigned = await signAndSimulateRelayTransactions(swapUnsigned, wallet, {
        label: "zap-out swap",
        allowedDebitMints: relayAllowedDebitMints,
        maxSolLoss: 0.05,
        requiredStaticAccounts: [wallet.publicKey.toString()],
      });

      relaySubmitted = true;
      const submit = await agentMeridianJson("/execution/zap-out/submit", {
        method: "POST",
        headers: getAgentMeridianHeaders({ json: true }),
        body: JSON.stringify({
          requestId: order.requestId,
          lastValidBlockHeight: order?.order?.lastValidBlockHeight,
          transactions: {
            close: closeSigned,
            swap: swapSigned,
          },
        }),
      });

      const claimTxHashes = [];
      const closeTxHashes = normalizeExecutionSignatures(submit);
      const txHashes = [...claimTxHashes, ...closeTxHashes];

      await new Promise((resolve) => setTimeout(resolve, 5000));
      _positionsCacheAt = 0;

      let closedConfirmed = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const refreshed = await getMyPositions({ force: true, silent: true });
          const stillOpen = refreshed?.positions?.some((p) => p.position === position_address);
          if (!stillOpen) {
            closedConfirmed = true;
            break;
          }
          log("close_warn", `Relay close still appears open after submit (attempt ${attempt + 1}/4)`);
        } catch (e) {
          log("close_warn", `Relay close verification failed (attempt ${attempt + 1}/4): ${e.message}`);
        }
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 3000));
      }

      if (!closedConfirmed) {
        return {
          success: false,
          error: "Close submit succeeded but position still appears open after verification window",
          position: position_address,
          pool: poolAddress,
          close_txs: closeTxHashes,
          txs: txHashes,
        };
      }

      recordClose(position_address, reason || "agent decision");

      if (tracked) {
        const deployedAt = new Date(tracked.deployed_at).getTime();
        const minutesHeld = Math.floor((Date.now() - deployedAt) / 60000);
        let minutesOOR = 0;
        if (tracked.out_of_range_since) {
          minutesOOR = Math.floor((Date.now() - new Date(tracked.out_of_range_since).getTime()) / 60000);
        }

        let pnlUsd = 0;
        let pnlTrueUsd = 0;
        let pnlPct = 0;
        let finalValueUsd = 0;
        let initialUsd = 0;
        let feesUsd = tracked.total_fees_claimed_usd || 0;
        try {
          const closedUrl = `https://dlmm.datapi.meteora.ag/positions/${poolAddress}/pnl?user=${wallet.publicKey.toString()}&status=closed&pageSize=50&page=1`;
          for (let attempt = 0; attempt < 6; attempt++) {
            const res = await fetch(closedUrl);
            if (res.ok) {
              const data = await res.json();
              const posEntry = (data.positions || []).find((entry) => entry.positionAddress === position_address);
              if (posEntry) {
                pnlTrueUsd = safeNum(posEntry.pnlUsd);
                pnlUsd = config.management.solMode ? getClosedPnlValue(posEntry, true) : pnlTrueUsd;
                pnlPct = getClosedPnlPct(posEntry, config.management.solMode);
                finalValueUsd = parseFloat(posEntry.allTimeWithdrawals?.total?.usd || 0);
                initialUsd = parseFloat(posEntry.allTimeDeposits?.total?.usd || 0);
                feesUsd = parseFloat(posEntry.allTimeFees?.total?.usd || 0) || feesUsd;
                break;
              }
            }
            if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 5000));
          }
        } catch (e) {
          log("close_warn", `Relay closed PnL fetch failed: ${e.message}`);
        }

        const closeBaseMint = livePosition?.base_mint || pool.lbPair.tokenXMint.toString();
        const signalSnapshot = resolvePerformanceSignalSnapshot({
          poolAddress,
          baseMint: closeBaseMint,
          tracked,
        });

        let exitMarket = {};
        try {
          const { default: fetch } = await import("node-fetch").catch(() => ({ default: globalThis.fetch }));
          const exitDetail = await fetch(`https://pool-discovery-api.datapi.meteora.ag/pools?page_size=1&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}&timeframe=${encodeURIComponent(config.screening?.timeframe || "5m")}`).then(r => r.json()).catch(() => null);
          const ep = exitDetail?.data?.[0];
          if (ep) {
            exitMarket = {
              exit_mcap: parseFloat(ep?.token_x?.market_cap) || null,
              exit_tvl: parseFloat(ep?.tvl ?? ep?.active_tvl) || null,
              exit_volume: parseFloat(ep?.volume) || null,
            };
          }
        } catch { /* non-blocking */ }

        await recordPerformance(withLineagePerformance(tracked, {
          position: position_address,
          pool: poolAddress,
          pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
          base_mint: closeBaseMint,
          strategy: tracked.strategy,
          bin_range: tracked.bin_range,
          bin_step: tracked.bin_step || null,
          volatility: tracked.volatility ?? null,
          fee_tvl_ratio: tracked.fee_tvl_ratio || null,
          organic_score: tracked.organic_score || null,
          amount_sol: tracked.amount_sol,
          fees_earned_usd: feesUsd,
          final_value_usd: finalValueUsd,
          initial_value_usd: initialUsd,
          minutes_in_range: minutesHeld - minutesOOR,
          minutes_held: minutesHeld,
          close_reason: reason || "agent decision",
          signal_snapshot: signalSnapshot,
          entry_mcap: tracked.entry_mcap ?? null,
          entry_tvl: tracked.entry_tvl ?? null,
          entry_volume: tracked.entry_volume ?? null,
          entry_holders: tracked.entry_holders ?? null,
          ...exitMarket,
        }));

        appendDecision({
          type: "close",
          actor: "MANAGER",
          pool: poolAddress,
          pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
          position: position_address,
          summary: `Relay closed at ${pnlPct.toFixed(2)}%`,
          reason: reason || "agent decision",
          risks: [
            minutesOOR > 0 ? `out of range ${minutesOOR}m` : null,
            tracked.volatility != null ? `volatility ${tracked.volatility}` : null,
          ].filter(Boolean),
          metrics: {
            pnl_usd: pnlUsd,
            pnl_pct: pnlPct,
            fees_usd: feesUsd,
            minutes_held: minutesHeld,
          },
        });

        return {
          success: true,
          relay: true,
          request_id: order.requestId,
          position: position_address,
          pool: poolAddress,
          pool_name: tracked.pool_name || poolMeta.name || null,
          claim_txs: claimTxHashes,
          close_txs: closeTxHashes,
          txs: txHashes,
          pnl_usd: pnlUsd,
          pnl_pct: pnlPct,
          base_mint: closeBaseMint,
        };
      }

      appendDecision({
        type: "close",
        actor: "MANAGER",
        pool: poolAddress,
        pool_name: poolMeta.name || poolAddress.slice(0, 8),
        position: position_address,
        summary: "Relay closed position",
        reason: reason || "agent decision",
        metrics: {},
      });

      return {
        success: true,
        relay: true,
        request_id: order.requestId,
        position: position_address,
        pool: poolAddress,
        pool_name: poolMeta.name || null,
        claim_txs: claimTxHashes,
        close_txs: closeTxHashes,
        txs: txHashes,
        base_mint: livePosition?.base_mint || null,
      };
      } catch (relayError) {
        if (relaySubmitted) throw relayError;
        log("close_warn", `Relay zap-out failed before submit; falling back to local close + Jupiter autoswap: ${relayError.message}`);
      }
    }

    // Clear cached pool so SDK loads fresh position fee state
    poolCache.delete(poolAddress.toString());
    const pool = await getPool(poolAddress);

    const positionPubKey = new PublicKey(position_address);
    const claimTxHashes = [];
    const closeTxHashes = [];

    // ─── Step 1: Claim Fees (to clear account state) ───────────
    const recentlyClaimed = tracked?.last_claim_at && (Date.now() - new Date(tracked.last_claim_at).getTime()) < 60_000;
    try {
      if (recentlyClaimed) {
        log("close", `Step 1: Skipping claim — fees already claimed ${Math.round((Date.now() - new Date(tracked.last_claim_at).getTime()) / 1000)}s ago`);
      } else {
        log("close", `Step 1: Claiming fees for ${position_address}`);
        const positionData = await pool.getPosition(positionPubKey);
        const claimTxs = await pool.claimSwapFee({
          owner: wallet.publicKey,
          position: positionData,
        });
        if (claimTxs && claimTxs.length > 0) {
          for (const tx of claimTxs) {
            const claimHash = await sendAndConfirmTransaction(getConnection(), tx, [wallet]);
            claimTxHashes.push(claimHash);
          }
          log("close", `Step 1 OK (claim only): ${claimTxHashes.join(", ")}`);
        }
      }
    } catch (e) {
      log("close_warn", `Step 1 (Claim) failed or nothing to claim: ${e.message}`);
    }

    // ─── Step 2: Remove Liquidity & Close ──────────────────────
    let hasLiquidity = false;
    let closeFromBinId = -887272;
    let closeToBinId = 887272;
    try {
      const positionDataForClose = await pool.getPosition(positionPubKey);
      const processed = positionDataForClose?.positionData;
      if (processed) {
        closeFromBinId = processed.lowerBinId ?? closeFromBinId;
        closeToBinId = processed.upperBinId ?? closeToBinId;
        const bins = Array.isArray(processed.positionBinData) ? processed.positionBinData : [];
        hasLiquidity = bins.some((bin) => new BN(bin.positionLiquidity || "0").gt(new BN(0)));
      }
    } catch (e) {
      log("close_warn", `Could not check liquidity state: ${e.message}`);
    }

    if (hasLiquidity) {
      log("close", `Step 2: Removing liquidity and closing account`);
      const closeTx = await pool.removeLiquidity({
        user: wallet.publicKey,
        position: positionPubKey,
        fromBinId: closeFromBinId,
        toBinId: closeToBinId,
        bps: new BN(10000),
        shouldClaimAndClose: true,
      });

      for (const tx of Array.isArray(closeTx) ? closeTx : [closeTx]) {
        const txHash = await sendAndConfirmTransaction(getConnection(), tx, [wallet]);
        closeTxHashes.push(txHash);
      }
    } else {
      log("close", `Step 2: No position liquidity detected, closing account`);
      const closeTx = await pool.closePosition({
        owner: wallet.publicKey,
        position: { publicKey: positionPubKey },
      });
      const txHash = await sendAndConfirmTransaction(getConnection(), closeTx, [wallet]);
      closeTxHashes.push(txHash);
    }
    const txHashes = [...claimTxHashes, ...closeTxHashes];
    log("close", `Step 2 OK (close only): ${closeTxHashes.join(", ") || "none"}`);
    log("close", `SUCCESS txs: ${txHashes.join(", ")}`);
    // Wait for RPC to reflect withdrawn balances before returning — prevents
    // agent from seeing zero balance when attempting post-close swap
    await new Promise(r => setTimeout(r, 5000));
    _positionsCacheAt = 0;

    let closedConfirmed = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const refreshed = await getMyPositions({ force: true, silent: true });
        const stillOpen = refreshed?.positions?.some((p) => p.position === position_address);
        if (!stillOpen) {
          closedConfirmed = true;
          break;
        }
        log("close_warn", `Position ${position_address} still appears open after close txs (attempt ${attempt + 1}/4)`);
      } catch (e) {
        log("close_warn", `Close verification failed (attempt ${attempt + 1}/4): ${e.message}`);
      }
      if (attempt < 3) await new Promise((r) => setTimeout(r, 3000));
    }

    if (!closedConfirmed) {
      return {
        success: false,
        error: "Close transactions sent but position still appears open after verification window",
        position: position_address,
        pool: poolAddress,
        claim_txs: claimTxHashes,
        close_txs: closeTxHashes,
        txs: txHashes,
      };
    }

    recordClose(position_address, reason || "agent decision");

    // Record performance for learning
    if (tracked) {
      const deployedAt = new Date(tracked.deployed_at).getTime();
      const minutesHeld = Math.floor((Date.now() - deployedAt) / 60000);

      let minutesOOR = 0;
      if (tracked.out_of_range_since) {
        minutesOOR = Math.floor((Date.now() - new Date(tracked.out_of_range_since).getTime()) / 60000);
      }

      const shouldRejectClosedPnl = (pct, closeReasonText) => {
        if (!Number.isFinite(pct)) return false;
        const reasonText = String(closeReasonText || "").toLowerCase();
        const stopLossTriggered = reasonText.includes("stop loss");
        // Meteora sometimes briefly reports absurd closed pnl while the record is settling.
        // Trust legitimate stop-loss disasters, but reject obviously unsettled outliers otherwise.
        return !stopLossTriggered && pct <= -90;
      };

      // Fetch closed PnL from API — authoritative source after withdrawal settles
      let pnlUsd = 0;
      let pnlTrueUsd = 0;
      let pnlPct = 0;
      let finalValueUsd = 0;
      let initialUsd = 0;
      let feesUsd = tracked.total_fees_claimed_usd || 0;
      try {
        const closedUrl = `https://dlmm.datapi.meteora.ag/positions/${poolAddress}/pnl?user=${wallet.publicKey.toString()}&status=closed&pageSize=50&page=1`;
        for (let attempt = 0; attempt < 6; attempt++) {
          const res = await fetch(closedUrl);
          if (res.ok) {
            const data = await res.json();
            const posEntry = (data.positions || []).find(p => p.positionAddress === position_address);
            if (posEntry) {
              const nextPnlUsd = safeNum(posEntry.pnlUsd);
              const nextPnlValue = config.management.solMode ? getClosedPnlValue(posEntry, true) : nextPnlUsd;
              const nextPnlPct = getClosedPnlPct(posEntry, config.management.solMode);
              const nextFinalValueUsd = parseFloat(posEntry.allTimeWithdrawals?.total?.usd || 0);
              const nextInitialUsd = parseFloat(posEntry.allTimeDeposits?.total?.usd || 0);
              const nextFeesUsd = parseFloat(posEntry.allTimeFees?.total?.usd || 0) || feesUsd;

              if (shouldRejectClosedPnl(nextPnlPct, reason || tracked?.close_reason)) {
                log("close_warn", `Rejected unsettled closed PnL for ${position_address.slice(0, 8)} on attempt ${attempt + 1}/6: ${nextPnlPct.toFixed(2)}%`);
              } else {
                pnlTrueUsd    = nextPnlUsd;
                pnlUsd        = nextPnlValue;
                pnlPct        = nextPnlPct;
                finalValueUsd = nextFinalValueUsd;
                initialUsd    = nextInitialUsd;
                feesUsd       = nextFeesUsd;
                log("close", `Closed PnL from API: pnl=${pnlUsd.toFixed(2)} ${config.management.solMode ? "SOL" : "USD"} (${pnlPct.toFixed(2)}%), withdrawn=${finalValueUsd.toFixed(2)} USD, deposited=${initialUsd.toFixed(2)} USD`);
                break;
              }
            } else {
              log("close_warn", `Position not found in status=closed response (attempt ${attempt + 1}/6) — may still be settling`);
            }
          }
          if (attempt < 5) await new Promise((r) => setTimeout(r, 5000));
        }
      } catch (e) {
        log("close_warn", `Closed PnL fetch failed: ${e.message}`);
      }
      // Fallback to pre-close cache snapshot if closed API had no data
      if (finalValueUsd === 0) {
        const cachedPos = _positionsCache?.positions?.find(p => p.position === position_address);
        if (cachedPos) {
          pnlTrueUsd    = cachedPos.pnl_true_usd ?? (config.management.solMode ? 0 : cachedPos.pnl_usd) ?? 0;
          pnlUsd        = config.management.solMode ? (cachedPos.pnl_usd ?? 0) : pnlTrueUsd;
          pnlPct        = cachedPos.pnl_pct   ?? 0;
          feesUsd       = (cachedPos.collected_fees_true_usd || 0) + (cachedPos.unclaimed_fees_true_usd || 0);
          initialUsd    = tracked.initial_value_usd || 0;
          if (initialUsd > 0) {
            // Keep fallback internally consistent using USD-only cached metrics.
            finalValueUsd = Math.max(0, initialUsd + pnlTrueUsd - feesUsd);
            if (!config.management.solMode) pnlPct = (pnlTrueUsd / initialUsd) * 100;
          } else {
            finalValueUsd = cachedPos.total_value_true_usd ?? cachedPos.total_value_usd ?? 0;
            initialUsd = Math.max(0, finalValueUsd + feesUsd - pnlTrueUsd);
          }
          log("close_warn", `Using cached pnl fallback because closed API has not settled yet`);
        }
      }

      const closeBaseMint = pool.lbPair.tokenXMint.toString();
      const signalSnapshot = resolvePerformanceSignalSnapshot({
        poolAddress,
        baseMint: closeBaseMint,
        tracked,
      });

      let exitMarket = {};
      try {
        const exitDetail = await fetch(`https://pool-discovery-api.datapi.meteora.ag/pools?page_size=1&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}&timeframe=${encodeURIComponent(config.screening?.timeframe || "5m")}`).then(r => r.json()).catch(() => null);
        const ep = exitDetail?.data?.[0];
        if (ep) {
          exitMarket = {
            exit_mcap: parseFloat(ep?.token_x?.market_cap) || null,
            exit_tvl: parseFloat(ep?.tvl ?? ep?.active_tvl) || null,
            exit_volume: parseFloat(ep?.volume) || null,
          };
        }
      } catch { /* non-blocking */ }

      await recordPerformance(withLineagePerformance(tracked, {
        position: position_address,
        pool: poolAddress,
        pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
        base_mint: closeBaseMint,
        strategy: tracked.strategy,
        bin_range: tracked.bin_range,
        bin_step: tracked.bin_step || null,
        volatility: tracked.volatility ?? null,
        fee_tvl_ratio: tracked.fee_tvl_ratio || null,
        organic_score: tracked.organic_score || null,
        amount_sol: tracked.amount_sol,
        fees_earned_usd: feesUsd,
        final_value_usd: finalValueUsd,
        initial_value_usd: initialUsd,
        minutes_in_range: minutesHeld - minutesOOR,
        minutes_held: minutesHeld,
        close_reason: reason || "agent decision",
        signal_snapshot: signalSnapshot,
        entry_mcap: tracked.entry_mcap ?? null,
        entry_tvl: tracked.entry_tvl ?? null,
        entry_volume: tracked.entry_volume ?? null,
        entry_holders: tracked.entry_holders ?? null,
        ...exitMarket,
      }));

      appendDecision({
        type: "close",
        actor: "MANAGER",
        pool: poolAddress,
        pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
        position: position_address,
        summary: `Closed at ${pnlPct.toFixed(2)}%`,
        reason: reason || "agent decision",
        risks: [
          minutesOOR > 0 ? `out of range ${minutesOOR}m` : null,
          tracked.volatility != null ? `volatility ${tracked.volatility}` : null,
        ].filter(Boolean),
        metrics: {
          pnl_usd: pnlUsd,
          pnl_pct: pnlPct,
          fees_usd: feesUsd,
          minutes_held: minutesHeld,
        },
      });

      return {
        success: true,
        position: position_address,
        pool: poolAddress,
        pool_name: tracked.pool_name || poolMeta.name || null,
        claim_txs: claimTxHashes,
        close_txs: closeTxHashes,
        txs: txHashes,
        pnl_usd: pnlUsd,
        pnl_pct: pnlPct,
        base_mint: closeBaseMint,
      };
    }

    appendDecision({
      type: "close",
      actor: "MANAGER",
      pool: poolAddress,
      pool_name: poolMeta.name || poolAddress.slice(0, 8),
      position: position_address,
      summary: "Closed position",
      reason: reason || "agent decision",
      metrics: {},
    });

    return {
      success: true,
      position: position_address,
      pool: poolAddress,
      pool_name: poolMeta.name || null,
      claim_txs: claimTxHashes,
      close_txs: closeTxHashes,
      txs: txHashes,
      base_mint: pool.lbPair.tokenXMint.toString(),
    };
  } catch (error) {
    log("close_error", error.message);
    return { success: false, error: error.message };
  }
}

// ─── Helpers ──────────────────────────────────────────────────
async function lookupPoolForPosition(position_address, walletAddress) {
  // Check state registry first (fast path)
  const tracked = getTrackedPosition(position_address);
  if (tracked?.pool) return tracked.pool;

  // Check in-memory positions cache
  const cached = _positionsCache?.positions?.find((p) => p.position === position_address);
  if (cached?.pool) return cached.pool;

  // SDK scan (last resort)
  const { DLMM } = await getDLMM();
  const allPositions = await DLMM.getAllLbPairPositionsByUser(
    getConnection(),
    new PublicKey(walletAddress)
  );

  for (const [lbPairKey, positionData] of Object.entries(allPositions)) {
    for (const pos of positionData.lbPairPositionsData || []) {
      if (pos.publicKey.toString() === position_address) return lbPairKey;
    }
  }

  throw new Error(`Position ${position_address} not found in open positions`);
}

// ─── Meridian-OP: Reshape / partial liquidity ops ───────────────

/** Raw on-chain balances: token X (smallest unit) and SOL (native + wSOL ATA, lamports). */
async function readRawBalances(owner, xMint) {
  const conn = getConnection();
  const sumParsed = (res) => (res?.value || []).reduce(
    (acc, a) => acc.add(new BN(a.account?.data?.parsed?.info?.tokenAmount?.amount || "0")),
    new BN(0),
  );
  const [native, xAccs, wsolAccs] = await Promise.all([
    conn.getBalance(owner, "confirmed"),
    conn.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(xMint) }, "confirmed"),
    conn.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(config.tokens.SOL) }, "confirmed"),
  ]);
  return { x: sumParsed(xAccs), sol: new BN(String(native)).add(sumParsed(wsolAccs)) };
}

const RESHAPE_STRATEGIES = () => ({ spot: _StrategyType?.Spot, curve: _StrategyType?.Curve, bid_ask: _StrategyType?.BidAsk });

/**
 * Reshape: withdraw ALL liquidity (+claim, close account) WITHOUT swapping, then open a
 * new position around the current active bin: token X above (up to the lineage anchor
 * top bin), SOL Y below — both with `reshapeStrategy` (default bid_ask).
 *
 * Safety order:
 *   1. plan the new range and verify its bin arrays already exist BEFORE touching funds;
 *   2. measure wallet balance deltas around the withdrawal (exact amounts redeployed);
 *   3. if the redeploy fails, the old position is recorded closed and the result says
 *      `funds_in_wallet: true` + base_mint so the caller swaps the token back to SOL.
 * PnL lineage: the new position stores pnl_factor = 1 + (chained PnL at reshape) so the
 * stop loss / trailing keep measuring from the original capital.
 */
/**
 * Meridian-OP: open ONE position over [minBinId, maxBinId] and fund each side with its own shape:
 *   - SOL (Y) over [minBinId .. activeBinId]   with yStrategyType (default spot)
 *   - token (X) over [activeBinId+1 .. maxBinId] with xStrategyType (default bid_ask)
 * The SOL leg is the same single-sided-Y-ending-at-active pattern deployPosition uses.
 * Errors thrown after the position account exists carry `positionCreated = true`.
 */
export async function submitSplitShapePositionTxs({
  pool, wallet, positionKeypair, minBinId, activeBinId, maxBinId,
  totalXLamports, totalYLamports, xStrategyType, yStrategyType, label = "reshape",
  sendTx = (tx, signers) => sendAndConfirmTransaction(getConnection(), tx, signers), // injectable for tests
}) {
  const txHashes = [];
  const slippage = config.standalone.enabled ? 1 : 10; // SDK expects percent
  const send = async (txs, signers) => {
    for (const tx of Array.isArray(txs) ? txs : [txs]) {
      const hash = await sendTx(tx, signers);
      txHashes.push(hash);
    }
  };

  // 1. Empty position spanning the whole range.
  if (maxBinId - minBinId > 69) {
    const createTxs = await pool.createExtendedEmptyPosition(minBinId, maxBinId, positionKeypair.publicKey, wallet.publicKey);
    const arr = Array.isArray(createTxs) ? createTxs : [createTxs];
    for (let i = 0; i < arr.length; i++) await send(arr[i], i === 0 ? [wallet, positionKeypair] : [wallet]);
  } else {
    await send(await pool.createEmptyPosition({ positionPubKey: positionKeypair.publicKey, minBinId, maxBinId, user: wallet.publicKey }), [wallet, positionKeypair]);
  }
  log(label, `Empty position created ${minBinId}→${maxBinId}`);

  const addLeg = async (from, to, x, y, strategyType, what) => {
    if (to < from) return;
    const params = { positionPubKey: positionKeypair.publicKey, user: wallet.publicKey, totalXAmount: x, totalYAmount: y, strategy: { minBinId: from, maxBinId: to, strategyType }, slippage };
    const txs = to - from > 69 ? await pool.addLiquidityByStrategyChunkable(params) : await pool.addLiquidityByStrategy(params);
    await send(txs, [wallet]);
    log(label, `${what} added ${from}→${to}`);
  };
  try {
    if (totalYLamports.gt(new BN(0))) await addLeg(minBinId, activeBinId, new BN(0), totalYLamports, yStrategyType, "SOL leg");
    if (totalXLamports.gt(new BN(0))) await addLeg(activeBinId + 1, maxBinId, totalXLamports, new BN(0), xStrategyType, "Token leg");
  } catch (e) {
    e.positionCreated = true;
    throw e;
  }
  return txHashes;
}

/** Withdraw everything from (or just close) a position the bot doesn't track. Best effort. */
async function closeUntrackedPosition(pool, wallet, positionPubKey) {
  const conn = getConnection();
  const pd = (await pool.getPosition(positionPubKey).catch(() => null))?.positionData;
  const hasLiquidity = Array.isArray(pd?.positionBinData) && pd.positionBinData.some((b) => new BN(b.positionLiquidity || "0").gt(new BN(0)));
  const txs = hasLiquidity
    ? await pool.removeLiquidity({ user: wallet.publicKey, position: positionPubKey, fromBinId: pd.lowerBinId, toBinId: pd.upperBinId, bps: new BN(10000), shouldClaimAndClose: true })
    : await pool.closePosition({ owner: wallet.publicKey, position: { publicKey: positionPubKey } });
  for (const tx of Array.isArray(txs) ? txs : [txs]) await sendAndConfirmTransaction(conn, tx, [wallet]);
  log("reshape", `Half-built position ${positionPubKey.toString().slice(0, 8)} closed — funds back in wallet`);
}

/**
 * Meridian-OP in-place, token-only reshape (reshapeMode "token_only", default).
 * Same position: withdraw ONLY the bins above the active bin (the token side), then put that
 * token back into the same bins [active+1 .. upper] with reshapeTokenStrategy (bid_ask).
 * SOL bins at/below the active bin are untouched (stay spot). No new position, no swap, no
 * lineage PnL chaining (Meteora PnL counts the withdraw + re-deposit, so it stays continuous).
 * If the re-deposit fails the token is in the wallet: result.funds_in_wallet lets the executor
 * sell it back to SOL (guarded); the position itself stays open and managed.
 */
async function reshapeTokenOnly({ position_address, tracked, reason, tokenStrategyName }) {
  const wallet = getWallet();
  const poolAddress = tracked.pool || await lookupPoolForPosition(position_address, wallet.publicKey.toString());
  await getDLMM();
  const xStrategyType = RESHAPE_STRATEGIES()[tokenStrategyName];
  if (xStrategyType === undefined) return { success: false, error: `Invalid reshape token strategy ${tokenStrategyName}` };
  poolCache.delete(poolAddress.toString());
  const pool = await getPool(poolAddress);
  const xMint = pool.lbPair.tokenXMint.toString();
  const positionPubKey = new PublicKey(position_address);
  const pd = (await pool.getPosition(positionPubKey))?.positionData;
  if (!pd) return { success: false, error: "Position data unavailable" };
  const activeBinId = (await pool.getActiveBin()).binId;
  const fromBin = activeBinId + 1;
  const toBin = pd.upperBinId;
  const binsWithToken = (pd.positionBinData || []).filter((b) => b.binId >= fromBin && b.binId <= toBin && Number(b.positionXAmount || 0) > 0).length;
  const base = { position: position_address, new_position: position_address, in_place: true, pool: poolAddress, pool_name: tracked.pool_name || null, base_mint: xMint, strategy: `token ${tokenStrategyName} (SOL bins stay spot)`, bins_above: Math.max(0, toBin - fromBin + 1), bins_below: 0 };
  if (fromBin > toBin || binsWithToken === 0) return { ...base, success: false, error: "No token bins above the active bin to reshape" };

  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_reshape: { ...base, active_bin: activeBinId, from_bin: fromBin, to_bin: toBin, token_bins: binsWithToken }, message: "DRY RUN — no transaction sent" };
  }
  log("reshape", `Token-only reshape ${tracked.pool_name || position_address.slice(0, 8)}: bins ${fromBin}→${toBin} (${binsWithToken} with token) → ${tokenStrategyName}, SOL bins untouched — ${reason}`);

  const conn = getConnection();
  // Compound fees (reshapeCompoundFees): claim first; token fee joins the token re-deposit
  // (bid-ask above price); SOL fee goes into the SOL bins as spot (reshapeCompoundSolTo
  // "spot_below") or stays in the wallet ("wallet"). Skipped when fees are too small.
  const cfg = config.management;
  const live = _positionsCache?.positions?.find((p) => p.position === position_address);
  const unclaimedUsd = Number(live?.unclaimed_fees_true_usd ?? 0) || 0;
  const minFeeUsd = Number(cfg.reshapeCompoundMinUsd ?? 2 * Number(cfg.reshapeCostUsd ?? 0.25));
  const compound = cfg.reshapeCompoundFees !== false && unclaimedUsd >= minFeeUsd;
  const solStrategyType = RESHAPE_STRATEGIES()[cfg.reshapeSolStrategy || "spot"] ?? RESHAPE_STRATEGIES().spot;
  if (cfg.reshapeCompoundFees !== false && !compound) log("reshape", `Fees $${unclaimedUsd.toFixed(2)} < $${minFeeUsd.toFixed(2)} — reshaping without compounding`);
  let core;
  try {
    core = await withdrawAndRedepositToken({
      pool, wallet, positionPubKey, xMint, fromBin, toBin, xStrategyType,
      sendTx: (tx, signers) => sendAndConfirmTransaction(conn, tx, signers),
      claimFees: compound ? async () => pool.claimSwapFee({ owner: wallet.publicKey, position: await pool.getPosition(positionPubKey) }) : null,
      solCompound: compound && isSolQuote(pool.lbPair.tokenYMint.toString()) && (cfg.reshapeCompoundSolTo ?? "spot_below") === "spot_below"
        ? { fromBin: pd.lowerBinId, strategyType: solStrategyType, gasReserveLamports: Math.floor((cfg.gasReserve ?? 0.2) * 1e9), minLamports: 1_000_000 }
        : null,
      onWarn: (m) => log("reshape_warn", m),
    });
  } catch (e) {
    _positionsCacheAt = 0;
    if (!e.withdrawn) throw e; // nothing moved yet — a plain failure
    const deltaX = e.deltaX ?? new BN(0);
    log("reshape_error", `Token re-deposit failed after withdrawing bins ${fromBin}→${toBin}: ${e.message}`);
    appendDecision({ type: "close", actor: "MANAGER", pool: poolAddress, pool_name: tracked.pool_name, position: position_address, summary: "Token-only reshape: re-deposit failed — token left in wallet", reason: `${reason}; ${e.message}`, metrics: { amount_x_raw: deltaX.toString() } });
    return { ...base, success: false, stage: "redeposit", funds_in_wallet: !deltaX.isZero(), withdraw_txs: e.withdrawTxs, error: `Token re-deposit failed: ${e.message}` };
  }
  _positionsCacheAt = 0;
  const { withdrawTxs, depositTxs, claimTxs = [], solTxs = [], solAdded, deltaX, from, liveActive } = core;
  {
    if (claimTxs.length) recordClaim(position_address, unclaimedUsd);
    const lineage = recordInPlaceReshape(position_address, { activeBin: liveActive, anchorTopBin: tracked.lineage?.anchor_top_bin ?? tracked.bin_range?.max ?? pd.upperBinId });
    const solAddedSol = solAdded ? Number(solAdded.toString()) / 1e9 : 0;
    const compoundNote = claimTxs.length
      ? `fees ~$${unclaimedUsd.toFixed(2)} compounded (token → bid-ask${solAddedSol > 0 ? `, ${solAddedSol.toFixed(4)} SOL → spot below` : ", SOL fee kept in wallet"})`
      : "no fee compounding";
    appendDecision({
      type: "reshape", actor: "MANAGER", pool: poolAddress, pool_name: tracked.pool_name, position: position_address,
      summary: `In-place token reshape → ${tokenStrategyName}: bins ${from}→${toBin}, SOL bins kept spot; ${compoundNote}`,
      reason, metrics: { active_bin: liveActive, amount_x_raw: deltaX.toString(), sol_fee_added: solAddedSol, fees_claimed_usd: claimTxs.length ? unclaimedUsd : 0, reshape_count: lineage?.reshape_count },
    });
    const txCount = claimTxs.length + withdrawTxs.length + depositTxs.length + solTxs.length;
    log("reshape", `SUCCESS — token re-deposited ${from}→${toBin} as ${tokenStrategyName}; ${compoundNote} (${txCount} tx)`);
    return {
      ...base, success: true, bin_range: { min: pd.lowerBinId, max: toBin, active: liveActive }, bins_above: toBin - from + 1,
      amount_sol: solAddedSol, amount_x_raw: deltaX.toString(), reshape_count: lineage?.reshape_count,
      fees_compounded_usd: claimTxs.length ? unclaimedUsd : 0, sol_fee_added: solAddedSol,
      txs: [...claimTxs, ...withdrawTxs, ...depositTxs, ...solTxs],
    };
  }
}

/**
 * Core of the token-only reshape (exported for tests; deps injectable).
 * 1) remove 100% of liquidity in [fromBin .. toBin] (token bins only, no claim/close)
 * 2) measure the token received, 3) re-deposit it X-only over [max(fromBin, active+1) .. toBin].
 * Errors after step 1 carry { withdrawn: true, withdrawTxs, deltaX }.
 */
export async function withdrawAndRedepositToken({
  pool, wallet, positionPubKey, xMint, fromBin, toBin, xStrategyType,
  sendTx, readBalances = readRawBalances, waitMs = 2000,
  claimFees = null,   // async () => claim txs. Compound: claimed token fee joins the token re-deposit.
  solCompound = null, // { fromBin, strategyType, gasReserveLamports, minLamports } -> claimed SOL fee added (Y-only) over [fromBin .. active]
  onWarn = () => {},
}) {
  const slippage = config.standalone.enabled ? 1 : 10;
  const send = async (txs) => {
    const out = [];
    for (const tx of Array.isArray(txs) ? txs : [txs]) out.push(await sendTx(tx, [wallet]));
    return out;
  };
  const addLiquidity = async (params) => {
    const { minBinId, maxBinId } = params.strategy;
    return send(maxBinId - minBinId > 69 ? await pool.addLiquidityByStrategyChunkable(params) : await pool.addLiquidityByStrategy(params));
  };
  const before = await readBalances(wallet.publicKey, xMint);
  // 0. Optional fee claim (non-fatal: on failure the reshape continues without compounding).
  let claimTxs = [];
  if (typeof claimFees === "function") {
    try {
      const txs = await claimFees();
      if (txs && (!Array.isArray(txs) || txs.length)) claimTxs = await send(txs);
    } catch (e) {
      onWarn(`fee claim failed, reshaping without compounding: ${e.message}`);
    }
  }
  const withdrawTxs = await send(await pool.removeLiquidity({ user: wallet.publicKey, position: positionPubKey, fromBinId: fromBin, toBinId: toBin, bps: new BN(10000), shouldClaimAndClose: false }));
  let deltaX = new BN(0);
  let result;
  try {
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    const after = await readBalances(wallet.publicKey, xMint);
    deltaX = BN.max(new BN(0), after.x.sub(before.x)); // withdrawn token + claimed token fee
    if (deltaX.isZero()) throw new Error("no token received from the withdrawn bins");
    const liveActive = (await pool.getActiveBin()).binId;
    const from = Math.max(fromBin, liveActive + 1); // price may have moved a bin meanwhile
    if (from > toBin) throw new Error("active bin moved to the top of the range — nothing to re-deposit into");
    const depositTxs = await addLiquidity({ positionPubKey, user: wallet.publicKey, totalXAmount: deltaX, totalYAmount: new BN(0), strategy: { minBinId: from, maxBinId: toBin, strategyType: xStrategyType }, slippage });
    result = { withdrawTxs, depositTxs, claimTxs, deltaX, from, liveActive, after, solTxs: [], solAdded: new BN(0) };
  } catch (e) {
    Object.assign(e, { withdrawn: true, withdrawTxs, deltaX, claimTxs });
    throw e;
  }

  // 3. Optional SOL-fee compound into the SOL bins (non-fatal: the SOL simply stays in the wallet).
  if (solCompound && claimTxs.length) {
    const feeSol = result.after.sol.sub(before.sol); // claimed SOL fee minus tx fees so far
    const spendable = result.after.sol.sub(new BN(String(solCompound.gasReserveLamports ?? 0)));
    const amountY = BN.min(feeSol, spendable);
    const to = Math.min(result.liveActive, toBin);
    if (amountY.gte(new BN(String(solCompound.minLamports ?? 1_000_000))) && solCompound.fromBin <= to) {
      try {
        result.solTxs = await addLiquidity({ positionPubKey, user: wallet.publicKey, totalXAmount: new BN(0), totalYAmount: amountY, strategy: { minBinId: solCompound.fromBin, maxBinId: to, strategyType: solCompound.strategyType }, slippage });
        result.solAdded = amountY;
      } catch (e) {
        onWarn(`SOL fee compound failed (SOL stays in wallet): ${e.message}`);
      }
    }
  }
  return result;
}

export async function reshapePosition({ position_address, reason = "reshape", strategy = null }) {
  position_address = normalizeMint(position_address);
  const tracked = getTrackedPosition(position_address);
  if (!tracked || tracked.closed) return { success: false, error: "Position is not tracked or already closed" };
  const cfg = config.management;
  if ((cfg.reshapeMode ?? "token_only") !== "full") {
    return reshapeTokenOnly({ position_address, tracked, reason, tokenStrategyName: strategy || cfg.reshapeTokenStrategy || cfg.reshapeStrategy || "bid_ask" });
  }
  // Meridian-OP: separate shapes per side. Token (X, above price) defaults to bid_ask so more is
  // sold on a bigger rebound; SOL (Y, below price) defaults to spot (even DCA). `strategy`
  // (CLI --strategy) / legacy `reshapeStrategy` only set the token side.
  const tokenStrategyName = strategy || cfg.reshapeTokenStrategy || cfg.reshapeStrategy || "bid_ask";
  const solStrategyName = cfg.reshapeSolStrategy || "spot";
  const strategyName = `token ${tokenStrategyName} + SOL ${solStrategyName}`;

  const wallet = getWallet();
  const poolAddress = tracked.pool || await lookupPoolForPosition(position_address, wallet.publicKey.toString());
  await getDLMM();
  const xStrategyType = RESHAPE_STRATEGIES()[tokenStrategyName];
  const yStrategyType = RESHAPE_STRATEGIES()[solStrategyName];
  if (xStrategyType === undefined) return { success: false, error: `Invalid reshape token strategy ${tokenStrategyName}` };
  if (yStrategyType === undefined) return { success: false, error: `Invalid reshape SOL strategy ${solStrategyName}` };

  poolCache.delete(poolAddress.toString());
  const pool = await getPool(poolAddress);
  const xMint = pool.lbPair.tokenXMint.toString();
  if (pool.lbPair.tokenYMint.toString() !== config.tokens.SOL) return { success: false, error: "Reshape requires SOL as token Y" };
  const positionPubKey = new PublicKey(position_address);
  const positionInfo = await pool.getPosition(positionPubKey);
  const pd = positionInfo?.positionData;
  if (!pd) return { success: false, error: "Position data unavailable" };

  const live = (await getMyPositions({ force: true, silent: true }))?.positions?.find((p) => p.position === position_address) || null;
  const chainedPnlPct = live?.pnl_pct ?? null;
  const lineage = tracked.lineage || null;
  const anchorTop = lineage?.anchor_top_bin ?? tracked.bin_range?.max ?? pd.upperBinId;
  const binsBelow = tracked.bin_range?.bins_below ?? config.strategy.defaultBinsBelow ?? config.strategy.minBinsBelow;
  const hasXNow = Number(pd.totalXAmount || 0) > 0;
  const hasYNow = Number(pd.totalYAmount || 0) > 0;

  // 1. Plan + bin-array check before touching funds.
  let activeBinId = (await pool.getActiveBin()).binId;
  let plan = planReshapeRange({ activeBin: activeBinId, anchorTop, binsBelow, hasX: hasXNow, hasY: hasYNow, cfg });
  await assertRangeDoesNotRequireBinArrayInitialization(pool, plan.minBinId, plan.maxBinId);

  if (process.env.DRY_RUN === "true") {
    return {
      dry_run: true,
      would_reshape: { position: position_address, pool: poolAddress, strategy: strategyName, active_bin: activeBinId, ...plan, chained_pnl_pct: chainedPnlPct },
      message: "DRY RUN — no transaction sent",
    };
  }

  log("reshape", `Reshaping ${tracked.pool_name || position_address.slice(0, 8)}: active ${activeBinId}, old ${pd.lowerBinId}→${pd.upperBinId}, plan ${plan.minBinId}→${plan.maxBinId} (${strategyName}) — ${reason}`);

  // 2. Withdraw everything (claim + close), measuring exact deltas.
  const conn = getConnection();
  const oldRent = (await conn.getAccountInfo(positionPubKey, "confirmed"))?.lamports ?? 0;
  const before = await readRawBalances(wallet.publicKey, xMint);
  const withdrawTxs = [];
  const removeTx = await pool.removeLiquidity({
    user: wallet.publicKey,
    position: positionPubKey,
    fromBinId: pd.lowerBinId,
    toBinId: pd.upperBinId,
    bps: new BN(10000),
    shouldClaimAndClose: true,
  });
  for (const tx of Array.isArray(removeTx) ? removeTx : [removeTx]) {
    withdrawTxs.push(await sendAndConfirmTransaction(conn, tx, [wallet]));
  }
  // The old position is gone on-chain from here on: record it, and make every later
  // failure return funds_in_wallet so the executor sells the token back to SOL.
  _positionsCacheAt = 0;
  recordClose(position_address, `reshape: ${reason}`);
  const baseResult = { position: position_address, pool: poolAddress, pool_name: tracked.pool_name || null, base_mint: xMint, withdraw_txs: withdrawTxs };

  const newPosition = Keypair.generate();
  let deployTxs, deltaX, yLamports;
  try {
    await new Promise((r) => setTimeout(r, 2000));
    const after = await readRawBalances(wallet.publicKey, xMint);
    deltaX = BN.max(new BN(0), after.x.sub(before.x));
    const deltaSol = BN.max(new BN(0), after.sol.sub(before.sol));
    log("reshape", `Withdrawn: X=${deltaX.toString()} raw, SOL=${(Number(deltaSol.toString()) / 1e9).toFixed(4)} (txs ${withdrawTxs.join(", ")})`);

    // 3. Redeploy. Keep SOL for the new position's rent (+ buffer) and the gas reserve.
    activeBinId = (await pool.getActiveBin()).binId;
    const hasX = deltaX.gt(new BN(0));
    const rentReserve = Math.ceil(oldRent * 1.5) + 10_000_000; // wider range may cost more rent; +0.01 SOL fees
    const walletSolAfter = Number(after.sol.toString());
    const gasReserveLamports = Math.floor((cfg.gasReserve ?? 0.2) * 1e9);
    yLamports = Math.max(0, Math.min(
      Number(deltaSol.toString()) - rentReserve,
      walletSolAfter - gasReserveLamports - rentReserve,
    ));
    const hasY = yLamports >= 1_000_000; // >= 0.001 SOL
    if (!hasX && !hasY) throw new Error("nothing to redeploy after withdrawal");
    plan = planReshapeRange({ activeBin: activeBinId, anchorTop, binsBelow, hasX, hasY, cfg });
    await assertRangeDoesNotRequireBinArrayInitialization(pool, plan.minBinId, plan.maxBinId);
    deployTxs = await submitSplitShapePositionTxs({
      pool,
      wallet,
      positionKeypair: newPosition,
      minBinId: plan.minBinId,
      activeBinId,
      maxBinId: plan.maxBinId,
      totalXLamports: deltaX,
      totalYLamports: new BN(String(Math.floor(yLamports))),
      xStrategyType,
      yStrategyType,
      label: "reshape",
    });
  } catch (e) {
    log("reshape_error", `Redeploy failed after withdrawal: ${e.message}`);
    if (e.positionCreated) {
      // The new position exists (maybe partly funded) but won't be tracked: close it so its
      // funds return to the wallet, where the funds_in_wallet path sells the token back.
      await closeUntrackedPosition(pool, wallet, newPosition.publicKey)
        .catch((err) => log("reshape_error", `Cleanup of half-built position ${newPosition.publicKey.toString().slice(0, 8)} failed: ${err.message} — close it manually`));
    }
    appendDecision({
      type: "close",
      actor: "MANAGER",
      pool: poolAddress,
      pool_name: tracked.pool_name,
      position: position_address,
      summary: "Reshape redeploy failed — funds left in wallet",
      reason: `${reason}; redeploy error: ${e.message}`,
      metrics: { chained_pnl_pct: chainedPnlPct },
    });
    return { ...baseResult, success: false, stage: "redeploy", funds_in_wallet: true, error: `Redeploy failed: ${e.message}` };
  }
  _positionsCacheAt = 0;

  const newAddress = newPosition.publicKey.toString();
  const pnlFactor = nextPnlFactor(lineage?.pnl_factor ?? 1, chainedPnlPct);
  trackPosition({
    position: newAddress,
    pool: poolAddress,
    pool_name: tracked.pool_name,
    strategy: strategyName,
    bin_range: { min: plan.minBinId, max: plan.maxBinId, bins_below: plan.bins_below, bins_above: plan.bins_above },
    bin_step: pool.lbPair.binStep,
    volatility: tracked.volatility,
    fee_tvl_ratio: tracked.fee_tvl_ratio,
    organic_score: tracked.organic_score,
    amount_sol: Math.round(yLamports / 1e9 * 1e6) / 1e6,
    amount_x: Number(deltaX.toString()),
    active_bin: activeBinId,
    initial_value_usd: tracked.initial_value_usd,
    signal_snapshot: tracked.signal_snapshot,
    entry_mcap: tracked.entry_mcap,
    entry_tvl: tracked.entry_tvl,
    entry_volume: tracked.entry_volume,
    entry_holders: tracked.entry_holders,
  });
  setPositionLineage(newAddress, {
    root_position: lineage?.root_position ?? position_address,
    previous_position: position_address,
    initial_value_usd: lineage?.initial_value_usd ?? tracked.initial_value_usd ?? null,
    started_at: lineage?.started_at ?? tracked.deployed_at,
    pnl_factor: pnlFactor,
    reshape_count: (lineage?.reshape_count ?? 0) + 1,
    anchor_top_bin: anchorTop,
    last_reshape_at: new Date().toISOString(),
    last_reshape_bin: activeBinId,
    // Own-PnL: keep the ORIGINAL SOL committed and add the old position's absolute PnL (SOL).
    cost_basis_sol: lineage?.cost_basis_sol ?? tracked.cost_basis_sol ?? tracked.amount_sol ?? null,
    carried_pnl_sol: (Number(lineage?.carried_pnl_sol) || 0) + (Number(live?.pnl_sol) || 0),
  }, { peak_pnl_pct: tracked.peak_pnl_pct ?? 0, trailing_active: !!tracked.trailing_active });
  // Exit watch / partial TP state follow the lineage.
  if (tracked.trigger_wallets?.length) setTriggerWallets(newAddress, tracked.trigger_wallets);
  if (tracked.partial_tp) setPartialTpState(newAddress, tracked.partial_tp);

  appendDecision({
    type: "reshape",
    actor: "MANAGER",
    pool: poolAddress,
    pool_name: tracked.pool_name,
    position: newAddress,
    summary: `Reshaped to ${strategyName}: ${plan.minBinId}→${plan.maxBinId} (token above ${plan.bins_above} bins, SOL below ${plan.bins_below} bins)`,
    reason,
    metrics: {
      previous_position: position_address,
      active_bin: activeBinId,
      chained_pnl_pct: chainedPnlPct,
      reshape_count: (lineage?.reshape_count ?? 0) + 1,
      amount_sol: yLamports / 1e9,
      amount_x_raw: deltaX.toString(),
    },
  });

  log("reshape", `SUCCESS — new position ${newAddress} (${deployTxs.length} tx)`);
  return {
    ...baseResult,
    success: true,
    new_position: newAddress,
    strategy: strategyName,
    bin_range: { min: plan.minBinId, max: plan.maxBinId, active: activeBinId },
    bins_above: plan.bins_above,
    bins_below: plan.bins_below,
    amount_sol: yLamports / 1e9,
    amount_x_raw: deltaX.toString(),
    reshape_count: (lineage?.reshape_count ?? 0) + 1,
    chained_pnl_pct: chainedPnlPct,
    txs: [...withdrawTxs, ...deployTxs],
  };
}

/** Remove `bps` (1-10000) of a position's liquidity, optionally claiming fees. Funds go to the wallet. */
export async function withdrawLiquidity({ position_address, pool_address, bps = 10000, claim_fees = true }) {
  position_address = normalizeMint(position_address);
  const bpsNum = Math.round(Number(bps));
  if (!Number.isFinite(bpsNum) || bpsNum < 1 || bpsNum > 10000) return { success: false, error: "bps must be 1-10000" };
  if (isPaper()) {
    const res = paperWithdraw(position_address, bpsNum);
    if (!res) return { success: false, error: "Paper position not found" };
    _positionsCacheAt = 0;
    if (res.closed) recordClose(position_address, "withdraw 100%");
    return { success: true, paper: true, position: position_address, bps: bpsNum, quote_received: res.quote_received, quote: res.quote, txs: ["paper:withdraw"] };
  }
  if (process.env.DRY_RUN === "true") return { dry_run: true, would_withdraw: { position_address, pool_address, bps: bpsNum }, message: "DRY RUN — no transaction sent" };
  try {
    const wallet = getWallet();
    const poolAddress = pool_address ? normalizeMint(pool_address) : await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    poolCache.delete(poolAddress.toString());
    const pool = await getPool(poolAddress);
    const positionPubKey = new PublicKey(position_address);
    const pd = (await pool.getPosition(positionPubKey))?.positionData;
    if (!pd) return { success: false, error: "Position data unavailable" };
    const txs = await pool.removeLiquidity({
      user: wallet.publicKey,
      position: positionPubKey,
      fromBinId: pd.lowerBinId,
      toBinId: pd.upperBinId,
      bps: new BN(bpsNum),
      shouldClaimAndClose: bpsNum === 10000 && claim_fees,
    });
    const hashes = [];
    for (const tx of Array.isArray(txs) ? txs : [txs]) hashes.push(await sendAndConfirmTransaction(getConnection(), tx, [wallet]));
    if (claim_fees && bpsNum < 10000) {
      try {
        const claimTxs = await pool.claimSwapFee({ owner: wallet.publicKey, position: await pool.getPosition(positionPubKey) });
        for (const tx of claimTxs || []) hashes.push(await sendAndConfirmTransaction(getConnection(), tx, [wallet]));
      } catch (e) {
        log("withdraw_warn", `Claim after partial withdraw failed: ${e.message}`);
      }
    }
    _positionsCacheAt = 0;
    if (bpsNum === 10000 && claim_fees) recordClose(position_address, "withdraw 100%");
    return { success: true, position: position_address, pool: poolAddress, bps: bpsNum, base_mint: pool.lbPair.tokenXMint.toString(), txs: hashes };
  } catch (e) {
    log("withdraw_error", e.message);
    return { success: false, error: e.message };
  }
}

/** Add liquidity to an existing position across its current range. Amounts in UI units. */
export async function addLiquidity({ position_address, pool_address, amount_x = 0, amount_y = 0, strategy = "spot", single_sided_x = false }) {
  position_address = normalizeMint(position_address);
  const x = Number(amount_x || 0), y = Number(single_sided_x ? 0 : amount_y || 0);
  if (!(x >= 0) || !(y >= 0) || (x === 0 && y === 0)) return { success: false, error: "Provide a positive amount_x and/or amount_y" };
  if (process.env.DRY_RUN === "true") return { dry_run: true, would_add: { position_address, pool_address, amount_x: x, amount_y: y, strategy }, message: "DRY RUN — no transaction sent" };
  try {
    const wallet = getWallet();
    const poolAddress = pool_address ? normalizeMint(pool_address) : await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    await getDLMM();
    const strategyType = RESHAPE_STRATEGIES()[strategy];
    if (strategyType === undefined) return { success: false, error: `Invalid strategy ${strategy}` };
    poolCache.delete(poolAddress.toString());
    const pool = await getPool(poolAddress);
    const positionPubKey = new PublicKey(position_address);
    const pd = (await pool.getPosition(positionPubKey))?.positionData;
    if (!pd) return { success: false, error: "Position data unavailable" };
    let xDecimals = 9;
    if (x > 0) {
      const info = await getConnection().getParsedAccountInfo(new PublicKey(pool.lbPair.tokenXMint));
      xDecimals = info.value?.data?.parsed?.info?.decimals ?? 9;
    }
    const txs = await pool.addLiquidityByStrategy({
      positionPubKey,
      user: wallet.publicKey,
      totalXAmount: new BN(Math.floor(x * Math.pow(10, xDecimals)).toString()),
      totalYAmount: new BN(Math.floor(y * 1e9).toString()),
      strategy: { minBinId: pd.lowerBinId, maxBinId: pd.upperBinId, strategyType },
      slippage: config.standalone.enabled ? 1 : 10,
    });
    const hashes = [];
    for (const tx of Array.isArray(txs) ? txs : [txs]) hashes.push(await sendAndConfirmTransaction(getConnection(), tx, [wallet]));
    _positionsCacheAt = 0;
    return { success: true, position: position_address, pool: poolAddress, amount_x: x, amount_y: y, strategy, txs: hashes };
  } catch (e) {
    log("add_liquidity_error", e.message);
    return { success: false, error: e.message };
  }
}
