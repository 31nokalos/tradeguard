// Pool parsing, wash-trade filtering and liquidity aggregation. Pure functions.
import type { PoolCG } from './types.js';
import { weightedMedian } from './math.js';

const num = (x: unknown): number | null => {
  if (x == null || x === '') return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
};
const mintOf = (id: string | undefined): string => (id ? id.replace(/^solana_/, '') : '');

/** Parse `/onchain/networks/solana/tokens/{mint}/pools` (or any CoinGecko pool list) into PoolCG rows. */
export function parsePools(json: any): PoolCG[] {
  const included = new Map<string, any>();
  for (const inc of json?.included ?? []) included.set(inc.id, inc.attributes);
  return (json?.data ?? []).map((p: any): PoolCG => {
    const a = p.attributes ?? {};
    const r = p.relationships ?? {};
    const tx = a.transactions?.h24 ?? {};
    const baseId = r.base_token?.data?.id;
    const quoteId = r.quote_token?.data?.id;
    return {
      address: a.address,
      name: a.name,
      dex: r.dex?.data?.id ?? 'unknown',
      baseMint: mintOf(baseId),
      quoteMint: mintOf(quoteId),
      baseSymbol: included.get(baseId)?.symbol,
      quoteSymbol: included.get(quoteId)?.symbol,
      baseDecimals: included.get(baseId)?.decimals,
      quoteDecimals: included.get(quoteId)?.decimals,
      reserveUsd: num(a.reserve_in_usd) ?? 0,
      volumeH24Usd: num(a.volume_usd?.h24) ?? 0,
      txH24: (num(tx.buys) ?? 0) + (num(tx.sells) ?? 0),
      txM15: (num(a.transactions?.m15?.buys) ?? 0) + (num(a.transactions?.m15?.sells) ?? 0),
      txH1: (num(a.transactions?.h1?.buys) ?? 0) + (num(a.transactions?.h1?.sells) ?? 0),
      uniqueTradersH24: num(tx.unique_traders) ?? (num(tx.buyers) ?? 0) + (num(tx.sellers) ?? 0),
      createdAt: a.pool_created_at ?? null,
      basePriceUsd: num(a.base_token_price_usd),
      quotePriceUsd: num(a.quote_token_price_usd),
      basePriceInQuote: num(a.base_token_price_quote_token),
    };
  });
}

export interface PoolHealthRules {
  minReserveUsd: number; // below this a pool cannot absorb a trade and its prints are noise
  maxTurnover: number; // 24h volume / liquidity; wash pools trade 10^3–10^7× their liquidity
  maxTxPerTrader: number; // tens of thousands of trades from a handful of wallets = bots trading with themselves
  maxPriceGap: number; // pool price vs median of the other healthy pools (fraction)
  /** Deep pools must show real trading: fake-liquidity pools (a fake "MONERO" priced at $300 in an
   *  out-of-range CLMM position) report $1B+ reserves with a handful of traders and ~0 turnover. */
  deepPoolUsd: number;
  minTurnoverDeep: number;
  minTradersDeep: number;
  /** A pool this deep that is younger than `youngHours` is implausible and excluded. */
  youngDeepUsd: number;
  youngHours: number;
}

export const POOL_RULES: PoolHealthRules = {
  minReserveUsd: 1_000,
  maxTurnover: 200,
  maxTxPerTrader: 200,
  maxPriceGap: 0.3,
  deepPoolUsd: 250_000,
  minTurnoverDeep: 0.01,
  minTradersDeep: 25,
  youngDeepUsd: 5_000_000,
  youngHours: 72,
};

export interface PoolVerdict {
  pool: PoolCG;
  healthy: boolean;
  reason?: string;
  /** USD price of `mint` in this pool. */
  tokenPriceUsd: number | null;
}

/** USD price of `mint` as quoted by one pool (the token may be on either side). */
export function tokenPriceInPool(p: PoolCG, mint: string): number | null {
  if (p.baseMint === mint) return p.basePriceUsd;
  if (p.quoteMint === mint) return p.quotePriceUsd;
  return null;
}

/**
 * Classify the pools that contain `mint`. Volume-sorted lists are dominated by wash-traded pools
 * (zero liquidity, millions in "volume"), so a pool only counts if it has real liquidity, sane
 * turnover, many distinct traders and a price in line with the other healthy pools.
 */
export function classifyPools(pools: PoolCG[], mint: string, rules: PoolHealthRules = POOL_RULES, now: Date = new Date()): PoolVerdict[] {
  const first: PoolVerdict[] = pools
    .filter((p) => p.baseMint === mint || p.quoteMint === mint)
    .map((p) => {
      const tokenPriceUsd = tokenPriceInPool(p, mint);
      let reason: string | undefined;
      if (p.reserveUsd < rules.minReserveUsd) reason = `liquidity $${Math.round(p.reserveUsd)} < $${rules.minReserveUsd}`;
      else if (p.volumeH24Usd / p.reserveUsd > rules.maxTurnover)
        reason = `24h turnover ${Math.round(p.volumeH24Usd / p.reserveUsd)}× liquidity (wash-trade pattern)`;
      else if (p.uniqueTradersH24 > 0 && p.txH24 / p.uniqueTradersH24 > rules.maxTxPerTrader)
        reason = `${Math.round(p.txH24 / p.uniqueTradersH24)} trades per unique trader (bot/wash pattern)`;
      else if (p.reserveUsd >= rules.deepPoolUsd && p.uniqueTradersH24 < rules.minTradersDeep)
        reason = `$${Math.round(p.reserveUsd)} liquidity but only ${p.uniqueTradersH24} traders in 24h (fake-liquidity pattern)`;
      else if (p.reserveUsd >= rules.deepPoolUsd && p.volumeH24Usd / p.reserveUsd < rules.minTurnoverDeep)
        reason = `24h volume is ${((p.volumeH24Usd / p.reserveUsd) * 100).toFixed(2)}% of its liquidity (reserve not backed by trading)`;
      else if (p.reserveUsd >= rules.youngDeepUsd && p.createdAt && (now.getTime() - Date.parse(p.createdAt)) / 3_600_000 < rules.youngHours)
        reason = `$${Math.round(p.reserveUsd)} liquidity in a pool created ${p.createdAt} (implausibly deep for its age)`;
      else if (tokenPriceUsd == null || !(tokenPriceUsd > 0)) reason = 'no USD price';
      return { pool: p, healthy: !reason, reason, tokenPriceUsd };
    });
  // Price-outlier pass: a pool whose token price is far from the liquidity-weighted median of the
  // healthy pools (weighted, so a few dust pools cannot outvote the main market).
  const healthy = first.filter((v) => v.healthy);
  const ref = weightedMedian(healthy.map((v) => [v.tokenPriceUsd as number, v.pool.reserveUsd]));
  if (ref && healthy.length >= 2) {
    for (const v of healthy) {
      const gap = Math.abs((v.tokenPriceUsd as number) - ref) / ref;
      if (gap > rules.maxPriceGap) {
        v.healthy = false;
        v.reason = `price ${(gap * 100).toFixed(0)}% away from the liquidity-weighted median of healthy pools`;
      }
    }
  }
  return first;
}

export interface LiquiditySummary {
  mint: string;
  healthyPools: number;
  excludedPools: number;
  /** Sum of liquidity across healthy pools (both sides, USD). */
  routableLiquidityUsd: number;
  deepestPool: PoolCG | null;
  /** Oldest healthy pool's creation time: how long a real market has existed. */
  oldestPoolCreatedAt: string | null;
  healthyVolumeH24Usd: number;
  excluded: Array<{ address: string; name: string; reason: string }>;
}

export function summarizeLiquidity(verdicts: PoolVerdict[], mint: string): LiquiditySummary {
  const healthy = verdicts.filter((v) => v.healthy).map((v) => v.pool);
  const deepest = healthy.reduce<PoolCG | null>((best, p) => (!best || p.reserveUsd > best.reserveUsd ? p : best), null);
  const created = healthy.map((p) => p.createdAt).filter((x): x is string => !!x).sort();
  return {
    mint,
    healthyPools: healthy.length,
    excludedPools: verdicts.length - healthy.length,
    routableLiquidityUsd: healthy.reduce((s, p) => s + p.reserveUsd, 0),
    deepestPool: deepest,
    oldestPoolCreatedAt: created[0] ?? null,
    healthyVolumeH24Usd: healthy.reduce((s, p) => s + p.volumeH24Usd, 0),
    excluded: verdicts.filter((v) => !v.healthy).map((v) => ({ address: v.pool.address, name: v.pool.name, reason: v.reason ?? '' })),
  };
}

/** Deepest healthy pool that trades exactly this pair, and its native rate (output per input). */
export function pairPool(verdicts: PoolVerdict[], inMint: string, outMint: string): { pool: PoolCG; rate: number } | null {
  const candidates = verdicts
    .filter((v) => v.healthy)
    .map((v) => v.pool)
    .filter((p) => (p.baseMint === inMint && p.quoteMint === outMint) || (p.baseMint === outMint && p.quoteMint === inMint))
    .sort((a, b) => b.reserveUsd - a.reserveUsd);
  for (const p of candidates) {
    if (!p.basePriceInQuote || p.basePriceInQuote <= 0) continue;
    const rate = p.baseMint === inMint ? p.basePriceInQuote : 1 / p.basePriceInQuote;
    return { pool: p, rate };
  }
  return null;
}

/** USD price of `mint` from its healthy pools (liquidity-weighted median). Pools reprice on every trade, so this
 *  tracks the market more closely than an aggregated token price that can lag. */
export function poolUsdPrice(verdicts: PoolVerdict[] | null, mint: string): number | null {
  if (!verdicts) return null;
  return weightedMedian(verdicts.filter((v) => v.healthy && v.tokenPriceUsd != null).map((v) => [v.tokenPriceUsd as number, v.pool.reserveUsd]));
}

/** Trades in the last 15 minutes across the healthy pools of a token (freshness of its pool prices). */
export function healthyTrades15m(verdicts: PoolVerdict[] | null): number | null {
  if (!verdicts) return null;
  return verdicts.filter((v) => v.healthy).reduce((s, v) => s + v.pool.txM15, 0);
}
