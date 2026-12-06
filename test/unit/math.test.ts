import { describe, expect, it } from 'vitest';
import { cpImpactBps, crossRate, deviationBps, impliedRate, jupiterImpactBps, sig, toUi, weightedMedian } from '../../src/core/math.js';

describe('price math', () => {
  it('converts raw amounts exactly, including large supplies', () => {
    expect(toUi('1000000000', 9)).toBe(1);
    expect(toUi('60658159', 6)).toBeCloseTo(60.658159, 9);
    expect(toUi('19405230000000', 6)).toBe(19405230);
    expect(toUi('8196339505142342', 6)).toBeCloseTo(8196339505.142342, 3);
    expect(toUi('5', 0)).toBe(5);
  });

  it('derives the implied quote rate and the USD cross rate', () => {
    expect(impliedRate(1, 60.658159)).toBeCloseTo(60.658159, 9);
    expect(impliedRate(0, 5)).toBeNull();
    expect(crossRate(60.5, 1.0)).toBeCloseTo(60.5, 9);
    expect(crossRate(null, 1)).toBeNull();
    expect(crossRate(1, 0)).toBeNull();
  });

  it('signs deviation as "worse than market" positive', () => {
    expect(deviationBps(99, 100)).toBeCloseTo(100, 9); // 1% less than market
    expect(deviationBps(101, 100)).toBeCloseTo(-100, 9); // better than market
    expect(deviationBps(null, 100)).toBeNull();
  });

  it('estimates constant-product impact on half of the liquidity', () => {
    // $3,028.23 into a $22,529 pool: 3028.23 / (11264.5 + 3028.23)
    expect(cpImpactBps(3028.23, 22529)).toBeCloseTo((3028.23 / (22529 / 2 + 3028.23)) * 1e4, 6);
    expect(cpImpactBps(100, 0)).toBe(10_000);
    expect(cpImpactBps(0, 1000)).toBe(0);
    expect(cpImpactBps(null, 1000)).toBeNull();
  });

  it("reads Jupiter's priceImpactPct as a fraction", () => {
    expect(jupiterImpactBps('0.200269459595715998912136088')).toBeCloseTo(2002.69, 1);
    expect(jupiterImpactBps('0')).toBe(0);
    expect(jupiterImpactBps(undefined)).toBeNull();
    expect(jupiterImpactBps('garbage')).toBeNull();
  });

  it('weighted median ignores dust pools', () => {
    expect(weightedMedian([[0.0001236, 22841], [0.000197, 1701], [0.000185, 1508]])).toBe(0.0001236);
    expect(weightedMedian([])).toBeNull();
    expect(sig(0.000123456789, 4)).toBe(0.0001235);
  });
});
