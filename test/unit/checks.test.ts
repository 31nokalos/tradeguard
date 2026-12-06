import { describe, expect, it } from 'vitest';
import { decide, tokenChecks, type TokenFacts } from '../../src/core/checks.js';
import { DEFAULT_POLICY, parsePolicy, policyHash } from '../../src/core/policy.js';
import type { Check, MintState } from '../../src/core/types.js';

const mintState = (over: Partial<MintState> = {}): MintState => ({ mint: 'M', program: 'spl-token', decimals: 6, supply: '1', mintAuthority: null, freezeAuthority: null, extensions: {}, ...over });
const cgInfo = (over: Record<string, unknown> = {}): any => ({ symbol: 'TST', name: 'Test', mintAuthority: 'no', freezeAuthority: 'no', isHoneypot: 'unknown', gtScore: 50, gtVerified: false, top10HolderPct: 20, holderCount: 1000, holdersUpdatedAt: null, coingeckoCoinId: null, ...over });
const facts = (over: Partial<TokenFacts> = {}): TokenFacts => ({
  side: 'out', role: 'buy', mint: 'Mint1111111111111111111111111111111111111', symbol: 'TST', trusted: false,
  mintState: mintState(), mintSrc: ['s1'], info: cgInfo(), infoSrc: ['s3'], market: null, marketSrc: [], poolPriceUsd: 1,
  liquidity: { mint: 'M', healthyPools: 1, excludedPools: 0, routableLiquidityUsd: 1e6, deepestPool: null, oldestPoolCreatedAt: '2026-01-01T00:00:00Z', healthyVolumeH24Usd: 1e6, excluded: [] },
  poolsSrc: ['s2'], now: new Date('2026-12-06T00:00:00Z'), ...over,
});
const status = (cs: Check[], id: string) => cs.find((c) => c.id === id)?.status;

describe('token checks and verdict', () => {
  it('a clean token passes', () => {
    const cs = tokenChecks(facts(), DEFAULT_POLICY);
    expect(decide(cs, DEFAULT_POLICY).verdict).toBe('ALLOW');
  });

  it('live mint or freeze authority blocks a buy …', () => {
    expect(decide(tokenChecks(facts({ mintState: mintState({ mintAuthority: 'Auth' }) }), DEFAULT_POLICY), DEFAULT_POLICY).verdict).toBe('BLOCK');
    expect(decide(tokenChecks(facts({ mintState: mintState({ freezeAuthority: 'Auth' }) }), DEFAULT_POLICY), DEFAULT_POLICY).verdict).toBe('BLOCK');
  });

  it('… but not a sell (selling reduces exposure), and not for a trusted mint', () => {
    const sell = tokenChecks(facts({ role: 'sell', side: 'in', mintState: mintState({ mintAuthority: 'Auth', freezeAuthority: 'Auth' }) }), DEFAULT_POLICY);
    expect(status(sell, 'in.mint_authority')).toBe('info');
    expect(decide(sell, DEFAULT_POLICY).verdict).toBe('ALLOW');
    const trusted = tokenChecks(facts({ trusted: true, mintState: mintState({ mintAuthority: 'Circle' }) }), DEFAULT_POLICY);
    expect(status(trusted, 'out.mint_authority')).toBe('info');
  });

  it('a transfer fee still matters when selling', () => {
    const cs = tokenChecks(facts({ role: 'sell', side: 'in', mintState: mintState({ program: 'spl-token-2022', extensions: { transferFeeConfig: { newerTransferFee: { transferFeeBasisPoints: 250 } } } }) }), DEFAULT_POLICY);
    expect(status(cs, 'in.transfer_fee')).toBe('warn');
  });

  it('honeypot and Token-2022 traps block', () => {
    const hp = tokenChecks(facts({ info: { symbol: 'X', name: 'X', mintAuthority: 'no', freezeAuthority: 'no', isHoneypot: 'yes', gtScore: 50, gtVerified: false, top10HolderPct: 10, holderCount: 1, holdersUpdatedAt: null, coingeckoCoinId: null }, infoSrc: ['s3'] }), DEFAULT_POLICY);
    expect(status(hp, 'out.honeypot')).toBe('block');
    const pd = tokenChecks(facts({ mintState: mintState({ program: 'spl-token-2022', extensions: { permanentDelegate: { delegate: 'Del' } } }) }), DEFAULT_POLICY);
    expect(status(pd, 'out.permanent_delegate')).toBe('block');
    const fr = tokenChecks(facts({ mintState: mintState({ program: 'spl-token-2022', extensions: { defaultAccountState: { accountState: 'frozen' } } }) }), DEFAULT_POLICY);
    expect(status(fr, 'out.default_frozen')).toBe('block');
    const hook = tokenChecks(facts({ mintState: mintState({ program: 'spl-token-2022', extensions: { transferHook: { programId: 'Prog' } } }) }), DEFAULT_POLICY);
    expect(status(hook, 'out.transfer_hook')).toBe('warn');
  });

  it('liquidity, age, holders and GT score thresholds come from the policy', () => {
    const thin = facts({ liquidity: { ...facts().liquidity!, routableLiquidityUsd: 5_000, oldestPoolCreatedAt: '2026-12-05T20:00:00Z', healthyVolumeH24Usd: 500 } });
    const cs = tokenChecks(thin, DEFAULT_POLICY);
    expect(status(cs, 'out.liquidity')).toBe('block');
    expect(status(cs, 'out.pool_age')).toBe('warn');
    expect(status(cs, 'out.volume_24h')).toBe('warn');
    const relaxed = parsePolicy({ minLiquidityUsd: 1000, warnLiquidityUsd: 1000, minPoolAgeHours: 1, min24hVolumeUsd: 100 });
    expect(decide(tokenChecks(thin, relaxed), relaxed).verdict).toBe('ALLOW');
  });

  it('missing on-chain data is never silently allowed', () => {
    const cs = tokenChecks(facts({ mintState: null, liquidity: null, info: null }), DEFAULT_POLICY);
    expect(status(cs, 'out.mint_authority')).toBe('unknown');
    expect(decide(cs, DEFAULT_POLICY).verdict).toBe('WARN');
    const strict = parsePolicy({ onMissingData: 'block' });
    expect(decide(cs, strict).verdict).toBe('BLOCK');
  });

  it('policy hash changes when any threshold changes', () => {
    expect(policyHash(DEFAULT_POLICY)).toBe(policyHash(parsePolicy({})));
    expect(policyHash(DEFAULT_POLICY)).not.toBe(policyHash(parsePolicy({ maxDeviationBps: 301 })));
  });

  it('rejects invalid policy values', () => {
    expect(() => parsePolicy({ maxTop10HolderPct: 150 })).toThrow();
    expect(() => parsePolicy({ blockFlags: ['not_a_flag'] })).toThrow();
  });
});
