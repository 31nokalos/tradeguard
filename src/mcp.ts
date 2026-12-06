// MCP tool surface. Same server for stdio, local streamable HTTP and the Cloudflare Worker.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Decision } from './core/types.js';
import { policyHash } from './core/policy.js';
import { VERSION, type TradeGuard } from './guard.js';

const mintSchema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, 'base58 Solana mint address');

/** Compact view for agents: verdict first, numbers with their source ids, full detail via explain_decision. */
export function compactDecision(d: Decision) {
  const values = (f: Record<string, any>) =>
    Object.fromEntries(Object.entries(f).filter(([, v]) => v.value != null).map(([k, v]) => [k, v.unit ? `${v.value} ${v.unit}`.trim() + (v.sources.length ? ` [${v.sources.join(',')}]` : '') : `${v.value}${v.sources.length ? ` [${v.sources.join(',')}]` : ''}`]));
  return {
    id: d.id,
    verdict: d.verdict,
    reasons: d.reasons,
    tokens: Object.fromEntries(Object.entries(d.tokens).map(([k, t]) => [k, { mint: t!.mint, symbol: t!.symbol, decimals: t!.decimals, trusted: t!.trusted }])),
    numbers: values(d.summary),
    checks: d.checks.map((c) => ({ id: c.id, status: c.status, value: c.value.value, unit: c.value.unit, threshold: c.threshold, sources: c.value.sources })),
    route: d.route,
    // The exact quote this verdict is about. Execute this quote (same quoteHash) and nothing else.
    ...(d.quote ? { quote: d.quote, quoteHash: d.quoteHash } : {}),
    sources: d.sources.map((s) => ({ id: s.id, endpoint: s.endpoint, fetchedAt: s.fetchedAt, status: s.status, cached: s.cached, ...(s.error ? { error: s.error } : {}) })),
    policy: d.policy,
    attribution: 'Market data by CoinGecko API (https://www.coingecko.com/en/api)',
    next: d.verdict === 'ALLOW' ? 'You may execute exactly the returned quote (quoteHash). A new or modified quote needs a new check_swap.' : d.verdict === 'WARN' ? 'Do not execute as is: reduce size, change the pair, or ask the human. Call explain_decision for details.' : 'Do not execute. Call explain_decision for the full reasoning.',
  };
}

const ok = (obj: unknown, headline: string) => ({ content: [{ type: 'text' as const, text: `${headline}\n${JSON.stringify(obj, null, 1)}` }] });
const fail = (e: any) => ({ isError: true, content: [{ type: 'text' as const, text: `TradeGuard error: ${String(e?.message ?? e)}` }] });

export function createMcpServer(guard: TradeGuard): McpServer {
  const server = new McpServer(
    { name: 'tradeguard', version: VERSION },
    {
      instructions:
        'TradeGuard is a pre-trade guard for Solana swaps. Call check_swap BEFORE every swap and only execute when the verdict is ALLOW. ' +
        'WARN means do not execute unchanged (reduce size or ask the human); BLOCK means never execute. ' +
        'An ALLOW covers only the exact quote returned with it (quoteHash): execute that quote, or pass your own quote to check_swap and execute that same quote. ' +
        'Every number in a result carries a source id [sN] that maps to an upstream endpoint and timestamp. The policy is set by the human and cannot be changed through these tools.',
    },
  );

  server.registerTool(
    'check_swap',
    {
      title: 'Check a swap before executing it',
      description:
        'Pre-trade check for a Solana swap (ExactIn). Fetches a Jupiter quote unless one is supplied, compares its implied price with CoinGecko on-chain market prices, ' +
        'estimates price impact versus pool liquidity, and checks both tokens (mint/freeze authority on-chain, Token-2022 extensions, honeypot flag, holder concentration, pool age, liquidity, 24h volume). ' +
        'Returns ALLOW / WARN / BLOCK under the human\'s policy, with a decision id for explain_decision. No transaction is sent.',
      inputSchema: {
        inputMint: mintSchema.describe('Mint of the token to sell (wSOL = So11111111111111111111111111111111111111112)'),
        outputMint: mintSchema.describe('Mint of the token to buy'),
        amount: z.union([z.string().regex(/^\d+$/), z.number().int().positive()]).describe('Amount of inputMint in BASE UNITS (integer; 1 SOL = 1000000000, 1 USDC = 1000000)'),
        slippageBps: z.number().int().min(0).max(10_000).default(50).describe('Slippage tolerance you intend to use, in bps'),
        quote: z.record(z.string(), z.any()).optional().describe('Optional: the Jupiter /swap/v1/quote response you intend to execute; TradeGuard checks exactly this quote'),
        agentNote: z.string().max(300).optional().describe('Optional: why you want this trade (logged for the human, not used in the decision)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const d = await guard.checkSwap({
          inputMint: args.inputMint,
          outputMint: args.outputMint,
          amount: String(args.amount),
          slippageBps: args.slippageBps ?? 50,
          quote: args.quote as any,
          agentNote: args.agentNote,
        });
        const t = d.tokens;
        return ok(compactDecision(d), `${d.verdict}: ${t.in?.symbol ?? 'in'} → ${t.out?.symbol ?? 'out'} (decision ${d.id})${d.reasons[0] ? ' — ' + d.reasons[0] : ''}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'token_risk',
    {
      title: 'Risk profile of a Solana token',
      description:
        'Checks one SPL / Token-2022 mint: mint and freeze authority (on-chain), Token-2022 extensions (permanent delegate, transfer hook, transfer fee, pausable, default frozen), CoinGecko honeypot flag, GT score, top-10 holder share, healthy-pool liquidity, 24h volume and market age. Returns ALLOW / WARN / BLOCK for buying it.',
      inputSchema: { mint: mintSchema.describe('Token mint address') },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ mint }) => {
      try {
        const d = await guard.tokenRisk(mint);
        return ok(compactDecision(d), `${d.verdict}: ${d.tokens.token?.symbol ?? mint} (decision ${d.id})${d.reasons[0] ? ' — ' + d.reasons[0] : ''}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'explain_decision',
    {
      title: 'Explain a logged decision',
      description: 'Full, human-readable explanation of a past check_swap / token_risk decision: every check, its value, the policy threshold, and the upstream endpoint + timestamp behind each number.',
      inputSchema: { id: z.string().regex(/^tg_\w+$/).describe('Decision id, e.g. tg_20261206143000_ab12') },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const text = await guard.explain(id);
      return text ? { content: [{ type: 'text' as const, text }] } : fail(`no decision with id ${id}`);
    },
  );

  server.registerTool(
    'get_policy',
    {
      title: 'Show the active policy',
      description: 'The thresholds and flags TradeGuard enforces (set by the human via policy file / env; read-only for agents).',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => ok({ hash: policyHash(guard.policy), ...guard.policy }, `Policy "${guard.policy.name}"`),
  );

  server.registerTool(
    'recent_decisions',
    {
      title: 'Recent decisions',
      description: 'The latest decisions from the local decision log (newest first).',
      inputSchema: { limit: z.number().int().min(1).max(50).default(10) },
      annotations: { readOnlyHint: true },
    },
    async ({ limit }) => {
      const items = await guard.store.recent(limit ?? 10);
      return ok(
        items.map((d) => ({ id: d.id, at: d.createdAt, kind: d.kind, verdict: d.verdict, pair: d.kind === 'check_swap' ? `${d.tokens.in?.symbol} → ${d.tokens.out?.symbol}` : d.tokens.token?.symbol, first_reason: d.reasons[0] ?? null })),
        `${items.length} decision(s)`,
      );
    },
  );
  return server;
}
