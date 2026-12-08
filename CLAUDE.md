# Meridian engineering guide

Branch `op-xllm`: the app is a fully deterministic bot. Entries come from the pool scanner (`standalone/scanner.js`); smart wallets are an optional supporting signal (score boost + optional fast entry via `walletFastEntry`). There is no legacy mode or LLM decision path. The previous implementation is preserved on the local `legacy` branch at `fd835b7` (and earlier commits).

## Entry points and modules

- `index.js`: daemon startup; exports a deterministic management pass.
- `cli.js`: explicit read commands and manual close/claim/swap; `start` launches the daemon. `screen --mint` is read-only.
- `setup.js`: standalone configuration wizard; enables shadow mode.
- `standalone/runtime.js`: signal pursuit, screening deadlines, entry execution, deterministic management, fast exit polling, heartbeat, process lock.
- `standalone/monitor.js`: subscriptions, transaction queue, baseline, signature backfill.
- `standalone/events.js`: DLMM event-CPI decoding and position/exposure checks. SDK is loaded lazily.
- `standalone/store.js`: persisted deduplication, convergence windows, cooldowns, and recovery attempts.
- `standalone/screening.js`: focused mint/pool screening using Solana, Meteora, and Jupiter.
- `standalone/scanner.js`: primary entry source — Meteora pool discovery → rank (fee/active-TVL, wallet boost) → deep screen top N → entry filter.
- `standalone/entry-filter.js`: no entry into a falling token (5m candles; `entryFilterEnabled` toggle; fail-open without candles).
- `standalone/rebound-filter.js`: only tokens with proven dip recovery (1h candles; `reboundFilterEnabled` toggle; fail-closed without history unless `reboundFailOpen`).
- `standalone/paper.js`: paper trading in shadow mode (`paperBalanceSol` > 0): virtual balance/positions, live-price marking, same exit rules, `paper-trades.json` ledger, `paper-report`/`paper-reset` CLI.
- `standalone/balances.js`, `standalone/rpc.js`: standard RPC balances, cached prices, read fallback.
- `standalone/views.js`: Telegram `/candidate` and `/position` formatting; `scanOnce` returns `evaluated` (per-candidate stage/reason/metrics) for it. The candidate preview is read-only.
- `standalone/rpc-health.js`: read-only RPC/data-API probe (Telegram `/rpc`, `cli.js rpc-health`); shows hosts only, never URLs or keys.
- `standalone/transactions.js`: in-process priority queue for wallet writes; exits precede queued entries.
- `tools/executor.js`: deploy/close/claim/swap dispatch, transaction preflight checks, notifications, post-close swaps.
- `tools/dlmm.js`: local Meteora SDK transactions and Meteora position/PnL reads. Preserve lazy SDK loading, position cache invalidation, and pool-rent checks.
- `tools/pnl.js`: optional on-chain PnL engine and Meteora cost-basis reads.
- `tools/wallet.js`: balances and direct Jupiter swaps.
- `exit-rules.js`, `state.js`: deterministic rules and position tracking.
- `performance.js`: local performance accounting and pool cooldown updates. Uses the existing `lessons.json` schema, preserving historical data.
- `pool-memory.js`, `token-blacklist.js`, `dev-blocklist.js`: local history and safety filters.
- `smart-wallets.js`: local LP watchlist CRUD.
- `telegram.js`: outbound notifications only.

## Invariants

- Entries come from the scanner and (optionally) wallet convergence; both go through `enterCandidate` (serialized), full screening, the entry filter, the rebound filter (when enabled) and `finalRecheck`. Token age is filtered in the discovery query (`discoveryFilters`). The bot must keep running with zero smart wallets. The CLI `scan` command is read-only — never add a CLI deploy bypass.
- OOR: left side closes after `outOfRangeWaitMinutes` (state.js); right side is timer-only `oorRightWaitMinutes` (exit-rules.js rule 4). Only OOR-left closes count toward the repeated-OOR cooldown (`pool-memory.js#isOorCloseReason`).
- Jupiter referral defaults to 0 bps; only env vars enable it.
- `shadowMode` forces `DRY_RUN=true` across transaction paths. Paper trading exists only under shadow mode and never signs or sends; it replaces wallet balance/position reads for entry gates only.
- Missing data must not be interpreted as empty positions or spendable funds.
- Keep entry screening independent of exit polling. Serialize wallet mutations through the existing queue.
- Preserve `before_submit` and `on_prepared` hooks and persisted attempt recovery.
- Read fresh positions and funds before deployment. Preserve position limits, duplicate guards, range floors, and bin-array initialization checks.
- The `minBinsBelow` floor is 35. Only token-X / SOL-token-Y pools are supported for execution.
- Never import the old agent, prompt, HiveMind, or server adapters into the active graph.
- Do not edit user secrets, runtime state, or the local archive branch as part of routine refactors.

## Configuration and state

`config.js` loads `user-config.json` once. The example file documents supported settings. Restart after changes. Secrets belong in environment variables or `.env`; never commit them. Keep existing ignored JSON state and logs intact.

## Checks

Run `npm test` after changes. `test/test-standalone.js` covers convergence, event parsing, screening, balances, priority ordering, and exits. `test/cleanup.test.js` checks module resolution, no-network imports, CLI surface, and mocked Meteora position mapping. Do not start the live daemon or send transactions to validate a refactor.
