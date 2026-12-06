// Solana Agent Kit (v2) plugin: exposes TradeGuard as actions, and `guardedTrade` executes a swap only on ALLOW,
// and then only the exact Jupiter quote that was checked (verified by its SHA-256 quoteHash). It never calls the
// token plugin's trade(), because that would fetch a new, unchecked quote.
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
import { quoteHash } from '../core/hash.js';
import type { JupiterQuote } from '../core/types.js';

/** The subset of SolanaAgentKit this plugin touches. */
export interface AgentLike {
  methods?: Record<string, (...args: any[]) => any>;
  connection?: { sendRawTransaction?: (raw: Uint8Array, opts?: any) => Promise<string>; confirmTransaction?: (...a: any[]) => Promise<any> };
  wallet?: { publicKey?: { toBase58(): string }; signTransaction?: <T>(tx: T) => Promise<T> };
}

/** Builds, signs and sends the swap for exactly this quote; returns the signature. */
export type QuoteExecutor = (agent: AgentLike, quote: JupiterQuote) => Promise<string>;

/** Default executor: Jupiter /swap/v1/swap for the checked quoteResponse, signed by the agent's wallet. */
export const jupiterExecutor: QuoteExecutor = async (agent, quote) => {
  const user = agent.wallet?.publicKey?.toBase58();
  if (!user || !agent.wallet?.signTransaction || !agent.connection?.sendRawTransaction) throw new Error('agent has no wallet/connection to sign and send');
  const res = await fetch('https://lite-api.jup.ag/swap/v1/swap', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ quoteResponse: quote, userPublicKey: user, dynamicComputeUnitLimit: true, wrapAndUnwrapSol: true }),
  });
  const j: any = await res.json();
  if (!res.ok || !j.swapTransaction) throw new Error(`Jupiter swap build failed: ${j?.error ?? res.status}`);
  const web3 = 'solana' + '/web3.js'; // optional peer dependency, present wherever Solana Agent Kit is
  const { VersionedTransaction } = await import('@' + web3);
  const tx = VersionedTransaction.deserialize(Uint8Array.from(atob(j.swapTransaction), (c) => c.charCodeAt(0)));
  const signed: any = await agent.wallet.signTransaction(tx);
  return agent.connection.sendRawTransaction(signed.serialize(), { maxRetries: 2 });
};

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
export function createTradeGuardPlugin(getGuard?: () => TradeGuard | Promise<TradeGuard>, opts: { execute?: QuoteExecutor } = {}): PluginLike {
  const execute = opts.execute ?? jupiterExecutor;
  let guardP: Promise<TradeGuard> | null = null;
  const guard = () =>
    (guardP ??= getGuard ? Promise.resolve(getGuard()) : import('../node/config.js').then((m) => m.createGuard().guard));

  const checkSwap = async (inputMint: string, outputMint: string, amount: string, slippageBps = 50) =>
    compactDecision(await (await guard()).checkSwap({ inputMint, outputMint, amount, slippageBps }));

  /** Same arguments as the token plugin's trade(agent, outputMint, inputAmount, inputMint?, slippageBps?). */
  const guardedTrade = async (agent: AgentLike, outputMint: string, inputAmount: number, inputMint: string = WSOL, slippageBps = 50) => {
    const g = await guard();
    const dec = await decimalsOf(g, inputMint);
    const amount = BigInt(Math.round(inputAmount * 10 ** dec)).toString();
    const d = await g.checkSwap({ inputMint, outputMint, amount, slippageBps, agentNote: 'solana-agent-kit guardedTrade' });
    if (d.verdict !== 'ALLOW') return { executed: false, decision: compactDecision(d) };
    // Bind execution to the checked quote: re-hash it and refuse if it is not byte-for-byte the one decided on.
    if (!d.quote || !d.quoteHash || (await quoteHash(d.quote)) !== d.quoteHash) return { executed: false, decision: compactDecision(d), error: 'checked quote missing or hash mismatch' };
    const signature = await execute(agent, d.quote);
    return { executed: true, signature, quoteHash: d.quoteHash, decision: compactDecision(d) };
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
      description: 'Run TradeGuard and, only if the verdict is ALLOW, execute exactly the checked Jupiter quote (bound by its quoteHash) with the agent wallet.',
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
