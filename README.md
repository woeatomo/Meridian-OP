# Meridian

Deterministic Meteora DLMM bot for Solana (branch `op-xllm`). A pool scanner finds and screens entries on its own; tracked smart wallets are an **optional supporting signal**. Positions are managed with deterministic rules. No LLM or Meridian server is required, and the bot runs with zero smart wallets configured.

## Flow

1. **Scanner (primary)** — every `screeningIntervalMin` (default 15) query Meteora pool discovery with the screening thresholds, drop held/attempted/blacklisted/cooldown pools, and rank by fee/active-TVL.
2. **Smart-wallet support (optional)** — tracked LP wallets are watched through Solana WebSocket notifications. Recent deposits into a mint (within `walletBoostWindowMin`) raise its score by `walletBoostPerWallet` per distinct wallet, capped at `walletBoostMax`. With `walletFastEntry` (default on), a convergence of `walletThreshold` wallets inside `walletWindowSec` also triggers an immediate screened entry attempt. Wallets never bypass screening, and their absence never blocks an entry.
3. Deep-screen the top `scanDeepScreenCount` candidates (Jupiter audit, on-chain mint/Token-2022 checks, 30m volatility). The first pass is entered.
4. Recheck price movement, balances (and, for wallet entries, wallet exposure) right before signing.
5. Monitor positions independently and execute rule-based closes and fee claims.

### op-xllm rules

- **Entry filter** (`entryFilterEnabled`, default on): from the pool's 5m candles, no entry when the price fell ≥ `entryMaxDrop1hPct` (10%) in the last hour, or a 15m dump is live (`entryBlockOnDump`: ≥ `dumpPriceDropPct` with heavy red candles, or ≥ 2× that alone). Applied in the scanner (falls through to the next candidate) and in the pre-submit recheck. Fail-open without candle data. Check a pool with `node cli.js entry-check --pool ADDRESS`.
- **Rebound filter** (`reboundFilterEnabled`, on in the example): only tokens that have proven they recover after dips. From the pool's 1h candles over `reboundLookbackHours` (168): at least `reboundMinDips` (2) resolved dips of ≥ `reboundDipPct` (15%), of which ≥ `reboundMinRecoveryRate` (60%) recovered ≥ `reboundRecoverPct` (50%) of the drop within `reboundRecoverHours` (12h); no entry at a fresh window low. Needs `reboundMinHistoryHours` (72h) of data — fail-closed unless `reboundFailOpen`. Applied to scanner and wallet entries; passing candidates get a `reboundBoost` × recovery-rate score boost. Check a pool with `node cli.js rebound-check --pool ADDRESS`.
- **Telegram views**: `/candidate` (🔎 Candidates) shows the last scan — every deep-screened candidate with its key metrics (fee/active TVL, volume, TVL, bin step, volatility, mcap, holders, organic, top-10 %, age, rebound rate), the stage it stopped at and why it was not entered, plus pre-filter reject counts and any pre-scan stop (portfolio full, insufficient SOL). 🔎 Scan now runs a read-only preview (never enters). `/position` (📊 Positions) lists active positions (paper positions in paper mode): entry SOL, PnL in SOL and %, In range / OOR L / OOR R with minutes, fees earned and fee/TVL 24h.
- **RPC health** (Telegram `/rpc` or the 📡 RPC health button; CLI `node cli.js rpc-health`): probes every configured RPC endpoint (`getSlot` latency, `getHealth`, slots behind the freshest endpoint), the monitor stream lag/errors, and the Meteora/Jupiter data APIs. Only hosts are shown, never URLs or API keys.
- **Paper trading** (`paperBalanceSol` > 0 with `shadowMode` on; 2 SOL in the example): entries open virtual positions against a virtual SOL balance, so the real wallet may be empty. Positions are valued from live pool prices (single-sided SOL bins, `strategy` shape), fees are estimated from the pool's 30m fee/active-TVL while in range (`paperFeeMult`), the token side pays `paperSwapCostPct` at close, and the same exits apply (stop loss, trailing TP, take profit, OOR left/right timers, low yield) every `paperPollSec`. Ledger: `paper-trades.json`; results: `node cli.js paper-report`; start over: `node cli.js paper-reset`. Pool cooldowns and performance history are not updated by paper trades.
- **Token age** (`minTokenAgeHours`/`maxTokenAgeHours`) is part of the Meteora discovery query, so young tokens never take the deep-screen slots.
- **Out of range**: OOR left (price below the range, position is all token) closes after `outOfRangeWaitMinutes` (30). OOR right (price above the range, all SOL) closes on a timer only, `oorRightWaitMinutes` (60); there is no bin-distance close.
- **Jupiter referral**: 0 bps by default. A referral is only attached when `JUPITER_REFERRAL_ACCOUNT` and a positive `JUPITER_REFERRAL_FEE_BPS` are both set in the environment.

Shadow mode is the default and forces `DRY_RUN=true` for all transaction paths. It records proposals without submitting them. Read [user-config.example.json](user-config.example.json) for supported settings. Monitoring and screening implementation details are in [standalone/](standalone/).

## Setup

Use Node.js 18 or newer and a Solana RPC provider supporting WebSocket subscriptions and transaction history.

```sh
npm install
npm run setup
node cli.js scan            # optional: one read-only scanner pass
# optional support signal:
node cli.js wallets add --wallet ADDRESS --name NAME
npm start
```

Setup writes `user-config.json` and starts with shadow mode enabled. It preserves existing settings when prompts are left blank. Set credentials in your environment or local `.env`; see [.env.example](.env.example). For read-only operation, `WALLET_ADDRESS` / `walletAddress` can identify the portfolio without a private key. Live signing requires `WALLET_PRIVATE_KEY`.

Supported infrastructure overrides:

| Variable | Purpose |
|---|---|
| `RPC_URL` | Default Solana endpoint and transaction submission |
| `MONITOR_RPC_URL`, `MONITOR_WS_URL` | Wallet monitoring endpoints |
| `BALANCE_RPC_URL` | Standard SOL and token balance reads |
| `FALLBACK_RPC_URL` | Fallback for monitor/balance reads |
| `PNL_SOURCE` | `meteora` (default) or `rpc` |
| `PNL_RPC_URL` | Optional on-chain PnL engine endpoint |
| `JUPITER_API_KEY` | Jupiter price and swap access |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Optional outbound notifications |

Balances use standard RPC, including SPL Token and Token-2022. PnL defaults to Meteora portfolio and position APIs, with an on-chain fallback. Jupiter supplies prices, token data, and swaps. Telegram is notification-only; the previous agent chat and command menus are archived.

To enable live trading, review your thresholds, scanner and shadow results, set `shadowMode` to `false`, remove any `DRY_RUN=true` override, and restart. Configuration edits take effect after restart.

## Commands

```sh
node cli.js help
node cli.js status
node cli.js balance
node cli.js positions
node cli.js scan
node cli.js screen --mint ADDRESS
node cli.js pool --pool ADDRESS
node cli.js manage --dry-run
node cli.js close --position ADDRESS --dry-run
node cli.js performance
```

`scan` and `screen --mint` are read-only and never deploy. New entries come from the running scanner (and optional wallet fast entries). Manual close, claim, and swap operations remain available; run `help` for arguments. The CLI no longer writes skills into your home directory.

For a managed daemon:

```sh
npm run pm2:start
npm run pm2:logs
```

## Local state

Wallets, settings, position state, signal checkpoints, decisions, and logs stay local and are ignored by Git. `performance.js` retains closed-position accounting in the existing `lessons.json` file so historical records remain readable; it does not generate LLM lessons or contact HiveMind. Pool history and cooldowns remain in `pool-memory.json`.

A `submitting` attempt left by a restart needs on-chain reconciliation before that mint can be attempted again. Do not erase recovery state to bypass it.

## Validation

```sh
npm test
```

This checks JavaScript syntax, the standalone signal/rule tests, module imports, CLI behavior, and the Meteora PnL path with mocked data. Tests do not submit transactions.

## Legacy archive

The local **`legacy` branch** preserves the complete pre-cleanup snapshot at **`fd835b7`**, including the earlier LLM runtime in its history. The branch was advanced without rewriting any commits. No archive directory is loaded by the new application.

```sh
git show legacy:agent.js
git show legacy:tools/screening.js
git log legacy
```

The archive includes the old prompts/tool catalog, broad scanning, HiveMind and lesson evolution, LPAgent/Meridian relays, top-LPer studies, chart indicators, GMGN enrichment, Discord listener, Claude agent presets, and old setup/CLI. It has not been pushed automatically.
