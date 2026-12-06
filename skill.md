---
name: tradeguard
description: Pre-trade guard for Solana swaps. Use before EVERY swap an agent is about to execute (Jupiter or any DEX) and whenever asked whether a Solana token is safe to buy. Checks the quote against CoinGecko on-chain market prices, price impact against real pool liquidity, and token risks (mint/freeze authority, Token-2022 traps, honeypot flag, holder concentration, pool age). Returns ALLOW / WARN / BLOCK with a source for every number.
---

# TradeGuard skill

TradeGuard is an MCP server (`tradeguard`) with five read-only tools. It never signs or sends a transaction.

## The rule

1. Before any swap, call `check_swap` with the exact swap you intend to run:
   - `inputMint`, `outputMint` (base58 mints; SOL = `So11111111111111111111111111111111111111112`, USDC = `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`)
   - `amount` in **base units** of the input token (1 SOL = `1000000000`, 1 USDC = `1000000`)
   - `slippageBps` you will use; optionally `quote` (the Jupiter `/swap/v1/quote` response you will execute) and a short `agentNote` saying why.
2. Act on the verdict:
   - **ALLOW** → you may execute **exactly the quote returned with it** (`quote`, identified by `quoteHash`), or, if you passed your own `quote`, exactly that one. Do not fetch a new quote after the check: a new or modified quote needs a new `check_swap`. If you supply a quote, its `slippageBps` must equal the request's, or the result is BLOCK.
   - **WARN** → do not execute unchanged. If every failing check is `price_impact` or `price_deviation`, shrink the order (e.g. ÷4) and call `check_swap` again. Otherwise stop and ask the human, quoting the decision id.
   - **BLOCK** → never execute. Do not retry the same token with a smaller size when the failing check is about the token (`*.mint_authority`, `*.freeze_authority`, `*.honeypot`, `*.permanent_delegate`, `*.liquidity`, …).
3. When you report to the human, cite the decision id and the numbers with their source ids (`[s3]`). Use `explain_decision(id)` for the full evidence. Never restate a number TradeGuard did not return.

## Other tools

- `token_risk(mint)` — risk profile of one token (same checks as the "buy" side of `check_swap`).
- `explain_decision(id)` — every check, value, policy threshold and the upstream endpoint + timestamp behind each number.
- `get_policy()` — thresholds set by the human. You cannot change the policy; do not try to work around it (e.g. by splitting a blocked trade into many small ones).
- `recent_decisions(limit)` — what was allowed or prevented recently.

## Reading a result

```
BLOCK: USDC → STRK (decision tg_20261206143009_nxnz) — BLOCK Mint authority (STRK) = FvULaw…: Still set …
{ "verdict": "BLOCK", "reasons": [...], "numbers": { "deviation_bps": "7.4 bps [s2,s5,s3]", ... },
  "checks": [{ "id": "out.mint_authority", "status": "block", "value": "FvULaw…", "sources": ["s3"] }, ...],
  "sources": [{ "id": "s3", "endpoint": "RPC getMultipleAccounts [...] @ solana-rpc.publicnode.com", "fetchedAt": "…" }] }
```

- `deviation_bps` > 0: the quote gives you less than the market (pool fees + impact + any mispricing). Negative beyond −100 bps is also suspicious (stale data).
- `worst_case_deviation_bps`: the same, at the quote's minimum output after slippage (`otherAmountThreshold`).
- `quoteHash`: SHA-256 of the canonical JSON of the checked quote. The Solana Agent Kit plugin re-hashes the quote before executing it.
- `NO DATA` reasons mean a source was unreachable or its data was stale or inconsistent; TradeGuard never returns ALLOW on missing data.

Market data by CoinGecko API (https://www.coingecko.com/en/api).
