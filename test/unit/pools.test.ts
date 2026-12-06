import { describe, expect, it } from 'vitest';
import { classifyPools, pairPool, parsePools, summarizeLiquidity } from '../../src/core/pools.js';
import { fixture } from '../helpers.js';
import { HKR, SOL, USDC } from '../cases.js';

const poolsJson = (fx: string, mint: string) => JSON.parse(fixture(fx).calls.find((c) => c.url.includes(`/tokens/${mint}/pools`))!.text);

describe('pool health filter on recorded CoinGecko pools', () => {
  it('drops fake-liquidity pools from the SOL pool list (fake MONERO / TAO style CLMM pools)', () => {
    const fx = fixture('sol_usdc');
    const now = new Date(fx.recordedAt);
    const pools = parsePools(poolsJson('sol_usdc', SOL));
    expect(pools.length).toBe(20);
    const v = classifyPools(pools, SOL, undefined, now);
    const excluded = v.filter((x) => !x.healthy);
    // Every excluded pool claims huge liquidity with no matching activity, or is too young for its size.
    expect(excluded.length).toBeGreaterThan(5);
    for (const x of excluded) expect(x.reason).toMatch(/fake-liquidity|not backed by trading|implausibly deep|wash|< \$1000|price/);
    const liq = summarizeLiquidity(v, SOL);
    // Raw sum of the 20 reserves is in the billions; the healthy sum is the real tens of millions.
    const raw = pools.reduce((s, p) => s + p.reserveUsd, 0);
    expect(raw).toBeGreaterThan(1e9);
    expect(liq.routableLiquidityUsd).toBeGreaterThan(1e7);
    expect(liq.routableLiquidityUsd).toBeLessThan(2e8);
  });

  it('keeps the real HKR market and drops dust pools that disagree on price', () => {
    const fx = fixture('sol_hkr_thin');
    const v = classifyPools(parsePools(poolsJson('sol_hkr_thin', HKR)), HKR, undefined, new Date(fx.recordedAt));
    const healthy = v.filter((x) => x.healthy);
    expect(healthy.map((x) => x.pool.address)).toEqual(['5paZAEGK9gM9PzhCkXMrc8oEXAvj3HgpoCL9o46R6hDT']);
    const liq = summarizeLiquidity(v, HKR);
    expect(liq.deepestPool?.dex).toBe('pumpswap');
    expect(liq.oldestPoolCreatedAt).toBe('2026-11-06T18:55:27Z');
  });

  it('finds the direct pair pool and orients its native price as output per input', () => {
    const fx = fixture('sol_usdc');
    const now = new Date(fx.recordedAt);
    const vSol = classifyPools(parsePools(poolsJson('sol_usdc', SOL)), SOL, undefined, now);
    const pp = pairPool(vSol, SOL, USDC)!;
    expect(pp.pool.name).toBe('SOL / USDC');
    expect(pp.rate).toBe(pp.pool.basePriceInQuote); // SOL is base: USDC per SOL
    const rev = pairPool(vSol, USDC, SOL)!;
    expect(rev.rate).toBeCloseTo(1 / pp.pool.basePriceInQuote!, 12);
  });
});
