#!/usr/bin/env node
/**
 * meridian — Solana DLMM LP Agent CLI
 * Direct tool invocation with JSON output. Agent-native.
 */

import "./modules/net-defaults.js"; // must stay first: IPv4-first + longer connect attempts
import { loadEnv } from "./envcrypt.js";
import { parseArgs } from "util";
import os from "os";
import fs from "fs";
import path from "path";

// ─── DRY_RUN must be set before any tool imports ─────────────────
if (process.argv.includes("--dry-run")) process.env.DRY_RUN = "true";

// ─── Load .env from ~/.meridian/ if present ──────────────────────
const meridianDir = path.join(os.homedir(), ".meridian");
const meridianEnv = path.join(meridianDir, ".env");
if (fs.existsSync(meridianEnv)) {
  loadEnv({
    envPath: meridianEnv,
    keyPath: path.join(meridianDir, ".envrypt"),
    override: false,
  });
}

// ─── Output helpers ───────────────────────────────────────────────
function out(data) {
  process.stdout.write(JSON.stringify(data, null, 2) + "\n");
}

function die(msg, extra = {}) {
  process.stderr.write(JSON.stringify({ error: msg, ...extra }) + "\n");
  process.exit(1);
}

// ─── SKILL.md generation ──────────────────────────────────────────
const SKILL_MD = `# meridian — Solana DLMM LP Agent CLI

Data dir: ~/.meridian/

## Commands

### meridian balance
Returns wallet SOL and token balances.
\`\`\`
Output: { wallet, sol, sol_usd, usdc, tokens: [{mint, symbol, balance, usd_value}], total_usd }
\`\`\`

### meridian positions
Returns all open DLMM positions.
\`\`\`
Output: { positions: [{position, pool, pair, in_range, age_minutes, ...}], total_positions }
\`\`\`

### meridian pnl <position_address>
Returns PnL for a specific position.
\`\`\`
Output: { pnl_pct, pnl_usd, unclaimed_fee_usd, all_time_fees_usd, current_value_usd, lower_bin, upper_bin, active_bin }
\`\`\`

### meridian screen [--dry-run] [--silent]
Runs one AI screening cycle to find and deploy new positions.
\`\`\`
Output: { done: true, report: "..." }
\`\`\`

### meridian manage [--dry-run] [--silent]
Runs one AI management cycle over open positions.
\`\`\`
Output: { done: true, report: "..." }
\`\`\`

### meridian deploy --pool <addr> --amount <sol> [--bins-below 69] [--bins-above 0] [--strategy bid_ask|spot] [--dry-run]
Deploys a new LP position. All safety checks apply.
\`\`\`
Output: { success, position, pool_name, txs, price_range, bin_step }
\`\`\`

### meridian claim --position <addr>
Claims accumulated swap fees for a position.
\`\`\`
Output: { success, position, txs, base_mint }
\`\`\`

### meridian close --position <addr> [--skip-swap] [--dry-run]
Closes a position. Auto-swaps base token to SOL unless --skip-swap.
\`\`\`
Output: { success, pnl_pct, pnl_usd, txs, base_mint }
\`\`\`

### meridian swap --from <mint> --to <mint> --amount <n> [--dry-run]
Swaps tokens via Jupiter. Use "SOL" as mint shorthand.
\`\`\`
Output: { success, tx, input_amount, output_amount }
\`\`\`

### meridian candidates [--limit 5]
Returns top pool candidates fully enriched: pool metrics, token audit, holders, smart wallets, narrative, active bin, pool memory.
\`\`\`
Output: { candidates: [{name, pool, bin_step, fee_pct, volume, tvl, organic_score, active_bin, smart_wallets, token: {holders, audit, global_fees_sol, ...}, holders, narrative, pool_memory}] }
\`\`\`

### meridian study --pool <addr> [--limit 4]
Studies top LPers on a pool. Returns behaviour patterns, hold times, win rates, strategies.
\`\`\`
Output: { pool, patterns: {top_lper_count, avg_hold_hours, avg_win_rate, ...}, lpers: [{owner, summary, positions}] }
\`\`\`

### meridian token-info --query <mint_or_symbol>
Returns token audit, mcap, launchpad, price stats, fee data.
\`\`\`
Output: { results: [{mint, symbol, mcap, launchpad, audit, stats_1h, global_fees_sol, ...}] }
\`\`\`

### meridian token-holders --mint <addr> [--limit 20]
Returns holder distribution, bot %, top holder concentration.
\`\`\`
Output: { mint, holders, top_10_real_holders_pct, bundlers_pct_in_top_100, global_fees_sol, ... }
\`\`\`

### meridian token-narrative --mint <addr>
Returns AI-generated narrative about the token.
\`\`\`
Output: { mint, narrative }
\`\`\`

### meridian pool-detail --pool <addr> [--timeframe 5m]
Returns detailed pool metrics for a specific pool.
\`\`\`
Output: { pool, name, bin_step, fee_pct, volume, tvl, volatility, ... }
\`\`\`

### meridian search-pools --query <name_or_symbol> [--limit 10]
Searches pools by name or token symbol.
\`\`\`
Output: { pools: [{pool, name, bin_step, fee_pct, tvl, volume, ...}] }
\`\`\`

### meridian active-bin --pool <addr>
Returns the current active bin for a pool.
\`\`\`
Output: { pool, binId, price }
\`\`\`

### meridian wallet-positions --wallet <addr>
Returns DLMM positions for any wallet address.
\`\`\`
Output: { wallet, positions: [...], total_positions }
\`\`\`

### meridian config get
Returns the full runtime config.

### meridian config set <key> <value>
Updates a config key. Parses value as JSON when possible.
\`\`\`
Valid keys: minTvl, maxTvl, minVolume, maxPositions, deployAmountSol, managementIntervalMin, screeningIntervalMin, managementModel, screeningModel, generalModel, autoSwapAfterClaim, minClaimAmount, outOfRangeWaitMinutes
\`\`\`

### meridian lessons [--limit 50]
Lists all lessons from lessons.json. Shows rule, tags, pinned status, outcome, role.
\`\`\`
Output: { total, lessons: [{id, rule, tags, outcome, pinned, role, created_at}] }
\`\`\`

### meridian lessons add <text>
Adds a manual lesson with outcome=manual, role=null (applies to all roles).
\`\`\`
Output: { saved: true, rule, outcome, role }
\`\`\`

### meridian pool-memory --pool <addr>
Returns deploy history for a specific pool from pool-memory.json.
\`\`\`
Output: { pool_address, known, name, total_deploys, win_rate, avg_pnl_pct, last_outcome, notes, history }
\`\`\`

### meridian evolve
Runs evolveThresholds() over all closed position data and updates user-config.json.
\`\`\`
Output: { evolved, changes, rationale }
\`\`\`

### meridian blacklist add --mint <addr> --reason <text>
Permanently blacklists a token mint so it is never deployed into.
\`\`\`
Output: { blacklisted, mint, reason }
\`\`\`

### meridian blacklist list
Lists all blacklisted token mints with reasons and timestamps.
\`\`\`
Output: { count, blacklist: [{mint, symbol, reason, added_at}] }
\`\`\`

### meridian performance [--limit 200]
Shows all closed position performance history with summary stats.
\`\`\`
Output: { summary: { total_positions_closed, total_pnl_usd, avg_pnl_pct, win_rate_pct, total_lessons }, count, positions: [...] }
\`\`\`

### meridian discord-signals [clear]
Shows pending Discord signal queue from the discord-listener process.
\`\`\`
Output: { count, pending, processed, signals: [{id, symbol, pool, author, channel, queued_at, rug_score, status}] }
\`\`\`

### meridian start [--dry-run]
Starts the autonomous agent with cron jobs (management + screening).

## Flags
--dry-run     Skip all on-chain transactions
--silent      Suppress Telegram notifications for this run
`;

fs.mkdirSync(meridianDir, { recursive: true });
fs.writeFileSync(path.join(meridianDir, "SKILL.md"), SKILL_MD);

// ─── Parse args ───────────────────────────────────────────────────
const argv = process.argv.slice(2);
const subcommand = argv.find(a => !a.startsWith("-"));
const sub2 = argv.filter(a => !a.startsWith("-"))[1]; // for "config get/set"
const silent = argv.includes("--silent");

if (!subcommand || subcommand === "help" || argv.includes("--help")) {
  process.stdout.write(SKILL_MD);
  process.exit(0);
}

// ─── Parse flags ──────────────────────────────────────────────────
const { values: flags } = parseArgs({
  args: argv,
  options: {
    pool:       { type: "string" },
    amount:     { type: "string" },
    position:   { type: "string" },
    from:       { type: "string" },
    to:         { type: "string" },
    strategy:   { type: "string" },
    query:      { type: "string" },
    mint:       { type: "string" },
    wallet:     { type: "string" },
    timeframe:  { type: "string" },
    reason:     { type: "string" },
    address:    { type: "string" },
    name:       { type: "string" },
    category:   { type: "string" },
    type:       { type: "string" },
    "bins-below": { type: "string" },
    "bins-above": { type: "string" },
    "amount-x":   { type: "string" },
    "amount-y":   { type: "string" },
    "bps":        { type: "string" },
    "no-claim":   { type: "boolean" },
    "skip-swap":  { type: "boolean" },
    "dry-run":    { type: "boolean" },
    "silent":     { type: "boolean" },
    limit:        { type: "string" },
  },
  allowPositionals: true,
  strict: false,
});

// ─── Commands ─────────────────────────────────────────────────────

switch (subcommand) {

  // ── balance ──────────────────────────────────────────────────────
  case "balance": {
    const { getWalletBalances } = await import("./tools/wallet.js");
    out(await getWalletBalances({}));
    break;
  }

  // ── positions ────────────────────────────────────────────────────
  case "positions": {
    const { getMyPositions } = await import("./tools/dlmm.js");
    out(await getMyPositions({ force: true }));
    break;
  }

  // ── pnl <position_address> ───────────────────────────────────────
  case "pnl": {
    const posAddr = argv.find((a, i) => !a.startsWith("-") && i > 0 && argv[i - 1] !== "--position" && a !== "pnl");
    const positionAddress = flags.position || posAddr;
    if (!positionAddress) die("Usage: meridian pnl <position_address>");

    const { getTrackedPosition } = await import("./state.js");
    const { getPositionPnl, getMyPositions } = await import("./tools/dlmm.js");

    let poolAddress;
    const tracked = getTrackedPosition(positionAddress);
    if (tracked?.pool) {
      poolAddress = tracked.pool;
    } else {
      // Fall back: scan positions to find pool
      const pos = await getMyPositions({ force: true });
      const found = pos.positions?.find(p => p.position === positionAddress);
      if (!found) die("Position not found", { position: positionAddress });
      poolAddress = found.pool;
    }

    const pnl = await getPositionPnl({ pool_address: poolAddress, position_address: positionAddress });
    if (tracked?.strategy) pnl.strategy = tracked.strategy;
    if (tracked?.instruction) pnl.instruction = tracked.instruction;
    out(pnl);
    break;
  }

  // ── candidates ───────────────────────────────────────────────────
  case "candidates": {
    const { getTopCandidates } = await import("./tools/screening.js");
    const { getActiveBin } = await import("./tools/dlmm.js");
    const { getTokenInfo, getTokenHolders, getTokenNarrative } = await import("./tools/token.js");
    const { checkSmartWalletsOnPool } = await import("./smart-wallets.js");
    const { recallForPool } = await import("./pool-memory.js");

    const limit = parseInt(flags.limit || "5");
    const raw = await getTopCandidates({ limit });
    const pools = raw.candidates || raw.pools || [];

    const enriched = [];
    for (const pool of pools) {
      const mint = pool.base?.mint;
      const [activeBin, smartWallets, tokenInfo, holders, narrative] = await Promise.allSettled([
        getActiveBin({ pool_address: pool.pool }),
        checkSmartWalletsOnPool({ pool_address: pool.pool }),
        mint ? getTokenInfo({ query: mint }) : Promise.resolve(null),
        mint ? getTokenHolders({ mint }) : Promise.resolve(null),
        mint ? getTokenNarrative({ mint }) : Promise.resolve(null),
      ]);
      const ti = tokenInfo.status === "fulfilled" ? tokenInfo.value?.results?.[0] : null;
      enriched.push({
        pool: pool.pool,
        name: pool.name,
        bin_step: pool.bin_step,
        fee_pct: pool.fee_pct,
        fee_active_tvl_ratio: pool.fee_active_tvl_ratio,
        volume: pool.volume_window,
        tvl: pool.tvl ?? pool.active_tvl,
        volatility: pool.volatility,
        mcap: pool.mcap,
        organic_score: pool.organic_score,
        active_pct: pool.active_pct,
        price_change_pct: pool.price_change_pct,
        active_bin: activeBin.status === "fulfilled" ? activeBin.value?.binId : null,
        smart_wallets: smartWallets.status === "fulfilled" ? (smartWallets.value?.in_pool || []).map(w => w.name) : [],
        token: {
          mint,
          symbol: pool.base?.symbol,
          holders: pool.holders,
          mcap: ti?.mcap,
          launchpad: ti?.launchpad,
          global_fees_sol: ti?.global_fees_sol,
          price_change_1h: ti?.stats_1h?.price_change,
          net_buyers_1h: ti?.stats_1h?.net_buyers,
          audit: {
            top10_pct: ti?.audit?.top_holders_pct,
            bots_pct: ti?.audit?.bot_holders_pct,
          },
        },
        holders: holders.status === "fulfilled" ? holders.value : null,
        narrative: narrative.status === "fulfilled" ? narrative.value?.narrative : null,
        pool_memory: recallForPool(pool.pool) || null,
      });
      await new Promise(r => setTimeout(r, 150)); // avoid 429s
    }

    out({ candidates: enriched, total_screened: raw.total_screened });
    break;
  }

  // ── token-info ──────────────────────────────────────────────────
  case "token-info": {
    const query = flags.query || flags.mint || argv.find((a, i) => !a.startsWith("-") && i > 0 && a !== "token-info");
    if (!query) die("Usage: meridian token-info --query <mint_or_symbol>");
    const { getTokenInfo } = await import("./tools/token.js");
    out(await getTokenInfo({ query }));
    break;
  }

  // ── token-holders ─────────────────────────────────────────────
  case "token-holders": {
    const mint = flags.mint || argv.find((a, i) => !a.startsWith("-") && i > 0 && a !== "token-holders");
    if (!mint) die("Usage: meridian token-holders --mint <addr>");
    const { getTokenHolders } = await import("./tools/token.js");
    const limit = flags.limit ? parseInt(flags.limit) : 20;
    out(await getTokenHolders({ mint, limit }));
    break;
  }

  // ── token-narrative ───────────────────────────────────────────
  case "token-narrative": {
    const mint = flags.mint || argv.find((a, i) => !a.startsWith("-") && i > 0 && a !== "token-narrative");
    if (!mint) die("Usage: meridian token-narrative --mint <addr>");
    const { getTokenNarrative } = await import("./tools/token.js");
    out(await getTokenNarrative({ mint }));
    break;
  }

  // ── pool-detail ───────────────────────────────────────────────
  case "pool-detail": {
    if (!flags.pool) die("Usage: meridian pool-detail --pool <addr> [--timeframe 5m]");
    const { getPoolDetail } = await import("./tools/screening.js");
    out(await getPoolDetail({ pool_address: flags.pool, timeframe: flags.timeframe || "5m" }));
    break;
  }

  // ── search-pools ──────────────────────────────────────────────
  case "search-pools": {
    const query = flags.query || argv.find((a, i) => !a.startsWith("-") && i > 0 && a !== "search-pools");
    if (!query) die("Usage: meridian search-pools --query <name_or_symbol>");
    const { searchPools } = await import("./tools/dlmm.js");
    const limit = flags.limit ? parseInt(flags.limit) : 10;
    out(await searchPools({ query, limit }));
    break;
  }

  // ── active-bin ────────────────────────────────────────────────
  case "active-bin": {
    if (!flags.pool) die("Usage: meridian active-bin --pool <addr>");
    const { getActiveBin } = await import("./tools/dlmm.js");
    out(await getActiveBin({ pool_address: flags.pool }));
    break;
  }

  // ── wallet-positions ──────────────────────────────────────────
  case "wallet-positions": {
    const wallet = flags.wallet || argv.find((a, i) => !a.startsWith("-") && i > 0 && a !== "wallet-positions");
    if (!wallet) die("Usage: meridian wallet-positions --wallet <addr>");
    const { getWalletPositions } = await import("./tools/dlmm.js");
    out(await getWalletPositions({ wallet_address: wallet }));
    break;
  }

  // ── deploy ───────────────────────────────────────────────────────
  case "deploy": {
    if (!flags.pool) die("Usage: meridian deploy --pool <addr> --amount <sol>");
    const amountX = flags["amount-x"] ? parseFloat(flags["amount-x"]) : undefined;
    if (!flags.amount && !amountX) die("--amount or --amount-x is required");

    const { executeTool } = await import("./tools/executor.js");
    out(await executeTool("deploy_position", {
      pool_address: flags.pool,
      amount_y: flags.amount ? parseFloat(flags.amount) : undefined,
      amount_x: amountX,
      strategy: flags.strategy,
      single_sided_x: argv.includes("--single-sided-x"),
      bins_below: flags["bins-below"] ? parseInt(flags["bins-below"]) : undefined,
      bins_above: flags["bins-above"] ? parseInt(flags["bins-above"]) : undefined,
      allow_duplicate_pool: argv.includes("--allow-duplicate-pool"),
    }));
    break;
  }

  // ── claim ────────────────────────────────────────────────────────
  case "claim": {
    if (!flags.position) die("Usage: meridian claim --position <addr>");
    const { executeTool } = await import("./tools/executor.js");
    out(await executeTool("claim_fees", { position_address: flags.position }));
    break;
  }

  // ── close ────────────────────────────────────────────────────────
  case "close": {
    if (!flags.position) die("Usage: meridian close --position <addr>");
    const { executeTool } = await import("./tools/executor.js");
    out(await executeTool("close_position", {
      position_address: flags.position,
      skip_swap: flags["skip-swap"] ?? false,
    }));
    break;
  }

  // ── swap ─────────────────────────────────────────────────────────
  case "swap": {
    if (!flags.from || !flags.to || !flags.amount) die("Usage: meridian swap --from <mint> --to <mint> --amount <n>");
    const { executeTool } = await import("./tools/executor.js");
    out(await executeTool("swap_token", {
      input_mint: flags.from,
      output_mint: flags.to,
      amount: parseFloat(flags.amount),
    }));
    break;
  }

  // ── screen ───────────────────────────────────────────────────────
  case "screen": {
    const { runScreeningCycle } = await import("./index.js");
    const report = await runScreeningCycle({ silent });
    out({ done: true, report: report || "No action taken" });
    break;
  }

  // ── manage ───────────────────────────────────────────────────────
  case "manage": {
    const { runManagementCycle } = await import("./index.js");
    const report = await runManagementCycle({ silent });
    out({ done: true, report: report || "No action taken" });
    break;
  }

  // ── config ───────────────────────────────────────────────────────
  case "config": {
    if (sub2 === "get" || !sub2) {
      const { config } = await import("./config.js");
      out(config);
    } else if (sub2 === "set") {
      const key = argv.filter(a => !a.startsWith("-"))[2];
      const rawVal = argv.filter(a => !a.startsWith("-"))[3];
      if (!key || rawVal === undefined) die("Usage: meridian config set <key> <value>");
      let value = rawVal;
      try { value = JSON.parse(rawVal); } catch { /* keep as string */ }
      const { executeTool } = await import("./tools/executor.js");
      out(await executeTool("update_config", { changes: { [key]: value }, reason: "CLI config set" }));
    } else {
      die(`Unknown config subcommand: ${sub2}. Use: get, set`);
    }
    break;
  }

  // ── study ────────────────────────────────────────────────────────
  case "study": {
    if (!flags.pool) die("Usage: meridian study --pool <addr> [--limit 4]");
    const { studyTopLPers } = await import("./tools/study.js");
    const limit = flags.limit ? parseInt(flags.limit) : 4;
    out(await studyTopLPers({ pool_address: flags.pool, limit }));
    break;
  }

  // ── start ────────────────────────────────────────────────────────
  case "start": {
    const { startCronJobs } = await import("./index.js");
    process.stderr.write("[meridian] Starting autonomous agent...\n");
    startCronJobs();
    break;
  }

  // ── lessons ──────────────────────────────────────────────────────
  case "lessons": {
    if (sub2 === "add") {
      const text = argv.filter(a => !a.startsWith("-")).slice(2).join(" ");
      if (!text) die("Usage: meridian lessons add <text>");
      const { addLesson } = await import("./lessons.js");
      addLesson(text, [], { pinned: false, role: null });
      out({ saved: true, rule: text, outcome: "manual", role: null });
    } else {
      const { listLessons } = await import("./lessons.js");
      const limit = flags.limit ? parseInt(flags.limit) : 50;
      out(listLessons({ limit }));
    }
    break;
  }

  // ── pool-memory ──────────────────────────────────────────────────
  case "pool-memory": {
    if (!flags.pool) die("Usage: meridian pool-memory --pool <addr>");
    const { getPoolMemory } = await import("./pool-memory.js");
    out(getPoolMemory({ pool_address: flags.pool }));
    break;
  }

  // ── evolve ───────────────────────────────────────────────────────
  case "evolve": {
    const { config } = await import("./config.js");
    const { evolveThresholds } = await import("./lessons.js");
    const fs2 = await import("fs");
    const lessonsFile = "./lessons.json";
    let perfData = [];
    if (fs2.existsSync(lessonsFile)) {
      try { perfData = JSON.parse(fs2.readFileSync(lessonsFile, "utf8")).performance || []; } catch { /* no data */ }
    }
    const result = evolveThresholds(perfData, config);
    if (!result) {
      out({ evolved: false, reason: `Need at least 5 closed positions (have ${perfData.length})` });
    } else {
      out({ evolved: Object.keys(result.changes).length > 0, changes: result.changes, rationale: result.rationale });
    }
    break;
  }

  // ── blacklist ────────────────────────────────────────────────────
  case "blacklist": {
    if (sub2 === "add") {
      if (!flags.mint) die("Usage: meridian blacklist add --mint <addr> --reason <text>");
      if (!flags.reason) die("--reason is required");
      const { addToBlacklist } = await import("./token-blacklist.js");
      out(addToBlacklist({ mint: flags.mint, reason: flags.reason }));
    } else if (sub2 === "list" || !sub2) {
      const { listBlacklist } = await import("./token-blacklist.js");
      out(listBlacklist());
    } else {
      die(`Unknown blacklist subcommand: ${sub2}. Use: add, list`);
    }
    break;
  }

  // ── exits (Meridian-OP): recent closes with their exit reason ───
  case "exits": {
    const limit = flags.limit ? parseInt(flags.limit) : 20;
    let perf = [];
    try { perf = JSON.parse(fs.readFileSync(path.join(process.cwd(), "lessons.json"), "utf8")).performance || []; } catch { /* none yet */ }
    const rows = perf.slice(-limit).reverse();
    if (!rows.length) { console.log("No closed positions recorded yet (DRY_RUN closes are not recorded)."); break; }
    const pad = (v, n) => String(v ?? "").slice(0, n).padEnd(n);
    console.log(`${pad("closed (UTC)", 17)} ${pad("pair", 14)} ${pad("PnL %", 8)} ${pad("PnL $", 9)} ${pad("held", 7)} reason`);
    for (const r of rows) {
      const held = r.minutes_held != null ? `${Math.round(r.minutes_held)}m` : "?";
      const extra = r.reshape_count ? ` (after ${r.reshape_count} reshape)` : "";
      const pct = r.pnl_pct_own != null ? `${r.pnl_pct_own}*` : r.pnl_pct;
      console.log(`${pad(String(r.recorded_at || "").replace("T", " ").slice(0, 16), 17)} ${pad(r.pool_name || String(r.pool || "").slice(0, 8), 14)} ${pad(pct, 8)} ${pad(r.pnl_usd, 9)} ${pad(held, 7)} ${r.close_reason || "?"}${extra}`);
    }
    if (rows.some((r) => r.pnl_pct_own != null)) console.log("* = own PnL in SOL vs SOL committed (accurate after reshapes); others = Meteora %, diluted by reshape re-deposits");
    const byReason = {};
    for (const r of perf) {
      const key = String(r.close_reason || "?").replace(/\(.*$/, "").replace(/[-+]?\d[\d.,]*%?/g, "#").trim().slice(0, 40);
      (byReason[key] ||= { n: 0, pnl: 0 }).n++;
      byReason[key].pnl += Number(r.pnl_usd) || 0;
    }
    console.log("\nBy reason (all time):");
    for (const [k, v] of Object.entries(byReason).sort((a, b) => b[1].n - a[1].n)) console.log(`  ${pad(v.n + "x", 5)} ${pad("$" + v.pnl.toFixed(2), 10)} ${k}`);
    break;
  }

  // ── reshapes (Meridian-OP): did reshaping help? reshaped vs never-reshaped closes ───
  case "reshapes": {
    let perf = [];
    try { perf = JSON.parse(fs.readFileSync(path.join(process.cwd(), "lessons.json"), "utf8")).performance || []; } catch { /* none yet */ }
    if (!perf.length) { console.log("No closed positions recorded yet."); break; }
    const pnlOf = (r) => Number(r.pnl_pct_own ?? r.pnl_pct);
    const groups = { "never reshaped": perf.filter((r) => !r.reshape_count), "reshaped": perf.filter((r) => r.reshape_count > 0) };
    const pad = (v, n) => String(v ?? "").slice(0, n).padEnd(n);
    console.log(`${pad("group", 16)} ${pad("closes", 7)} ${pad("win %", 7)} ${pad("avg PnL %", 10)} ${pad("worst %", 9)} total PnL $`);
    for (const [name, rows] of Object.entries(groups)) {
      if (!rows.length) { console.log(`${pad(name, 16)} 0`); continue; }
      const pcts = rows.map(pnlOf).filter(Number.isFinite);
      const win = pcts.length ? (pcts.filter((x) => x > 0).length / pcts.length) * 100 : 0;
      const avg = pcts.length ? pcts.reduce((a, b) => a + b, 0) / pcts.length : 0;
      const total = rows.reduce((a, r) => a + (Number(r.pnl_usd) || 0), 0);
      console.log(`${pad(name, 16)} ${pad(rows.length, 7)} ${pad(win.toFixed(0), 7)} ${pad(avg.toFixed(2), 10)} ${pad(Math.min(...pcts).toFixed(2), 9)} ${total.toFixed(2)}`);
    }
    const reshaped = groups.reshaped.slice(-15).reverse();
    if (reshaped.length) {
      console.log("\nRecent reshaped closes:");
      for (const r of reshaped) console.log(`  ${pad(String(r.recorded_at || "").slice(0, 16).replace("T", " "), 17)} ${pad(r.pool_name, 14)} ${pad(r.reshape_count + "x", 4)} ${pad((r.pnl_pct_own != null ? r.pnl_pct_own + "*" : r.pnl_pct), 8)} ${r.close_reason || "?"}`);
    }
    console.log("\nPnL % with * = own SOL PnL; older rows use Meteora %, which looks better than reality after reshapes.");
    break;
  }

  // ── performance ──────────────────────────────────────────────────
  case "performance": {
    const { getPerformanceHistory, getPerformanceSummary } = await import("./lessons.js");
    const limit = flags.limit ? parseInt(flags.limit) : 200;
    const history = getPerformanceHistory({ hours: 999999, limit });
    const summary = getPerformanceSummary();
    out({ summary, ...history });
    break;
  }

  // ── discord-signals ──────────────────────────────────────────────
  case "discord-signals": {
    const sigFile = path.join(process.cwd(), "discord-signals.json");
    if (!fs.existsSync(sigFile)) {
      out({ count: 0, pending: 0, signals: [], message: "No discord-signals.json found. Is the listener running?" });
      break;
    }
    let signals = [];
    try { signals = JSON.parse(fs.readFileSync(sigFile, "utf8")); } catch { die("Failed to parse discord-signals.json"); }

    if (sub2 === "clear") {
      // Remove processed/old signals (keep pending ones)
      const pending = signals.filter(s => s.status === "pending");
      fs.writeFileSync(sigFile, JSON.stringify(pending, null, 2));
      out({ cleared: signals.length - pending.length, remaining: pending.length });
      break;
    }

    const pending = signals.filter(s => s.status === "pending");
    const processed = signals.filter(s => s.status !== "pending");
    out({
      count: signals.length,
      pending: pending.length,
      processed: processed.length,
      signals: signals.map(s => ({
        id: s.id,
        symbol: s.base_symbol,
        pool: s.pool_address,
        author: s.discord_author,
        channel: s.discord_channel,
        queued_at: s.queued_at,
        rug_score: s.rug_score,
        status: s.status,
        snippet: s.discord_message_snippet?.slice(0, 60),
      })),
    });
    break;
  }

  // ── withdraw-liquidity ─────────────────────────────────────────
  case "withdraw-liquidity": {
    if (!flags.position) die("Usage: meridian withdraw-liquidity --position <addr> --pool <addr> [--bps 10000]");
    if (!flags.pool) die("--pool is required");
    const { withdrawLiquidity } = await import("./tools/dlmm.js");
    out(await withdrawLiquidity({
      position_address: flags.position,
      pool_address: flags.pool,
      bps: flags.bps ? parseInt(flags.bps) : 10000,
      claim_fees: !argv.includes("--no-claim"),
    }));
    break;
  }

  // ── wallets (smart wallets for the standalone entry signal) ────
  case "wallets": {
    const { listSmartWallets, addSmartWallet, removeSmartWallet } = await import("./smart-wallets.js");
    const action = argv.find((a, i) => i > 0 && !a.startsWith("-") && a !== "wallets") || "list";
    if (action === "add") {
      if (!flags.address) die("Usage: meridian wallets add --address <ADDR> --name <NAME> [--type lp|holder] [--category alpha]");
      out(addSmartWallet({ address: flags.address, name: flags.name || flags.address.slice(0, 6), category: flags.category || "alpha", type: flags.type || "lp" }));
    } else if (action === "remove") {
      if (!flags.address) die("Usage: meridian wallets remove --address <ADDR>");
      out(removeSmartWallet({ address: flags.address }));
    } else {
      out(listSmartWallets());
    }
    break;
  }

  // ── rpc (Meridian-OP RPC endpoints health) ────────────────────
  case "rpc": {
    const { checkRpcHealth, formatRpcStatus } = await import("./modules/rpc-health.js");
    await checkRpcHealth();
    // Probe every endpoint once so the report is complete (cheap: one getSlot each).
    const { config } = await import("./config.js");
    config.management.rpcProbeOthersEvery = 1;
    await checkRpcHealth();
    console.log(formatRpcStatus());
    break;
  }

  // ── regime (Meridian-OP regime gate report) ───────────────────
  case "regime": {
    const { getRegimeMetrics, formatRegimeReport } = await import("./modules/regime-runner.js");
    const { regimeGate } = await import("./modules/regime-gate.js");
    const { config } = await import("./config.js");
    const m = await getRegimeMetrics({ force: true });
    const g = regimeGate(m, config.management);
    console.log(`Now: ${g.allow ? "OK" : "WOULD BLOCK"} — ${g.reason}`);
    console.log(formatRegimeReport());
    break;
  }

  // ── rebound (Meridian-OP rebound score, log mode) ─────────────
  case "rebound": {
    const { formatReboundReport } = await import("./modules/rebound-score.js");
    console.log(formatReboundReport());
    break;
  }

  // ── volwatch (Meridian-OP volume watch, log mode) ─────────────
  case "volwatch": {
    const { formatVolumeReport } = await import("./modules/volume-watch.js");
    console.log(formatVolumeReport());
    break;
  }

  // ── guard (Meridian-OP portfolio guard) ───────────────────────
  case "shapes": {
    // v-03: spot vs bid_ask closes (shape selector).  cli.js shapes [--paper|--live]
    const SH = await import("./modules/shape-selector.js");
    const P = await import("./modules/paper.js");
    const paper = argv.includes("--live") ? false : argv.includes("--paper") ? true : P.isPaper();
    console.log(`Shape selector: ${SH.shapeSettings().mode} — ${paper ? "paper" : "live"} closes`);
    console.log(SH.formatShapeReport(SH.buildShapeReport({ paper })));
    break;
  }

  case "paper": {
    // Meridian-OP: paper wallet status / reset.  cli.js paper  |  cli.js paper --reset [--sol 2] [--usdc 100]
    const P = await import("./modules/paper.js");
    const S = await import("./state.js");
    if (argv.includes("--reset")) {
      const num = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? Number(argv[i + 1]) : undefined; };
      // v-03: open paper positions vanish with the wallet — close them in state.json too, otherwise the
      // next start refuses paper mode ("state.json has N open REAL position(s)").
      const openPaper = Object.keys(P.loadPaper().positions || {});
      const s = P.resetPaper({ sol: num("--sol"), usdc: num("--usdc") });
      for (const addr of openPaper) S.recordClose(addr, "paper wallet reset");
      console.log(`Paper wallet reset: ${s.sol} SOL + ${s.usdc} USDC (${openPaper.length} open paper position(s) cleared).`);
      break;
    }
    if (argv.includes("--clear-state")) {
      // v-03: paper folder only. Marks every open position in state.json closed — for paper positions
      // left behind by an older --reset. Refuses outside paper mode so a live bot is never touched.
      if (!P.isPaper()) { console.log("Refused: paper trading is OFF in this folder (set paperTrading: true). Live state is never cleared."); break; }
      const open = S.getTrackedPositions(true);
      for (const pos of open) S.recordClose(pos.position, "cleared from paper folder (paper --clear-state)");
      console.log(`Cleared ${open.length} open position(s) from state.json: ${open.map((p) => p.pool_name || String(p.position).slice(0, 8)).join(", ") || "-"}`);
      break;
    }
    const { priceBalances } = await import("./standalone/balances.js");
    let solPrice = null;
    try { solPrice = (await priceBalances({ sol: 0, tokens: [] })).sol_price; } catch {}
    const s = P.paperSummary(solPrice);
    const realized = Object.entries(s.realized).map(([q, v]) => `${v >= 0 ? "+" : ""}${v.toFixed(q === "SOL" ? 4 : 2)} ${q}`).join(", ") || "-";
    console.log(`Paper trading: ${P.isPaper() ? "ON" : "OFF (set paperTrading: true)"}`);
    console.log(`Wallet:   ${s.sol.toFixed(4)} SOL + ${s.usdc.toFixed(2)} USDC   (start ${s.start?.sol} SOL + ${s.start?.usdc} USDC, since ${s.started_at})`);
    console.log(`Positions: ${s.open} open, ${s.closed} closed (${s.wins} profitable)`);
    console.log(`Realized: ${realized}`);
    break;
  }
  case "guard": {
    const { formatGuardStatus, resetGuardNow, unblockDailyLoss } = await import("./modules/portfolio-runner.js");
    const reset = argv.includes("--reset");
    if (argv.includes("--unblock")) {
      console.log(unblockDailyLoss());
    } else if (reset) {
      const { getMyPositions } = await import("./tools/dlmm.js");
      const { getWalletBalances } = await import("./tools/wallet.js");
      console.log(await resetGuardNow({ getMyPositions, getWalletBalances, clearKill: argv.includes("--clear-kill") }));
    } else {
      console.log(formatGuardStatus());
    }
    break;
  }

  // ── reshape (Meridian-OP) ──────────────────────────────────────
  case "reshape": {
    if (!flags.position) die("Usage: meridian reshape --position <addr> [--strategy bid_ask|spot|curve] [--force]");
    const { executeTool } = await import("./tools/executor.js");
    out(await executeTool("reshape_position", {
      position_address: flags.position,
      strategy: flags.strategy || undefined,
      reason: "manual reshape (CLI)",
      force: argv.includes("--force"),
    }));
    break;
  }

  // ── add-liquidity ──────────────────────────────────────────────
  case "add-liquidity": {
    if (!flags.position) die("Usage: meridian add-liquidity --position <addr> --pool <addr> [--amount-x <n>] [--amount-y <n>]");
    if (!flags.pool) die("--pool is required");
    const { addLiquidity } = await import("./tools/dlmm.js");
    out(await addLiquidity({
      position_address: flags.position,
      pool_address: flags.pool,
      amount_x: flags["amount-x"] ? parseFloat(flags["amount-x"]) : 0,
      amount_y: flags["amount-y"] ? parseFloat(flags["amount-y"]) : 0,
      strategy: flags.strategy || "spot",
      single_sided_x: argv.includes("--single-sided-x"),
    }));
    break;
  }

  default:
    die(`Unknown command: ${subcommand}. Run 'meridian help' for usage.`);
}
