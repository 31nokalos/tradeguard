// Solana Agent Kit (v2) plugin: exposes TradeGuard as actions and wraps `trade` so a swap only runs on ALLOW.
// Structurally typed (no dependency on solana-agent-kit): pass the plugin to `agent.use(...)`.
//
//   import { SolanaAgentKit } from 'solana-agent-kit';
//   import TokenPlugin from '@solana-agent-kit/plugin-token';
//   import { createTradeGuardPlugin } from 'tradeguard/plugin';
//   const agent = new SolanaAgentKit(wallet, rpcUrl, {}).use(TokenPlugin).use(createTradeGuardPlugin());
//   await agent.methods.guardedTrade(agent, outputMint, 1.5, inputMint, 50);
import { z } from 'zod';
import type { TradeGuard } from '../guard.js';
import { compactDecision } from '../mcp.js';

/** The subset of SolanaAgentKit this plugin touches. */
export interface AgentLike {
  methods?: Record<string, (...args: any[]) => any>;
  connection?: { getParsedAccountInfo?: (...a: any[]) => Promise<any> };
}

export interface ActionLike {
  name: string;
  similes: string[];
  description: string;
  examples: Array<Array<{ input: Record<string, unknown>; output: Record<string, unknown>; explanation: string }>>;
  schema: z.ZodTypeAny;
  handler: (agent: AgentLike, input: Record<string, any>) => Promise<Record<string, any>>;
}

export interface PluginLike {
  name: string;
  methods: Record<string, (...args: any[]) => any>;
  actions: ActionLike[];
  initialize: (agent: AgentLike) => void;
}

const WSOL = 'So11111111111111111111111111111111111111112';
const mint = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

async function decimalsOf(guard: TradeGuard, m: string): Promise<number> {
  if (m === WSOL) return 9;
  const d = await guard.tokenRisk(m); // also logs the token's risk profile
  const dec = d.tokens.token?.decimals;
  if (dec == null) throw new Error(`cannot read decimals of ${m}`);
  return dec;
}

/**
 * @param getGuard lazily returns a TradeGuard (default: the Node config from env / policy.json).
 */
export function createTradeGuardPlugin(getGuard?: () => TradeGuard | Promise<TradeGuard>): PluginLike {
  let guardP: Promise<TradeGuard> | null = null;
  const guard = () =>
    (guardP ??= getGuard ? Promise.resolve(getGuard()) : import('../node/config.js').then((m) => m.createGuard().guard));

  const checkSwap = async (inputMint: string, outputMint: string, amount: string, slippageBps = 50) =>
    compactDecision(await (await guard()).checkSwap({ inputMint, outputMint, amount, slippageBps }));

  /** Same signature as the token plugin's trade(agent, outputMint, inputAmount, inputMint?, slippageBps?). */
  const guardedTrade = async (agent: AgentLike, outputMint: string, inputAmount: number, inputMint: string = WSOL, slippageBps = 50) => {
    const g = await guard();
    const dec = await decimalsOf(g, inputMint);
    const amount = BigInt(Math.round(inputAmount * 10 ** dec)).toString();
    const d = await g.checkSwap({ inputMint, outputMint, amount, slippageBps, agentNote: 'solana-agent-kit guardedTrade' });
    if (d.verdict !== 'ALLOW') return { executed: false, decision: compactDecision(d) };
    const trade = agent.methods?.trade;
    if (typeof trade !== 'function') return { executed: false, decision: compactDecision(d), error: 'agent has no trade method (add @solana-agent-kit/plugin-token)' };
    const signature = await trade(agent, outputMint, inputAmount, inputMint, slippageBps);
    return { executed: true, signature, decision: compactDecision(d) };
  };

  const actions: ActionLike[] = [
    {
      name: 'TRADEGUARD_CHECK_SWAP',
      similes: ['check swap safety', 'pre-trade check', 'is this swap safe', 'verify quote against market'],
      description: 'Check a Solana swap before executing it: Jupiter quote vs CoinGecko on-chain price, price impact vs liquidity, mint/freeze authority, Token-2022 traps, honeypot flag. Returns ALLOW / WARN / BLOCK; only execute on ALLOW.',
      examples: [[{ input: { inputMint: WSOL, outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: '1000000000', slippageBps: 50 }, output: { verdict: 'ALLOW' }, explanation: '1 SOL → USDC on a deep pool passes every check.' }]],
      schema: z.object({ inputMint: mint, outputMint: mint, amount: z.string().regex(/^\d+$/), slippageBps: z.number().int().min(0).max(10_000).default(50) }),
      handler: async (_agent, i) => checkSwap(i.inputMint, i.outputMint, i.amount, i.slippageBps ?? 50),
    },
    {
      name: 'TRADEGUARD_TOKEN_RISK',
      similes: ['token risk', 'is this token safe', 'rug check', 'mint authority check'],
      description: 'Risk profile of a Solana token: mint/freeze authority, Token-2022 extensions, honeypot flag, holder concentration, healthy-pool liquidity, 24h volume, market age.',
      examples: [[{ input: { mint: 'HsRpHQn6VbyMs5b5j5SV6xQ2VvpvvCCzu19GjytVSCoz' }, output: { verdict: 'BLOCK' }, explanation: 'Mint authority still live.' }]],
      schema: z.object({ mint }),
      handler: async (_agent, i) => compactDecision(await (await guard()).tokenRisk(i.mint)),
    },
    {
      name: 'TRADEGUARD_GUARDED_TRADE',
      similes: ['safe swap', 'guarded trade', 'swap if safe'],
      description: 'Run TradeGuard and, only if the verdict is ALLOW, execute the swap with the token plugin\'s trade method.',
      examples: [[{ input: { outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', inputAmount: 1 }, output: { executed: true }, explanation: 'Swap 1 SOL to USDC after an ALLOW.' }]],
      schema: z.object({ outputMint: mint, inputAmount: z.number().positive(), inputMint: mint.optional(), slippageBps: z.number().int().min(0).max(10_000).optional() }),
      handler: async (agent, i) => guardedTrade(agent, i.outputMint, i.inputAmount, i.inputMint ?? WSOL, i.slippageBps ?? 50),
    },
  ];

  return {
    name: 'tradeguard',
    methods: {
      checkSwap,
      tokenRisk: async (m: string) => compactDecision(await (await guard()).tokenRisk(m)),
      explainDecision: async (id: string) => (await guard()).explain(id),
      guardedTrade,
    },
    actions,
    initialize: () => {},
  };
}

export default createTradeGuardPlugin;
