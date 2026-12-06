// Regression tests for the independent review: a guard must fail closed on manipulated or missing inputs.
// Same technique as the reviewer's probe: recorded mainnet responses with individual upstreams stubbed out.
import { describe, expect, it } from 'vitest';
import { recordedQuote, replayGuard } from '../helpers.js';
import { HKR, SOL, USDC } from '../cases.js';
import { tokenChecks, type TokenFacts } from '../../src/core/checks.js';
import { DEFAULT_POLICY, parsePolicy } from '../../src/core/policy.js';
import { MemoryStore, verifyChain, newDecisionId } from '../../src/core/store.js';
import { quoteHash } from '../../src/core/hash.js';
import { handleApi } from '../../src/api.js';
import type { MintState } from '../../src/core/types.js';

const fail = (pat: RegExp, status = 503) => (f: any) => async (u: string, i?: any) => (pat.test(u) ? new Response('{"error":"down"}', { status }) : f(u, i));
const check = (d: any, id: string) => d.checks.find((c: any) => c.id === id);
const supplied = () => {
  const q = recordedQuote('sol_usdc_supplied_quote');
  return { q, req: { inputMint: q.inputMint, outputMint: q.outputMint, amount: q.inAmount, slippageBps: 50 } };
};

describe('CRITICAL 1: agent-supplied quote slippage and worst case', () => {
  it('baseline: the honest supplied quote is ALLOW and its worst case is within policy', async () => {
    const { q, req } = supplied();
    const { guard } = replayGuard('sol_usdc_supplied_quote');
    const d = await guard.checkSwap({ ...req, quote: q });
    expect(d.verdict).toBe('ALLOW');
    expect(check(d, 'worst_case_deviation').status).toBe('pass');
    expect(d.summary.worst_case_deviation_bps.value as number).toBeLessThan(100);
  });

  it('quote with slippageBps 5000 and halved minimum output vs a request of 50 → BLOCK', async () => {
    const { q, req } = supplied();
    q.slippageBps = 5000;
    q.otherAmountThreshold = String(Math.floor(Number(q.outAmount) / 2));
    const { guard } = replayGuard('sol_usdc_supplied_quote');
    const d = await guard.checkSwap({ ...req, quote: q });
    expect(d.verdict).toBe('BLOCK');
    expect(check(d, 'quote_match').status).toBe('block');
    expect(check(d, 'quote_match').detail).toMatch(/slippageBps 5000 ≠ requested 50/);
    expect(check(d, 'worst_case_deviation').status).toBe('block');
    expect(d.summary.worst_case_deviation_bps.value as number).toBeGreaterThan(4900);
  });

  it('matching slippage but a manipulated minimum output alone → BLOCK on worst case', async () => {
    const { q, req } = supplied();
    q.otherAmountThreshold = String(Math.floor(Number(q.outAmount) * 0.9));
    const { guard } = replayGuard('sol_usdc_supplied_quote');
    const d = await guard.checkSwap({ ...req, quote: q });
    expect(d.verdict).toBe('BLOCK');
    expect(check(d, 'worst_case_deviation').status).toBe('block');
  });

  it('quote without slippageBps or otherAmountThreshold is not ALLOW', async () => {
    const { q, req } = supplied();
    delete q.slippageBps;
    delete q.otherAmountThreshold;
    const { guard } = replayGuard('sol_usdc_supplied_quote');
    const d = await guard.checkSwap({ ...req, quote: q });
    expect(d.verdict).toBe('BLOCK');
    expect(check(d, 'worst_case_deviation').status).toBe('unknown');
  });
});

describe('MAJOR 2: stale CoinGecko token price', () => {
  it('USD values come from the healthy-pool median, not the stuck token_price (60.5646)', async () => {
    const { guard } = replayGuard('sol_usdc');
    const d = await guard.checkSwap({ inputMint: SOL, outputMint: USDC, amount: '1000000000', slippageBps: 50 });
    expect(d.summary.price_in_usd.value).not.toBe(60.564643);
    expect(d.summary.price_in_usd.value as number).toBeGreaterThan(60.7);
    expect(check(d, 'in.usd_price').value.value).toBe(d.summary.price_in_usd.value);
    expect(check(d, 'reference_freshness').status).toBe('pass');
  });

  it('token_price far off the pool median (> maxDeviationBps) → unknown → not ALLOW', async () => {
    const skew = (f: any) => async (u: string, i?: any) => {
      const r = await f(u, i);
      if (!u.includes('/token_price/')) return r;
      const j: any = await r.json();
      for (const k of Object.keys(j.data.attributes.token_prices)) if (k.startsWith('So111')) j.data.attributes.token_prices[k] = '55';
      return new Response(JSON.stringify(j), { status: 200 });
    };
    const { guard } = replayGuard('sol_usdc', undefined, skew);
    const d = await guard.checkSwap({ inputMint: SOL, outputMint: USDC, amount: '1000000000', slippageBps: 50 });
    expect(check(d, 'in.usd_price').status).toBe('unknown');
    expect(d.verdict).not.toBe('ALLOW');
  });

  it('no trades in the reference pool in the last 15 min → unknown freshness → not ALLOW', async () => {
    const idle = (f: any) => async (u: string, i?: any) => {
      const r = await f(u, i);
      if (!u.includes('/pools?')) return r;
      const j: any = await r.json();
      for (const p of j.data) p.attributes.transactions.m15 = { buys: 0, sells: 0 };
      return new Response(JSON.stringify(j), { status: 200 });
    };
    const { guard } = replayGuard('sol_usdc', undefined, idle);
    const d = await guard.checkSwap({ inputMint: SOL, outputMint: USDC, amount: '1000000000', slippageBps: 50 });
    expect(check(d, 'reference_freshness').status).toBe('unknown');
    expect(d.verdict).not.toBe('ALLOW');
  });

  it('cross-check threshold is capped at the policy max deviation', async () => {
    const { guard } = replayGuard('sol_usdc', { maxDeviationBps: 150 });
    const d = await guard.checkSwap({ inputMint: SOL, outputMint: USDC, amount: '1000000000', slippageBps: 50 });
    expect(check(d, 'reference_agreement').threshold).toMatch(/150 bps/);
  });
});

describe('MAJOR 3: missing data never ends in ALLOW', () => {
  it('a) token_price endpoint down: USD value from pools, impact still estimated (or unknown)', async () => {
    const { guard } = replayGuard('sol_usdc', undefined, fail(/token_price/));
    const d = await guard.checkSwap({ inputMint: SOL, outputMint: USDC, amount: '1000000000', slippageBps: 50 });
    expect(d.summary.value_in_usd.value).not.toBeNull();
    expect(d.summary.estimated_impact_bps.value).not.toBeNull();
    expect(check(d, 'price_impact').status).toBe('pass');
  });

  it('a) token_price AND pools down → impact unknown → not ALLOW', async () => {
    const { guard } = replayGuard('sol_usdc', undefined, fail(/coingecko/));
    const d = await guard.checkSwap({ inputMint: SOL, outputMint: USDC, amount: '1000000000', slippageBps: 50 });
    expect(check(d, 'price_impact').status).toBe('unknown');
    expect(d.verdict).not.toBe('ALLOW');
  });

  it('b) token-info call fails → honeypot unknown (block flag unverified) → not ALLOW', async () => {
    const { guard } = replayGuard('sol_hkr_thin', undefined, fail(/\/info$/));
    const d = await guard.checkSwap({ inputMint: SOL, outputMint: HKR, amount: '50000000000', slippageBps: 100 });
    expect(check(d, 'out.honeypot').status).toBe('unknown');
    expect(check(d, 'out.honeypot').detail).toMatch(/unavailable/);
    const ok = replayGuard('sol_hkr_thin');
    const d0 = await ok.guard.checkSwap({ inputMint: SOL, outputMint: HKR, amount: '50000000000', slippageBps: 100 });
    expect(check(d0, 'out.honeypot').status).toBe('info'); // CoinGecko answered "unknown": informational
  });

  it('c) supplied quote with contextSlot=1 and RPC down → quote age unknown → not ALLOW', async () => {
    const { q, req } = supplied();
    q.contextSlot = 1;
    const { guard } = replayGuard('sol_usdc_supplied_quote', undefined, fail(/^https:\/\/(solana|api\.mainnet)/));
    const d = await guard.checkSwap({ ...req, quote: q });
    expect(check(d, 'quote_age').status).toBe('unknown');
    expect(d.verdict).not.toBe('ALLOW');
  });

  it('c) supplied quote without contextSlot → not ALLOW', async () => {
    const { q, req } = supplied();
    delete q.contextSlot;
    const { guard } = replayGuard('sol_usdc_supplied_quote');
    const d = await guard.checkSwap({ ...req, quote: q });
    expect(check(d, 'quote_age').status).toBe('unknown');
    expect(d.verdict).not.toBe('ALLOW');
  });
});

describe('MAJOR 4: ALLOW is bound to the checked quote', () => {
  it('decision carries the exact quote and its sha256; the MCP result returns both', async () => {
    const { guard } = replayGuard('sol_usdc');
    const d = await guard.checkSwap({ inputMint: SOL, outputMint: USDC, amount: '1000000000', slippageBps: 50 });
    expect(d.quote?.outAmount).toBeTruthy();
    expect(d.quoteHash).toBe(await quoteHash(d.quote));
    const changed = { ...d.quote!, outAmount: String(Number(d.quote!.outAmount) - 1) };
    expect(await quoteHash(changed)).not.toBe(d.quoteHash);
  });
});

describe('MINOR', () => {
  const ms = (over: Partial<MintState> = {}): MintState => ({ mint: 'M', program: 'spl-token-2022', decimals: 6, supply: '1', mintAuthority: null, freezeAuthority: null, extensions: {}, extensionsKnown: true, source: 'rpc', ...over });
  const facts = (over: Partial<TokenFacts> = {}): TokenFacts => ({
    side: 'out', role: 'buy', mint: 'Mint1111111111111111111111111111111111111', symbol: 'TST', trusted: false, mintState: ms(), mintSrc: ['s1'],
    info: { symbol: 'TST', name: 'T', mintAuthority: 'no', freezeAuthority: 'no', isHoneypot: 'no', gtScore: 50, gtVerified: false, top10HolderPct: 10, holderCount: 1, holdersUpdatedAt: null, coingeckoCoinId: null },
    infoSrc: ['s2'], market: null, marketSrc: [], poolPriceUsd: 1,
    liquidity: { mint: 'M', healthyPools: 1, excludedPools: 0, routableLiquidityUsd: 1e6, deepestPool: null, oldestPoolCreatedAt: '2026-01-01T00:00:00Z', healthyVolumeH24Usd: 1e6, excluded: [] },
    poolsSrc: ['s3'], now: new Date('2026-12-06T00:00:00Z'), ...over,
  });
  const st = (cs: any[], id: string) => cs.find((c) => c.id === id);

  it('Jupiter fallback: missing field = unknown (not "revoked"), and the source is named', () => {
    const cs = tokenChecks(facts({ mintState: ms({ source: 'jupiter', extensionsKnown: false, program: 'spl-token', mintAuthority: undefined, freezeAuthority: null }), info: null }), DEFAULT_POLICY);
    expect(st(cs, 'out.mint_authority').status).toBe('unknown');
    expect(st(cs, 'out.freeze_authority').detail).toMatch(/per Jupiter's token API/);
    expect(st(cs, 'out.freeze_authority').detail).not.toMatch(/on-chain/);
  });

  it('transfer fee uses the max of older and newer fee', () => {
    const cs = tokenChecks(facts({ mintState: ms({ extensions: { transferFeeConfig: { olderTransferFee: { transferFeeBasisPoints: 500 }, newerTransferFee: { transferFeeBasisPoints: 0 } } } }) }), DEFAULT_POLICY);
    expect(st(cs, 'out.transfer_fee').value.value).toBe(500);
    expect(st(cs, 'out.transfer_fee').status).toBe('warn');
  });

  it('scaledUiAmount / interestBearing → WARN; mintCloseAuthority flagged; unknown program → WARN', () => {
    expect(st(tokenChecks(facts({ mintState: ms({ extensions: { scaledUiAmountConfig: { multiplier: '2' } } }) }), DEFAULT_POLICY), 'out.ui_amount_extension').status).toBe('warn');
    expect(st(tokenChecks(facts({ mintState: ms({ extensions: { interestBearingConfig: { currentRate: 500 } } }) }), DEFAULT_POLICY), 'out.ui_amount_extension').status).toBe('warn');
    expect(st(tokenChecks(facts({ mintState: ms({ extensions: { mintCloseAuthority: { closeAuthority: 'Auth' } } }) }), DEFAULT_POLICY), 'out.mint_close_authority').status).toBe('warn');
    expect(st(tokenChecks(facts({ mintState: ms({ program: 'other' }) }), DEFAULT_POLICY), 'out.token_program').status).toBe('warn');
  });

  it('policy cross-field validation', () => {
    expect(() => parsePolicy({ warnDeviationBps: 400, maxDeviationBps: 300 })).toThrow(/warnDeviationBps/);
    expect(() => parsePolicy({ warnImpactBps: 600 })).toThrow(/warnImpactBps/);
    expect(() => parsePolicy({ minLiquidityUsd: 100_000 })).toThrow(/minLiquidityUsd/);
    expect(() => parsePolicy({ blockFlags: ['transfer_fee'] })).toThrow(/both/);
    expect(() => parsePolicy({ trustedMints: ['not-a-mint!'] })).toThrow(/base58/);
  });

  it('decision log: long ids and a hash chain that detects edits', async () => {
    expect(newDecisionId(new Date())).toMatch(/^tg_\d{14}_[a-z2-7]{10}$/);
    const { guard, store } = replayGuard('sol_usdc');
    for (let i = 0; i < 3; i++) await guard.checkSwap({ inputMint: SOL, outputMint: USDC, amount: '1000000000', slippageBps: 50 });
    const items = (store as MemoryStore).items;
    expect(await verifyChain(items)).toBe(-1);
    const tampered = items.map((d) => structuredClone(d));
    tampered[1].verdict = 'BLOCK';
    expect(await verifyChain(tampered)).toBe(1);
    expect(await verifyChain([items[0], items[2]])).toBe(1); // a deleted record breaks the chain
  });

  it('API: limit=abc → 400; public deployments redact agent notes', async () => {
    const { guard } = replayGuard('sol_usdc');
    await guard.checkSwap({ inputMint: SOL, outputMint: USDC, amount: '1000000000', slippageBps: 50, agentNote: 'secret strategy' });
    expect((await handleApi(new Request('http://x/api/decisions?limit=abc'), guard, { runtime: 'node' }))!.status).toBe(400);
    expect((await handleApi(new Request('http://x/api/decisions?limit=0'), guard, { runtime: 'node' }))!.status).toBe(400);
    const pub = await (await handleApi(new Request('http://x/api/decisions?limit=5'), guard, { runtime: 'worker', redactNotes: true }))!.text();
    expect(pub).not.toContain('secret strategy');
    const loc = await (await handleApi(new Request('http://x/api/decisions?limit=5'), guard, { runtime: 'node' }))!.text();
    expect(loc).toContain('secret strategy');
  });
});
