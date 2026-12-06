import { z } from 'zod';

export const WSOL = 'So11111111111111111111111111111111111111112';
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

/** Flags that can be listed in `blockFlags` / `warnFlags`. */
export const FLAG_NAMES = [
  'mint_authority', // mint authority still set: supply can be inflated
  'freeze_authority', // freeze authority still set: your token account can be frozen
  'honeypot', // CoinGecko is_honeypot = yes
  'permanent_delegate', // Token-2022 permanent delegate: someone can move/burn your tokens
  'non_transferable', // Token-2022 non-transferable
  'default_frozen', // Token-2022 default account state = frozen
  'transfer_hook', // Token-2022 transfer hook: arbitrary program runs on every transfer
  'transfer_fee', // Token-2022 transfer fee above maxTransferFeeBps
  'pausable', // Token-2022 pausable
  'mint_close_authority', // Token-2022 mint close authority: the mint account can be closed
] as const;
export type FlagName = (typeof FLAG_NAMES)[number];

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export const PolicySchema = z
  .object({
  name: z.string().default('default'),
  /** Quote worse than CoinGecko's market price by more than this → WARN / BLOCK (bps). */
  warnDeviationBps: z.number().nonnegative().default(100),
  maxDeviationBps: z.number().nonnegative().default(300),
  /** Worst-case fill (the quote's otherAmountThreshold = minimum output after slippage) vs market → BLOCK above this. */
  maxWorstCaseDeviationBps: z.number().nonnegative().default(500),
  /** Price impact (max of Jupiter's figure and TradeGuard's liquidity estimate) → WARN / BLOCK (bps). */
  warnImpactBps: z.number().nonnegative().default(100),
  maxImpactBps: z.number().nonnegative().default(500),
  /** Routable liquidity (sum of healthy CoinGecko pools) of each traded token. Below min → BLOCK, below warn → WARN. */
  minLiquidityUsd: z.number().nonnegative().default(10_000),
  warnLiquidityUsd: z.number().nonnegative().default(50_000),
  /** 24h on-chain volume (CoinGecko) below this → WARN. */
  min24hVolumeUsd: z.number().nonnegative().default(10_000),
  /** Oldest healthy pool younger than this → WARN. */
  minPoolAgeHours: z.number().nonnegative().default(24),
  /** Top-10 holders' share (CoinGecko) above this → WARN. */
  maxTop10HolderPct: z.number().min(0).max(100).default(60),
  /** GeckoTerminal score below this → WARN. */
  minGtScore: z.number().min(0).max(100).default(20),
  /** Token-2022 transfer fee above this counts as the `transfer_fee` flag. */
  maxTransferFeeBps: z.number().nonnegative().default(0),
  /** Flags that BLOCK a buy of the token. Flags not listed here but in warnFlags WARN. */
  blockFlags: z.array(z.enum(FLAG_NAMES)).default(['mint_authority', 'freeze_authority', 'honeypot', 'permanent_delegate', 'non_transferable', 'default_frozen', 'pausable']),
  warnFlags: z.array(z.enum(FLAG_NAMES)).default(['transfer_hook', 'transfer_fee', 'mint_close_authority']),
  /** Mints whose issuer authorities are expected (fiat stablecoins, wSOL). Risk flags are reported but do not count. */
  trustedMints: z.array(z.string().regex(BASE58, 'trustedMints must be base58 mint addresses')).default([WSOL, USDC, USDT]),
  /** What to do when a check cannot be grounded in data (source down, token unknown to CoinGecko). */
  onMissingData: z.enum(['warn', 'block']).default('warn'),
  /** If the agent supplies its own quote: max age in slots before it is considered stale (~0.4 s per slot). */
  maxQuoteAgeSlots: z.number().int().nonnegative().default(150),
  })
  .superRefine((p, ctx) => {
    const order = (warn: keyof typeof p, block: keyof typeof p, msg: string) => {
      if ((p[warn] as number) > (p[block] as number)) ctx.addIssue({ code: 'custom', path: [warn], message: msg });
    };
    order('warnDeviationBps', 'maxDeviationBps', 'warnDeviationBps must be ≤ maxDeviationBps');
    order('maxDeviationBps', 'maxWorstCaseDeviationBps', 'maxDeviationBps must be ≤ maxWorstCaseDeviationBps');
    order('warnImpactBps', 'maxImpactBps', 'warnImpactBps must be ≤ maxImpactBps');
    order('minLiquidityUsd', 'warnLiquidityUsd', 'minLiquidityUsd (block) must be ≤ warnLiquidityUsd');
    for (const f of p.blockFlags) if (p.warnFlags.includes(f)) ctx.addIssue({ code: 'custom', path: ['warnFlags'], message: `flag ${f} is in both blockFlags and warnFlags` });
  });

export type Policy = z.infer<typeof PolicySchema>;
export type PolicyInput = z.input<typeof PolicySchema>;

export function parsePolicy(input: unknown): Policy {
  return PolicySchema.parse(input ?? {});
}

export const DEFAULT_POLICY: Policy = parsePolicy({});

/** Stable short hash of a policy so every decision records exactly which policy produced it. */
export function policyHash(p: Policy): string {
  const s = JSON.stringify(p, Object.keys(p).sort());
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
