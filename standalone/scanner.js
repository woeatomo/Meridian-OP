// Deterministic pool scanner — the primary entry source.
//
// discover (Meteora pool discovery, server-side filters)
//   → pre-filter (exact token/SOL DLMM, thresholds, blacklist, cooldowns,
//     already held, already attempted)
//   → score (fee/active-TVL, boosted by recent smart-wallet deposits)
//   → deep screen the top N in score order (screenMint: Jupiter audit,
//     on-chain mint checks, 30m volatility) + entry filter (no falling
//     token) + optional rebound filter (proven dip recovery).
//     Without the rebound filter the first pass wins; with it, every top-N
//     pass is collected and the best rebound-boosted score wins.
//
// Smart wallets never gate an entry here: a candidate with zero wallet
// support is eligible; wallet support only moves it up the ranking.

import { config } from '../config.js';
import { fetchJson } from './rpc.js';
import { rejectPool, screenMint } from './screening.js';
import { checkEntry } from './entry-filter.js';
import { checkRebound } from './rebound-filter.js';
import { isBlacklisted } from '../token-blacklist.js';
import { isBaseMintOnCooldown, isPoolOnCooldown } from '../pool-memory.js';

const DISCOVERY = 'https://pool-discovery-api.datapi.meteora.ag/pools';
// Attempt statuses that block another entry on the same mint (pruned after 24h).
const BLOCKING_ATTEMPTS = new Set(['entered', 'proposed', 'submitting']);

export function discoveryFilters(s, now = Date.now()) {
  return [
    'base_token_has_critical_warnings=false',
    'quote_token_has_critical_warnings=false',
    'base_token_has_high_single_ownership=false',
    'pool_type=dlmm',
    `base_token_market_cap>=${s.minMcap}`,
    `base_token_market_cap<=${s.maxMcap}`,
    `base_token_holders>=${s.minHolders}`,
    `volume>=${s.minVolume}`,
    `tvl>=${s.minTvl}`,
    s.maxTvl != null ? `tvl<=${s.maxTvl}` : null,
    `dlmm_bin_step>=${s.minBinStep}`,
    `dlmm_bin_step<=${s.maxBinStep}`,
    `fee_active_tvl_ratio>=${s.minFeeActiveTvlRatio}`,
    `base_token_organic_score>=${s.minOrganic}`,
    `quote_token_organic_score>=${s.minQuoteOrganic}`,
    // Token age server-side, so young tokens never crowd out the deep-screen slots.
    s.minTokenAgeHours != null ? `base_token_created_at<=${now - s.minTokenAgeHours * 3_600_000}` : null,
    s.maxTokenAgeHours != null ? `base_token_created_at>=${now - s.maxTokenAgeHours * 3_600_000}` : null,
  ].filter(Boolean).join('&&');
}

export async function discoverPools(s = config.screening, scan = config.scanner) {
  const params = new URLSearchParams({
    page_size: String(scan.pageSize),
    filter_by: discoveryFilters(s),
    timeframe: s.timeframe,
  });
  if (scan.category) params.set('category', scan.category);
  const result = await fetchJson(`${DISCOVERY}?${params}`);
  if (!Array.isArray(result?.data)) throw new Error('Invalid pool discovery response');
  return result.data;
}

/**
 * Distinct smart-wallet groups that added meaningful liquidity to `mint`
 * within the boost window. Uses the monitor's persisted events.
 */
export function walletSupport(events, mint, { windowMin, minDepositSol, walletGroups = {} }, now = Date.now()) {
  const groups = new Set();
  for (const e of events || []) {
    if (e.mint !== mint || e.at > now || now - e.at > windowMin * 60_000) continue;
    if (!(e.depositSol >= minDepositSol)) continue;
    groups.add(walletGroups[e.wallet] || e.wallet);
  }
  return groups.size;
}

export function scoreCandidate(pool, support, scan = config.scanner) {
  const base = Number(pool.fee_active_tvl_ratio) || 0;
  const boost = Math.min(scan.walletBoostMax, support * scan.walletBoostPerWallet);
  return base * (1 + Math.max(0, boost));
}

/**
 * Pure ranking step. Returns { ranked: [{ pool, mint, support, score }], rejected: [{ pool, reason }] }.
 * Side-effecting lookups (blacklist, cooldowns) are injectable for tests.
 */
export function rankCandidates(pools, {
  events = [],
  heldPools = new Set(),
  heldMints = new Set(),
  attempts = {},
  now = Date.now(),
  screening = config.screening,
  scan = config.scanner,
  standalone = config.standalone,
  isMintBlocked = mint => isBlacklisted(mint) || isBaseMintOnCooldown(mint),
  isPoolBlocked = address => isPoolOnCooldown(address),
} = {}) {
  const ranked = [];
  const rejected = [];
  const seenMints = new Set();
  for (const p of pools) {
    const mint = p?.token_x?.address;
    const address = p?.pool_address;
    const reject = reason => rejected.push({ pool: address ?? 'unknown', mint, reason });
    if (!mint || !address) { reject('Malformed pool row'); continue; }
    const why = rejectPool(p, mint, screening, { requireVolatility: false });
    if (why) { reject(why); continue; }
    if (heldPools.has(address)) { reject('Already holding this pool'); continue; }
    if (heldMints.has(mint)) { reject('Already holding this token'); continue; }
    const attempt = attempts[mint];
    if (attempt && (BLOCKING_ATTEMPTS.has(attempt.status) || (attempt.status === 'failed' && (attempt.failures ?? 0) >= 2))) {
      reject(`Mint already attempted (${attempt.status})`); continue;
    }
    if (isPoolBlocked(address)) { reject('Pool cooldown'); continue; }
    if (isMintBlocked(mint)) { reject('Token is blocked or on cooldown'); continue; }
    const support = walletSupport(events, mint, {
      windowMin: scan.walletBoostWindowMin,
      minDepositSol: standalone.minDepositSol,
      walletGroups: standalone.walletGroups,
    }, now);
    ranked.push({ pool: p, mint, support, score: scoreCandidate(p, support, scan) });
  }
  ranked.sort((a, b) => b.score - a.score
    || (Number(b.pool.active_tvl) || 0) - (Number(a.pool.active_tvl) || 0)
    || a.pool.pool_address.localeCompare(b.pool.pool_address));
  // One pool per mint: keep the best-scoring pool of each token.
  const unique = ranked.filter(c => !seenMints.has(c.mint) && seenMints.add(c.mint));
  return { ranked: unique, rejected };
}

/**
 * One read-only scan. Never deploys. Returns
 * { candidate: { mint, pool_address, support, score, screened } | null, considered, rejected[] }.
 */
export async function scanOnce(context = {}, {
  discover = discoverPools, screen = screenMint, entryCheck = checkEntry, reboundCheck = checkRebound,
  rebound = config.reboundFilter,
} = {}) {
  const pools = await discover();
  const { ranked, rejected } = rankCandidates(pools, context);
  const limit = Math.max(1, config.scanner.deepScreenCount);
  const passed = [];
  // Per deep-screened candidate: key metrics and where it stopped (for /candidate).
  const evaluated = [];
  const note = (c, stage, reason, screened = null, extra = {}) => {
    const row = { mint: c.mint, pool_address: c.pool.pool_address, score: c.score, support: c.support, stage, reason, metrics: candidateMetrics(c.pool, screened?.token), ...extra };
    evaluated.push(row);
    return row;
  };
  for (const c of ranked.slice(0, limit)) {
    let screened;
    try {
      screened = await screen(c.mint, { poolAddress: c.pool.pool_address });
    } catch (e) {
      rejected.push({ pool: c.pool.pool_address, mint: c.mint, reason: `screen error: ${e.message}` });
      note(c, "screen", `screen error: ${e.message}`);
      continue;
    }
    if (!screened.pass) {
      rejected.push({ pool: c.pool.pool_address, mint: c.mint, reason: screened.reason });
      note(c, "screen", screened.reason);
      continue;
    }
    const filter = await entryCheck(c.pool.pool_address);
    if (filter.block) {
      rejected.push({ pool: c.pool.pool_address, mint: c.mint, reason: filter.reason });
      note(c, "entry filter", filter.reason, screened);
      continue;
    }
    const candidate = { mint: c.mint, pool_address: c.pool.pool_address, support: c.support, score: c.score, screened, recovery_rate: null };
    if (!rebound?.enabled) {
      note(c, "selected", null, screened);
      return { candidate, considered: pools.length, ranked: ranked.length, rejected, evaluated, deepScreened: limit };
    }
    const rb = await reboundCheck(c.pool.pool_address);
    if (rb.block) {
      rejected.push({ pool: c.pool.pool_address, mint: c.mint, reason: rb.reason });
      note(c, "rebound", rb.reason, screened);
      continue;
    }
    candidate.recovery_rate = rb.recovery_rate;
    candidate.score = c.score * (1 + Math.max(0, rebound.boost) * (rb.recovery_rate ?? 0));
    candidate.row = note(c, "passed", null, screened, { score: candidate.score, recovery_rate: rb.recovery_rate });
    passed.push(candidate);
  }
  passed.sort((a, b) => b.score - a.score);
  passed.forEach((p, i) => {
    p.row.stage = i === 0 ? "selected" : "passed";
    p.row.reason = i === 0 ? null : "lower score than the selected candidate";
    delete p.row; // keep the returned candidate free of the bookkeeping link
  });
  return { candidate: passed[0] ?? null, considered: pools.length, ranked: ranked.length, rejected, evaluated, deepScreened: limit };
}

const num = v => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * Main screening numbers for one candidate. Pool numbers come from the
 * discovery row; token numbers from the Jupiter record when it was screened.
 */
export function candidateMetrics(pool, token = null) {
  const created = Date.parse(token?.createdAt ?? "");
  return {
    symbol: token?.symbol ?? pool?.token_x?.symbol ?? null,
    fee_active_tvl_ratio: num(pool?.fee_active_tvl_ratio),
    volume: num(pool?.volume),
    tvl: num(pool?.tvl),
    active_tvl: num(pool?.active_tvl),
    bin_step: num(pool?.dlmm_params?.bin_step),
    volatility: num(pool?.volatility),
    mcap: num(token?.mcap ?? pool?.token_x?.market_cap),
    holders: num(token?.holderCount ?? pool?.token_x?.holders),
    organic: num(token?.organicScore ?? pool?.token_x?.organic_score),
    top10_pct: num(token?.audit?.topHoldersPercentage),
    age_h: Number.isFinite(created) ? Math.round((Date.now() - created) / 3_600_000) : null,
  };
}
