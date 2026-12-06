# TradeGuard: a pre-trade guard for AI trading agents on Solana

AI agents now swap on their own. On the long tail, one bad swap can cost a lot: a 50 SOL market buy into a $20k pool,
a quote far from the market, or a token whose mint authority is still live. **TradeGuard is the check an agent has to
pass before it swaps.** It ships as an **MCP server** (stdio and streamable HTTP) and a **Solana Agent Kit plugin**.

```
agent ──check_swap(inputMint, outputMint, amount, slippageBps, quote?)──▶ TradeGuard ──▶ ALLOW / WARN / BLOCK + decision id
                                                                          │
              Jupiter quote ◀─────────────────────────────────────────────┤  (fetched if the agent did not supply one)
              CoinGecko on-chain: pool price, pools/liquidity, token info ┤  (cached, deduped, rate-limited)
              Solana RPC: mint account (authorities, Token-2022)  ◀───────┘
```

- Compares the quote's implied price with **CoinGecko's on-chain price of the same pair** (deepest healthy direct
  pool, read natively), cross-checked against CoinGecko's on-chain USD token prices.
- Estimates **price impact against real pool liquidity**. Wash-traded and fake-liquidity pools are filtered out first,
  and the result is compared with Jupiter's own impact figure.
- Checks **token risk**: mint and freeze authority (on-chain mint account, CoinGecko as cross-check), Token-2022
  traps (permanent delegate, transfer hook, transfer fee, pausable, default-frozen, non-transferable), CoinGecko
  honeypot flag, top-10 holder share, GT score, market age, liquidity and 24h volume.
- Decides **ALLOW / WARN / BLOCK** under a **policy the human sets** (agents can read it, not change it).
  It **fails closed**: missing, stale or inconsistent data is never an ALLOW (see "Fail-closed rules").
- **An ALLOW covers exactly one quote:** the result carries the checked Jupiter quote and its SHA-256 `quoteHash`.
  Agents execute that quote (the Agent Kit plugin does so and re-verifies the hash), never a fresh one.
- **Every number carries its source**: endpoint and timestamp (`[s3]` → `GET https://api.coingecko.com/…` at
  `2026-12-06T14:32:58Z`; the timestamp is when TradeGuard fetched it, as CoinGecko does not timestamp pool prices,
  so freshness is judged from recent trades). Every decision is appended to a **local, hash-chained JSONL log**
  (`npm run verify-log`), and `explain_decision(id)` prints the full evidence.
- TradeGuard **only checks**. It never signs or sends a transaction.

**Hosted MCP endpoint:** `https://tradeguard.zuhause-server.workers.dev/mcp` (streamable HTTP, stateless) ·
**Dashboard:** https://tradeguard.zuhause-server.workers.dev · **Demo video:** _link in the submission_

Built for the Superteam Earn track *"Long Tail: AI Agents with CoinGecko Data"*. Data by
[CoinGecko API](https://www.coingecko.com/en/api?utm_source=tradeguard&utm_medium=referral).

| Decision log: BLOCK on live mint authority | Thin pool: BLOCK on impact, with sources | `explain_decision` |
|---|---|---|
| ![](docs/screenshots/1-dashboard-block-mint-authority.png) | ![](docs/screenshots/2-thin-pool-block-sources.png) | ![](docs/screenshots/3-explain-decision.png) |

![Demo agent in the terminal](docs/screenshots/4-demo-agent-terminal.png)

## Who it is for

Anyone running an autonomous or semi-autonomous Solana trading agent (Claude Code / Claude Desktop / Cursor with a
wallet tool, Solana Agent Kit, ElizaOS, a custom bot) who wants a hard rule they can check afterwards: *the agent can only execute
swaps that a deterministic, data-grounded check allowed, and I can see afterwards why each trade was allowed or
stopped.*

## Built from 1 Dec 2026

TradeGuard is a **new project**, written from scratch from 6 Dec 2026 for this hackathon (see the git history).
It is a separate project from our other hackathon entries and shares no code or UI with them.

## Quick start (local, about 2 minutes)

Requirements: Node 20+ (tested with Node 24), a free [CoinGecko Demo API key](https://www.coingecko.com/en/api/pricing).

```bash
git clone https://github.com/31nokalos/tradeguard && cd tradeguard
npm install                      # also builds dist/ (prepare script)
cp .env.example .env             # put your CoinGecko key into COINGECKO_API_KEY
npm test                         # unit tests on recorded real mainnet responses (no network, no key)
npm run test:e2e                 # starts the real MCP servers and checks 3 live mainnet swaps
npm start                        # MCP at http://127.0.0.1:8801/mcp + dashboard at http://127.0.0.1:8801
npm run demo                     # the demo agent, talking to TradeGuard over MCP (stdio)
```

`npm run demo -- --url http://127.0.0.1:8801/mcp` runs the same agent over streamable HTTP, so its decisions show up
live in the dashboard. Optional: copy `policy.example.json` to `policy.json` and edit the thresholds.

## Use it from an agent (MCP)

Every client below gets the same five tools. Replace `/ABS/PATH` with your clone's path.

**Claude Code** (stdio, key from `.env` in the clone, or pass it with `-e`):

```bash
claude mcp add tradeguard -e COINGECKO_API_KEY=YOUR_KEY -- node /ABS/PATH/tradeguard/dist/src/node/stdio.js
# or the hosted endpoint, no install:
claude mcp add --transport http tradeguard https://tradeguard.zuhause-server.workers.dev/mcp
```

The repo also contains `.mcp.json`, so `claude` started inside the clone picks TradeGuard up as a project server.

**Claude Desktop** (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "tradeguard": {
      "command": "node",
      "args": ["/ABS/PATH/tradeguard/dist/src/node/stdio.js"],
      "env": { "COINGECKO_API_KEY": "YOUR_KEY", "TRADEGUARD_POLICY": "/ABS/PATH/tradeguard/policy.json" }
    }
  }
}
```

**Cursor** (`.cursor/mcp.json` or `~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "tradeguard": {
      "command": "node",
      "args": ["/ABS/PATH/tradeguard/dist/src/node/stdio.js"],
      "env": { "COINGECKO_API_KEY": "YOUR_KEY" }
    },
    "tradeguard-hosted": { "url": "https://tradeguard.zuhause-server.workers.dev/mcp" }
  }
}
```

Give the agent [`skill.md`](skill.md) (rules: call `check_swap` before every swap, only execute on ALLOW, shrink on
size-only WARN, never retry token-risk BLOCKs, cite decision ids).

**Solana Agent Kit (v2) plugin:** `createTradeGuardPlugin()` from `tradeguard/plugin`
(`src/plugin/solana-agent-kit.ts`) adds the actions `TRADEGUARD_CHECK_SWAP`, `TRADEGUARD_TOKEN_RISK` and
`TRADEGUARD_GUARDED_TRADE`, plus `agent.methods.guardedTrade(agent, outputMint, inputAmount, inputMint?, slippageBps?)`.
On ALLOW it re-hashes the checked quote, compares it with `quoteHash`, and executes **exactly that quote**
(Jupiter `/swap/v1/swap` with `quoteResponse`, signed by the agent wallet). It does not call the token plugin's
`trade()`, because that fetches a new, unchecked quote. It is structurally typed and unit-tested with a stub
executor. It has not yet been run against a live Agent Kit wallet.

### Tools

| Tool | What it does |
|---|---|
| `check_swap(inputMint, outputMint, amount, slippageBps, quote?, agentNote?)` | Full pre-trade check of an ExactIn swap; `amount` in base units. If `quote` (a Jupiter `/swap/v1/quote` response) is given, TradeGuard checks exactly that quote: mints, amount, swap mode and **slippageBps** must match the request, its worst-case fill (`otherAmountThreshold`) is judged against the market, and its age in slots is measured (`getSlot`). Returns the checked `quote` and `quoteHash`. |
| `token_risk(mint)` | Risk profile of one token (the "buy" side checks). |
| `explain_decision(id)` | Every check, value, policy threshold, and the endpoint + timestamp behind each number. |
| `get_policy()` | The active policy (read-only for agents). |
| `recent_decisions(limit)` | Latest entries of the decision log. |

A `check_swap` result (abridged; fixture `usdc_strk_mint_authority`, recorded live, replayed by the current code):

```
BLOCK: USDC → STRK (decision tg_20261206143307_2vri2lag6p) — BLOCK Mint authority (STRK) = FvULawNPGBbuwYus74ECaQoV1oH9Tk6XPN7VPN51NYds: Still set …
{ "verdict": "BLOCK",
  "numbers": { "deviation_bps": "64 bps [s1,s5,s2]", "jupiter_impact_bps": "7.3 bps [s1]", "liquidity_out_usd": "618004 USD [s5]", … },
  "checks": [ { "id": "out.mint_authority", "status": "block", "value": "FvULaw…", "sources": ["s2", "s6"] }, … ],
  "sources": [ { "id": "s2", "endpoint": "RPC getMultipleAccounts [\"EPjF…\",\"HsRp…\"] @ solana-rpc.publicnode.com", "fetchedAt": "2026-12-06T14:33:07.187Z" }, … ],
  "quote": { "inAmount": "100000000", "outAmount": "…", "otherAmountThreshold": "…", "slippageBps": 100, … },
  "quoteHash": "903615f8d2eddfc2690af03036b2754e92b499f87ba6012b891473b44373c6e2",
  "next": "Do not execute. Call explain_decision for the full reasoning." }
```

### The demo agent

`demo/agent.ts` is a deliberately naive trading agent (no LLM, no paid API). It takes its trade ideas from a fixed
list plus CoinGecko's trending Solana pools and sends every idea through TradeGuard over MCP. Its rules: **execute
only on ALLOW**; if *only* size-related checks failed (impact or deviation), shrink the order by 4× and re-check;
never retry a token-risk BLOCK, and escalate with the decision id instead. "Execute" is a paper fill at the quoted
amount, so no transaction is sent. A real run (6 Dec 2026):

```
▶ swap 1 SOL → USDC        ALLOW  deviation −17.5 bps · impact 0.4 bps → paper fill 60.947793 USDC
▶ swap 400 SOL → USELESS   WARN   impact 154.7 bps (Jupiter lite said 0.0; CoinGecko-liquidity estimate 154.7)
  ↻ only size-related checks failed → 100 SOL → ALLOW (impact est. 39.1 bps) → paper fill 75,329.8 USELESS
▶ swap 50 SOL → HKR        BLOCK  deviation 2250.3 bps · impact 2355.3 bps · HKR liquidity $20.9k → not trading
▶ swap 100 USDC → STRK     BLOCK  mint authority FvULaw… still live → not trading (size cannot fix this)
▶ swap 10 SOL → Blep       BLOCK  (CoinGecko trending #1) deviation 880 bps · impact 689 bps · market < 24 h old
```

## Policy

The policy belongs to the human: `policy.json` (or `TRADEGUARD_POLICY=/path`), validated with zod, recorded in every
decision by name and hash. Tools can read it but not change it. Defaults:

| Field | Default | Effect |
|---|---|---|
| `warnDeviationBps` / `maxDeviationBps` | 100 / 300 | Quote worse than the market rate → WARN / BLOCK. Better than market by > warn → WARN (stale data or a mispriced pool). |
| `maxWorstCaseDeviationBps` | 500 | Worst-case fill (`otherAmountThreshold`, i.e. after slippage) vs market: > `maxDeviationBps` → WARN, > this → BLOCK. |
| `warnImpactBps` / `maxImpactBps` | 100 / 500 | Price impact = max(Jupiter `priceImpactPct`, liquidity estimate) → WARN / BLOCK. |
| `minLiquidityUsd` / `warnLiquidityUsd` | 10k / 50k | Routable liquidity of each token (healthy pools only) → BLOCK / WARN. |
| `min24hVolumeUsd` | 10k | Healthy-pool 24h volume below → WARN. |
| `minPoolAgeHours` | 24 | Oldest healthy pool younger → WARN. |
| `maxTop10HolderPct` | 60 | Top-10 holder share above → WARN (buys). |
| `minGtScore` | 20 | GeckoTerminal score below → WARN (buys). |
| `maxTransferFeeBps` | 0 | Token-2022 transfer fee above → `transfer_fee` flag. |
| `blockFlags` | mint_authority, freeze_authority, honeypot, permanent_delegate, non_transferable, default_frozen, pausable | Flags that BLOCK a buy. |
| `warnFlags` | transfer_hook, transfer_fee, mint_close_authority | Flags that WARN. |
| `trustedMints` | wSOL, USDC, USDT | Issuer authorities expected; reported, not counted. |
| `onMissingData` | warn | A required fact that could not be fetched → WARN (or BLOCK). Never ALLOW. |
| `maxQuoteAgeSlots` | 150 | Agent-supplied quote older than this → WARN. |

The policy is validated across fields: every warn threshold must be ≤ its block threshold, a flag cannot be in both
lists, and trusted mints must be valid base58 addresses.

Direction matters. For the token being **bought**, every flag counts. For the token being **sold**, issuer powers
(mint/freeze authority, honeypot) are reported as info, because selling reduces exposure. Properties that can stop
or tax the transfer itself (transfer fee/hook, pausable, frozen, non-transferable) still count.

## How a decision is made

1. **Facts, in parallel:** Jupiter quote (unless supplied) · Solana `getMultipleAccounts` for both mints · CoinGecko
   on-chain prices for both mints · CoinGecko pools of both tokens · CoinGecko token info for each non-trusted
   token. Each response becomes a source `sN` with its endpoint, HTTP status and timestamp. Failures are recorded as
   sources too.
2. **Pool health filter** (`src/core/pools.ts`). CoinGecko's pool lists contain wash-traded pools (zero liquidity,
   millions in "volume") and fake-liquidity pools (e.g. a fake "MONERO" priced at $300 in an out-of-range CLMM
   position that reports **$1.9B** of liquidity in the SOL pool list). A pool only counts if it has ≥ $1k liquidity,
   24h turnover ≤ 200×, ≤ 200 trades per unique trader, real trading if it is deep (≥ 25 traders and ≥ 1% daily
   turnover above $250k), is not implausibly deep for its age (≥ $5M in < 72 h), and its price is within 30% of the
   **liquidity-weighted** median of the healthy pools (dust pools cannot outvote the main market). On the recorded
   SOL list (fixture `sol_usdc`) this turns a raw $10.50B into $40.4M.
3. **USD prices:** the liquidity-weighted median of each token's healthy pools (pools reprice on every trade).
   CoinGecko's `token_price` is the cross-check: within `warnDeviationBps` → pass; up to `maxDeviationBps` → noted as
   a lagging aggregate; beyond → the USD price is **unknown** (not ALLOW). On 6 Dec 2026 `token_price` for wSOL was
   stuck at 60.5646 while the pools traded ~60.9.
4. **Reference price:** the deepest healthy pool that trades exactly this pair, read natively
   (`base_token_price_quote_token`, inverted when the pool is out/in). There is no USD conversion and no aggregation
   lag. Fallback: the USD prices above, `price(in) / price(out)`. If the pair pool and the USD cross rate disagree
   by more than `maxDeviationBps` → WARN. **Freshness:** CoinGecko gives no price timestamp, so the reference pool
   must show ≥ 1 trade in the last 15 minutes (`transactions.m15`); otherwise the reference is unknown (not ALLOW).
5. **Deviation** = `(market_rate − quote_rate) / market_rate × 10⁴`, with `quote_rate = outAmount / inAmount` in UI
   units (decimals from the mint account). It includes pool fees and impact. That is intended: it is what the agent
   loses against the market. **Worst case:** the same formula on the quote's `otherAmountThreshold` (the minimum
   fill after slippage), so a quote with a huge slippage tolerance cannot pass on its nominal `outAmount`.
6. **Impact** = `max(Jupiter priceImpactPct, x / (L/2 + x))`, where `x` = trade value in USD and `L` = routable
   liquidity of the thinner token. On concentrated-liquidity pools (CLMM/DLMM) the constant-product estimate can
   **over- or understate** impact, because `reserve_in_usd` includes out-of-range liquidity that a trade cannot
   use. That is why it is combined with Jupiter's route-based figure, which in turn is often reported as `"0"` by
   the keyless quote. Without a liquidity estimate (no USD value or no pool data), impact is **unknown**.
7. **Token checks** (above), then **verdict:** any block → BLOCK; any warn or missing required fact → WARN; else ALLOW.
   Reasons are listed most severe first, each with its value.

### Fail-closed rules

A check that cannot be grounded is `unknown`, which counts as WARN (or BLOCK with `onMissingData: "block"`), never
ALLOW. That covers: no Jupiter route; a supplied quote whose mints, amount, swap mode or `slippageBps` differ from
the request (BLOCK); a supplied quote without `contextSlot` or without a current slot from RPC (age unknown); no
`otherAmountThreshold` (worst case unknown); USD price missing or pool and `token_price` more than `maxDeviationBps`
apart; no trades in the reference pool in 15 min; no liquidity estimate; mint/freeze authority not reported by any
source (a field missing from Jupiter's token API is unknown, not "revoked"); CoinGecko token info unavailable (the
honeypot flag is then unverified); Token-2022 extensions unreadable. Token-2022 transfer fees use the higher of the
older and newer fee; `scaledUiAmount` / `interestBearing` mints WARN (UI amounts differ from raw amounts); a mint
close authority and an unknown token program WARN. These cases are pinned by `test/unit/failclosed.test.ts`.

## How CoinGecko API is used

Base `https://api.coingecko.com/api/v3`, header `x-cg-demo-api-key` (or `pro-api` + `x-cg-pro-api-key` with
`COINGECKO_PLAN=pro`), network `solana`.

| Endpoint | Used for | Cache |
|---|---|---|
| `GET /onchain/simple/networks/solana/token_price/{mintA},{mintB}?include_market_cap=true&include_24hr_vol=true&include_total_reserve_in_usd=true` | USD prices of both tokens (trade value in USD, cost in USD, cross-check reference), token-level volume (shown next to the healthy-pool figure) | 30 s |
| `GET /onchain/networks/solana/tokens/{mint}/pools?include=base_token,quote_token` | pools of each token: reserve, 24h volume/trades/unique traders, creation time, native pair price → pool health filter, routable liquidity, market age, reference price, decimals/symbol fallback | 120 s |
| `GET /onchain/networks/solana/tokens/{mint}/info` | `mint_authority`, `freeze_authority` (cross-check), `is_honeypot`, `gt_score`, holder count and top-10 share | 1 h |
| `GET /onchain/networks/solana/trending_pools` | the demo agent's trade ideas (agent side, not the guard) | 5 min |

Verified on the Demo plan (6 Dec 2026): all of the above work. `tokens/{mint}/top_holders`, `holders_chart` and
`pools/megafilter` return 401 (Analyst+), so holder concentration comes from `info`'s distribution. Budget: about 5
CoinGecko calls per fresh `check_swap` (3 when both tokens are trusted), 0–2 when cached. A token-bucket limiter
(burst 6, 26/min) keeps the process under the Demo limit, identical in-flight requests are shared, and 429s are
retried after `Retry-After`. The key is sent as a header only, never logged, and never written to fixtures.

## How Solana is used

- **`getMultipleAccounts`** (`jsonParsed`) on both mints for every check: decimals, supply, **mint authority**,
  **freeze authority**, token program (SPL Token vs Token-2022) and **Token-2022 extensions** (`permanentDelegate`,
  `transferHook`, `transferFeeConfig` incl. the fee authority, `pausableConfig`, `defaultAccountState`,
  `nonTransferable`). The on-chain state decides. CoinGecko's flags are the cross-check, and the guard catches cases
  where CoinGecko says "unknown" (STRK below).
- **`getSlot`** to measure the age of an agent-supplied quote (`contextSlot`).
- **Jupiter** quote API (`lite-api.jup.ag/swap/v1/quote`, keyless) for the executable route, and Jupiter's token
  API as a labelled fallback for mint/freeze authority on runtimes where public RPC is blocked.
- The dashboard links nothing to a wallet. TradeGuard never signs; it gates the agent's own swap tool.

RPC: `SOLANA_RPC_URL` (comma-separated), default `solana-rpc.publicnode.com` then `api.mainnet-beta.solana.com`.

## Real cases (mainnet, 6 Dec 2026)

| Swap | Verdict | Why (numbers from the decision) |
|---|---|---|
| 1 SOL → USDC | **ALLOW** | deviation vs Orca SOL/USDC pool 5.4 bps, Jupiter impact 0.3 bps, est. 0.1 bps; USDC's live authorities reported as info (trusted mint) |
| 50 SOL → HKR | **BLOCK** | deviation 1952.2 bps, worst case 2032.7 bps, impact max(2199.6, 2128.2) bps, HKR routable liquidity $22.5k (1 healthy pool, 5 dust/dead pools excluded) |
| 100 USDC → STRK | **BLOCK** | mint authority `FvULawNPGBbuwYus74ECaQoV1oH9Tk6XPN7VPN51NYds` still live on-chain; CoinGecko's info says "unknown". Price and size were fine (deviation 64 bps, impact 7.3 bps, $618k liquidity) |
| 1 SOL → SI (Super Inu) | **WARN** | Token-2022 transfer fee 100 bps with a live fee authority; deviation 294.6 bps; Jupiter impact 143.3 bps |

All four (plus a supplied-quote case, an RPC-blocked case and two `token_risk` cases) are recorded as fixtures in
`test/fixtures/` (raw responses + the decision) and pinned by the unit tests.

### Hand-checked decision: 50 SOL → HKR (fixture `sol_hkr_thin`, recorded 2026-12-06T14:32:58Z)

Raw values from the recorded responses:

- Jupiter quote: `inAmount` 50,000,000,000 lamports → `outAmount` 20,855,991,427,862, route Pump.fun AMM pool
  `5paZAEGK9gM9PzhCkXMrc8oEXAvj3HgpoCL9o46R6hDT`, `priceImpactPct` 0.21996…
- Quote `otherAmountThreshold` 20,647,431,513,584 (slippage 100 bps).
- Mint accounts (RPC): SOL 9 decimals; HKR 6 decimals, Token-2022, mint and freeze authority `null`.
- CoinGecko pool `5paZ…` (HKR / SOL, pumpswap): `base_token_price_quote_token` = 0.000001929370746 SOL per HKR,
  `reserve_in_usd` = 22,529.021, created 2026-11-06.
- SOL in USD: liquidity-weighted median of the healthy SOL pools = the Orca SOL/USDC pool `Czfq…`,
  `base_token_price_usd` 60.909230912 (CoinGecko's `token_price` said 60.5646, 57 bps stale, cross-check only).

By hand:

- quote rate = 20,855,991.427862 HKR / 50 SOL = **417,119.83 HKR/SOL**
- market rate = 1 / 0.000001929370746 = **518,303.70 HKR/SOL**
- deviation = (518,303.70 − 417,119.83) / 518,303.70 = 19.522% = **1952.2 bps** ✓ (> 300 → BLOCK)
- worst case = 20,647,431.513584 / 50 = 412,948.63 HKR/SOL → (518,303.70 − 412,948.63) / 518,303.70 =
  **2032.7 bps** ✓ (> 500 → BLOCK)
- trade value x = 50 × 60.909231 = **$3,045.46**; L = $22,529.02 → x / (L/2 + x) = 3,045.46 / 14,309.97 = 21.282% =
  **2128.2 bps** ✓; Jupiter 0.21996 = **2199.6 bps** ✓ → impact = 2199.6 bps (> 500 → BLOCK)
- liquidity $22,529 is between $10k and $50k → WARN

TradeGuard's decision: deviation 1952.2, worst case 2032.7, estimated impact 2128.2, Jupiter impact 2199.6,
liquidity 22,529, verdict BLOCK. All match. The unit test `recomputes the deviation by hand from the raw responses` repeats this for
SOL → USDC.

## Tests

- `npm test` runs **62 unit tests** (vitest) on recorded real responses: price math, pool health filter (fake MONERO
  pools, dust pools), every check and policy path, all recorded cases pinned to their decisions, supplied and
  tampered quotes, the fail-closed rules above (stubbed upstreams: CoinGecko/RPC/token info down, stale or skewed
  prices, idle pools, manipulated slippage), quote binding, the log hash chain, MCP tools over an in-memory
  transport, the HTTP MCP endpoint, the Agent Kit plugin. No network, no key.
- `npm run verify-log [path]` checks the hash chain of a JSONL decision log.
- `npx tsx scripts/replay-fixtures.ts` re-derives the recorded decisions from the raw fixture responses.
- `npm run test:e2e` runs **5 live tests**. It builds, starts the stdio MCP server and calls `check_swap` on mainnet
  for 1 SOL → USDC (ALLOW), 50 SOL → HKR (WARN/BLOCK on impact or liquidity) and 100 USDC → STRK (BLOCK, mint
  authority), checks the JSONL log, then starts the HTTP server and calls `token_risk` over streamable HTTP.
- `npm run fixtures` re-records the fixtures (`scripts/record-fixtures.ts`).

## Hosted endpoint (Cloudflare Worker)

`src/worker/index.ts` serves the same MCP endpoint, API and dashboard, with the decision log in D1 and the CoinGecko
key as a Worker secret (if D1 is unavailable, e.g. over its free daily quota, decisions are kept in the isolate's memory and checks keep working). **The hosted decision log is public** (it is a demo); agent notes are redacted
in its API. Limits: a check costs up to ~5 CoinGecko calls, so each IP gets 6 checks per minute, and all isolates share
a global budget of 20 CoinGecko calls per minute, counted in the Cache API (best effort, no Durable Object), plus a
shared response cache. When the budget is used up, checks return NO DATA → WARN, never ALLOW. Public Solana RPCs block or rate-limit
Cloudflare's egress IPs, so on the hosted endpoint mint/freeze authority come from Jupiter's token API (labelled in
the sources) and Token-2022 extensions show as "not verified", which is a WARN, never an ALLOW. Set a private RPC
URL as `SOLANA_RPC_URL` to get full on-chain checks there. Run locally for the full checks.

```bash
npx wrangler d1 create tradeguard-log      # put the id into wrangler.toml
npx wrangler deploy
npx wrangler secret put CG_DEMO_KEY
```

## Limitations

- The reference is CoinGecko's latest pool snapshot (cached ≤ 120 s), not the same slot as the quote. In fast
  markets a few tens of bps of deviation are noise. Thresholds are set accordingly, and "better than market" beyond
  the warn threshold is flagged rather than trusted.
- CoinGecko's on-chain USD price for wSOL was stuck at 60.5646 for over an hour on 6 Dec 2026 while SOL traded
  ~60.9. This is why the pair pool is the primary reference and the USD cross only a cross-check.
- The constant-product impact estimate can over- or understate impact on CLMM/DLMM pools, because
  `reserve_in_usd` includes out-of-range liquidity. Jupiter's own figure is shown next to it, and the larger of the
  two is used.
- Holder concentration includes pool vaults and exchange wallets (CoinGecko distribution). The Demo plan has no
  `top_holders` endpoint to separate them.
- ExactIn swaps only. Transfer fees of Token-2022 tokens are flagged, not netted out of the quote.

## Layout

```
src/core/        pure logic: math.ts, pools.ts (health filter), checks.ts (checks + verdict), policy.ts, explain.ts, cg-parse.ts, types.ts, store.ts
src/data/        upstream.ts (CoinGecko client with cache/dedupe/limiter, Jupiter, Solana RPC), recorder.ts (fixtures)
src/guard.ts     orchestration: check_swap, token_risk, explain
src/mcp.ts       MCP tools · src/api.ts  HTTP API + stateless streamable HTTP MCP (shared by Node and Worker)
src/node/        stdio.ts, http.ts, config.ts, jsonl-store.ts
src/worker/      Cloudflare Worker (D1 decision log)
src/plugin/      Solana Agent Kit plugin
web/index.html   dashboard (vanilla JS): live decision log, checks, sources, explain, policy, try-a-check
demo/agent.ts    the demo agent · skill.md  agent instructions · test/ unit + e2e + fixtures
```

## Attribution & license

Price, pool, token-security and holder data: [CoinGecko API](https://www.coingecko.com/en/api?utm_source=tradeguard&utm_medium=referral)
(on-chain / GeckoTerminal endpoints), attributed in the dashboard next to the data and in every tool result.
Quotes: Jupiter. Mint state: Solana mainnet RPC. Not affiliated with or endorsed by CoinGecko. MIT licensed, see `LICENSE`.
