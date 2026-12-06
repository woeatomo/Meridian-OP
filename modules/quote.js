// Meridian-OP quote tokens: which side we deposit (one-sided, below price) and measure PnL in.
//   SOL  — the original mode: amounts / PnL in SOL, close swaps the base token back to SOL.
//   USDC — token-USDC pools: deposit USDC one-sided, PnL in USDC (≈ USD), close swaps to USDC.
// Gas and position rent are always paid in SOL, whatever the quote.

import { config } from "../config.js";

export const QUOTES = {
  SOL: { symbol: "SOL", mint: "So11111111111111111111111111111111111111112", decimals: 9 },
  USDC: { symbol: "USDC", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 },
};

/** Quote info for a mint, or null when it isn't a supported quote. Pure. */
export function quoteByMint(mint) {
  if (!mint) return null;
  return Object.values(QUOTES).find((q) => q.mint === String(mint)) ?? null;
}

/** Allowed quote symbols from config (default ["SOL"]). Pure. */
export function allowedQuotes(cfg = config.screening) {
  const raw = Array.isArray(cfg?.allowedQuotes) && cfg.allowedQuotes.length ? cfg.allowedQuotes : ["SOL"];
  return raw.map((s) => String(s).trim().toUpperCase()).filter((s) => QUOTES[s]);
}

/** Supported AND enabled quote for a mint, else null. Pure. */
export function enabledQuote(mint, cfg = config.screening) {
  const q = quoteByMint(mint);
  return q && allowedQuotes(cfg).includes(q.symbol) ? q : null;
}

export const isSolQuote = (mint) => !mint || String(mint) === QUOTES.SOL.mint;

/**
 * USDC deploy size: clamp((usdc) × positionSizePct, [deployAmountUsdc, maxDeployAmountUsdc]). Pure.
 * Same shape as computeDeployAmount for SOL, but no gas reserve (gas is SOL).
 */
export function computeDeployAmountUsdc(walletUsdc, mgmt = config.management, risk = config.risk) {
  const pct = Number(mgmt.positionSizePct ?? 0.35);
  const floor = Number(mgmt.deployAmountUsdc ?? 25);
  const ceil = Number(risk.maxDeployAmountUsdc ?? 500);
  const dynamic = Math.max(0, Number(walletUsdc) || 0) * pct;
  return Math.floor(Math.min(ceil, Math.max(floor, dynamic)) * 100) / 100;
}

/** Raw integer amount (string) for a UI amount in the quote's decimals. Pure. */
export function toRawAmount(amount, decimals) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n < 0) throw new Error(`invalid amount ${amount}`);
  return BigInt(Math.floor(n * 10 ** decimals)).toString();
}

/**
 * Which enabled quotes the wallet can fund a new position in right now. Pure.
 * balance: getWalletBalances() output ({ sol, usdc }). DRY_RUN callers pass dryRun to skip the check.
 */
export function fundedQuotes(balance, { mgmt = config.management, screening = config.screening, dryRun = false, rentSol = 0.06 } = {}) {
  const out = new Set();
  const enabled = allowedQuotes(screening);
  const sol = Number(balance?.sol);
  const gas = Number(mgmt.gasReserve ?? 0.2);
  if (enabled.includes("SOL") && (dryRun || sol >= Number(mgmt.deployAmountSol) + gas)) out.add("SOL");
  if (enabled.includes("USDC") && (dryRun || (Number(balance?.usdc) >= Number(mgmt.deployAmountUsdc ?? 25) && sol >= gas + rentSol))) out.add("USDC");
  return out;
}
