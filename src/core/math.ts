// Pure price math. All functions are deterministic and unit-tested on recorded mainnet data.

/** Raw integer amount (string) to UI units. Uses BigInt for the integer part so large supplies stay exact. */
export function toUi(raw: string | bigint, decimals: number): number {
  const b = typeof raw === 'bigint' ? raw : BigInt(raw);
  const neg = b < 0n;
  const abs = neg ? -b : b;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = abs % base;
  const v = Number(whole) + (decimals ? Number(frac) / Number(base) : 0);
  return neg ? -v : v;
}

/** Output tokens received per input token, as implied by a quote. */
export function impliedRate(inUi: number, outUi: number): number | null {
  if (!(inUi > 0) || !(outUi >= 0)) return null;
  return outUi / inUi;
}

/** Market rate (output per input) from the two tokens' USD prices. */
export function crossRate(inPriceUsd: number | null, outPriceUsd: number | null): number | null {
  if (!inPriceUsd || !outPriceUsd || inPriceUsd <= 0 || outPriceUsd <= 0) return null;
  return inPriceUsd / outPriceUsd;
}

/**
 * How much worse the quote is than the market, in bps. Positive = the agent receives less than the
 * market rate (fees + price impact + any mispricing); negative = the quote looks better than the market.
 */
export function deviationBps(quoteRate: number | null, marketRate: number | null): number | null {
  if (quoteRate == null || marketRate == null || marketRate <= 0) return null;
  return ((marketRate - quoteRate) / marketRate) * 10_000;
}

/**
 * Constant-product price-impact estimate for selling `tradeUsd` into liquidity `liquidityUsd`
 * (both sides together). The token side holds half the liquidity: impact = x / (L/2 + x).
 * Overstates impact for concentrated-liquidity pools, which is the conservative direction for a guard.
 */
export function cpImpactBps(tradeUsd: number | null, liquidityUsd: number | null): number | null {
  if (tradeUsd == null || liquidityUsd == null || tradeUsd < 0) return null;
  if (liquidityUsd <= 0) return 10_000;
  const side = liquidityUsd / 2;
  return (tradeUsd / (side + tradeUsd)) * 10_000;
}

/** Jupiter's priceImpactPct is a fraction as a string ("0.0123" = 1.23 %). */
export function jupiterImpactBps(priceImpactPct: string | undefined | null): number | null {
  if (priceImpactPct == null || priceImpactPct === '') return null;
  const f = Number(priceImpactPct);
  if (!Number.isFinite(f)) return null;
  return Math.abs(f) * 10_000;
}

export function round(v: number | null, digits = 2): number | null {
  if (v == null || !Number.isFinite(v)) return v ?? null;
  const m = 10 ** digits;
  return Math.round(v * m) / m;
}

/** Round to `sig` significant digits (for prices of long-tail tokens like 0.000000123). */
export function sig(v: number | null, sigDigits = 6): number | null {
  if (v == null || !Number.isFinite(v) || v === 0) return v ?? null;
  return Number(v.toPrecision(sigDigits));
}

export function median(xs: number[]): number | null {
  const a = xs.filter((x) => Number.isFinite(x)).sort((p, q) => p - q);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** Weighted median of [value, weight] pairs: the value at which half the total weight is reached. */
export function weightedMedian(pairs: Array<[number, number]>): number | null {
  const a = pairs.filter(([v, w]) => Number.isFinite(v) && w > 0).sort((p, q) => p[0] - q[0]);
  const total = a.reduce((s, [, w]) => s + w, 0);
  if (!a.length || !(total > 0)) return null;
  let acc = 0;
  for (const [v, w] of a) {
    acc += w;
    if (acc >= total / 2) return v;
  }
  return a[a.length - 1][0];
}

export function hoursBetween(fromIso: string, to: Date): number {
  return (to.getTime() - new Date(fromIso).getTime()) / 3_600_000;
}
