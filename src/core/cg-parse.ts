// Parsers for CoinGecko on-chain responses. Pure.
import type { TokenInfoCG, TokenMarketCG } from './types.js';

const num = (x: unknown): number | null => {
  if (x == null || x === '') return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
};
const yn = (x: unknown): 'yes' | 'no' | 'unknown' => (x === 'yes' || x === true ? 'yes' : x === 'no' || x === false ? 'no' : 'unknown');

/** `/onchain/simple/networks/solana/token_price/{mints}` → per-mint market data. */
export function parseTokenPrices(json: any, mints: string[]): Record<string, TokenMarketCG> {
  const a = json?.data?.attributes ?? {};
  const pick = (obj: any, m: string) => {
    if (!obj) return null;
    if (m in obj) return num(obj[m]);
    // CoinGecko echoes addresses as given; be tolerant of case changes.
    const k = Object.keys(obj).find((x) => x.toLowerCase() === m.toLowerCase());
    return k ? num(obj[k]) : null;
  };
  const out: Record<string, TokenMarketCG> = {};
  for (const m of mints) {
    out[m] = {
      priceUsd: pick(a.token_prices, m),
      volumeH24Usd: pick(a.h24_volume_usd, m),
      marketCapUsd: pick(a.market_cap_usd, m),
      totalReserveUsd: pick(a.total_reserve_in_usd, m),
    };
  }
  return out;
}

/** `/onchain/networks/solana/tokens/{mint}/info` → security and holder fields. */
export function parseTokenInfo(json: any): TokenInfoCG | null {
  const a = json?.data?.attributes;
  if (!a) return null;
  const dist = a.holders?.distribution_percentage;
  return {
    symbol: a.symbol ?? null,
    name: a.name ?? null,
    mintAuthority: yn(a.mint_authority),
    freezeAuthority: yn(a.freeze_authority),
    isHoneypot: yn(a.is_honeypot),
    gtScore: num(a.gt_score),
    gtVerified: typeof a.gt_verified === 'boolean' ? a.gt_verified : null,
    top10HolderPct: dist ? num(dist.top_10) : null,
    holderCount: num(a.holders?.count),
    holdersUpdatedAt: a.holders?.last_updated ?? null,
    coingeckoCoinId: a.coingecko_coin_id ?? null,
  };
}
