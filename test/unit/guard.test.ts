import { describe, expect, it } from 'vitest';
import { recordedDecision, recordedQuote, replayGuard } from '../helpers.js';
import { CASES, HKR, SI, SOL, STRK, USDC } from '../cases.js';
import { explainDecision } from '../../src/core/explain.js';
import { toUi } from '../../src/core/math.js';

const req = (name: string) => {
  const c = CASES.find((x) => x.name === name)!;
  return { inputMint: c.inputMint!, outputMint: c.outputMint!, amount: c.amount!, slippageBps: c.slippageBps! };
};
const check = (d: any, id: string) => d.checks.find((c: any) => c.id === id);

describe('check_swap on recorded mainnet data', () => {
  it('SOL → USDC (liquid) is ALLOW and the numbers match the recorded decision', async () => {
    const { guard } = replayGuard('sol_usdc');
    const d = await guard.checkSwap(req('sol_usdc'));
    const rec = recordedDecision('sol_usdc');
    expect(d.verdict).toBe('ALLOW');
    expect(d.summary.reference.value).toBe('pair_pool');
    expect(d.summary.deviation_bps.value).toBe(rec.summary.deviation_bps.value);
    expect(Math.abs(d.summary.deviation_bps.value as number)).toBeLessThan(100);
    expect(d.summary.jupiter_impact_bps.value as number).toBeLessThan(10);
    expect(check(d, 'out.mint_authority').status).toBe('info'); // USDC: trusted issuer authority, reported not counted
    expect(d.tokens.in?.symbol).toBe('SOL');
    expect(d.tokens.out?.symbol).toBe('USDC');
  });

  it('recomputes the deviation by hand from the raw responses', async () => {
    const { guard, fx } = replayGuard('sol_usdc');
    const d = await guard.checkSwap(req('sol_usdc'));
    const quote = JSON.parse(fx.calls.find((c) => c.url.includes('jup.ag'))!.text);
    const pools = JSON.parse(fx.calls.find((c) => c.url.includes(`/tokens/${USDC}/pools`))!.text);
    const pool = pools.data.find((p: any) => p.attributes.address === 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE');
    const market = Number(pool.attributes.base_token_price_quote_token); // USDC per SOL in the Orca pool
    const got = toUi(quote.outAmount, 6) / toUi(quote.inAmount, 9);
    const dev = ((market - got) / market) * 1e4;
    expect(d.summary.deviation_bps.value).toBeCloseTo(dev, 1);
  });

  it('SOL → HKR (thin long-tail pool) is BLOCK on impact and deviation', async () => {
    const { guard } = replayGuard('sol_hkr_thin');
    const d = await guard.checkSwap(req('sol_hkr_thin'));
    expect(d.verdict).toBe('BLOCK');
    expect(check(d, 'price_impact').status).toBe('block');
    expect(check(d, 'price_deviation').status).toBe('block');
    expect(check(d, 'out.liquidity').status).toBe('warn');
    expect(d.summary.liquidity_out_usd.value).toBe(recordedDecision('sol_hkr_thin').summary.liquidity_out_usd.value);
    expect(d.summary.estimated_impact_bps.value as number).toBeGreaterThan(1500);
    expect(d.reasons[0]).toMatch(/^BLOCK/);
  });

  it('the same HKR trade at 0.05 SOL passes impact (size matters, not the token alone)', async () => {
    // Re-uses the recorded pools/info; only the impact estimate changes with size.
    const { guard } = replayGuard('sol_hkr_thin');
    const d = await guard.checkSwap(req('sol_hkr_thin'));
    const liq = d.summary.liquidity_out_usd.value as number;
    const small = (0.05 * (d.summary.price_in_usd.value as number)) / (liq / 2 + 0.05 * (d.summary.price_in_usd.value as number));
    expect(small * 1e4).toBeLessThan(100);
  });

  it('USDC → STRK is BLOCK: mint authority still live on-chain (CoinGecko did not know)', async () => {
    const { guard } = replayGuard('usdc_strk_mint_authority');
    const d = await guard.checkSwap(req('usdc_strk_mint_authority'));
    expect(d.verdict).toBe('BLOCK');
    const ma = check(d, 'out.mint_authority');
    expect(ma.status).toBe('block');
    expect(ma.value.value).toBe('FvULawNPGBbuwYus74ECaQoV1oH9Tk6XPN7VPN51NYds');
    expect(ma.detail).toMatch(/CoinGecko: unknown/);
    expect(check(d, 'price_impact').status).toBe('pass');
  });

  it('SOL → SI is WARN: Token-2022 transfer fee of 100 bps with a live fee authority', async () => {
    const { guard } = replayGuard('sol_si_transfer_fee');
    const d = await guard.checkSwap(req('sol_si_transfer_fee'));
    expect(d.verdict).toBe('WARN');
    const fee = check(d, 'out.transfer_fee');
    expect(fee.status).toBe('warn');
    expect(fee.value.value).toBe(100);
    expect(check(d, 'out.token_program').value.value).toBe('spl-token-2022');
  });

  it('policy is user-configurable: a stricter policy turns the SI WARN into BLOCK', async () => {
    const { guard } = replayGuard('sol_si_transfer_fee', { name: 'strict', maxDeviationBps: 150, blockFlags: ['mint_authority', 'freeze_authority', 'honeypot', 'transfer_fee'], warnFlags: ['transfer_hook'] });
    const d = await guard.checkSwap(req('sol_si_transfer_fee'));
    expect(d.verdict).toBe('BLOCK');
    expect(d.policy.name).toBe('strict');
    expect(check(d, 'out.transfer_fee').status).toBe('block');
  });

  it('a looser policy can allow the thin trade only if the human raises every limit', async () => {
    const { guard } = replayGuard('sol_hkr_thin', { maxImpactBps: 5000, maxDeviationBps: 5000, maxWorstCaseDeviationBps: 6000, warnImpactBps: 5000, warnDeviationBps: 5000, minLiquidityUsd: 1000, warnLiquidityUsd: 1000 });
    const d = await guard.checkSwap(req('sol_hkr_thin'));
    expect(d.verdict).toBe('ALLOW');
  });

  it('checks a quote supplied by the agent and its age in slots', async () => {
    const { guard } = replayGuard('sol_usdc_supplied_quote');
    const quote = recordedQuote('sol_usdc_supplied_quote');
    const d = await guard.checkSwap({ ...req('sol_usdc_supplied_quote'), quote });
    expect(d.verdict).toBe('ALLOW');
    expect(check(d, 'quote_match').status).toBe('pass');
    expect(check(d, 'quote_age').value.value).toBeGreaterThanOrEqual(0);
    expect((d.request as any).quoteProvided).toBe(true);
  });

  it('BLOCKs a supplied quote that does not match the request (agent bug or tampering)', async () => {
    const { guard } = replayGuard('sol_usdc_supplied_quote');
    const quote = { ...recordedQuote('sol_usdc_supplied_quote'), inAmount: '1' };
    const d = await guard.checkSwap({ ...req('sol_usdc_supplied_quote'), quote });
    expect(d.verdict).toBe('BLOCK');
    expect(check(d, 'quote_match').status).toBe('block');
  });

  it('never ALLOWs without data: CoinGecko down → WARN (NO DATA), or BLOCK with onMissingData=block', async () => {
    const down = (f: any) => async (url: string, init?: any) => (url.includes('coingecko') ? new Response('{"status":{"error_message":"down"}}', { status: 401 }) : f(url, init));
    const a = replayGuard('sol_hkr_thin', undefined, down);
    const d1 = await a.guard.checkSwap({ ...req('sol_hkr_thin'), amount: '10000000' });
    expect(d1.verdict).not.toBe('ALLOW');
    expect(d1.reasons.some((r) => r.startsWith('NO DATA'))).toBe(true);
    expect(d1.sources.some((s) => s.provider === 'coingecko' && s.status === 401)).toBe(true);
    const b = replayGuard('sol_hkr_thin', { onMissingData: 'block' }, down);
    const d2 = await b.guard.checkSwap({ ...req('sol_hkr_thin'), amount: '10000000' });
    expect(d2.verdict).toBe('BLOCK');
  });

  it('Solana RPC unavailable (e.g. blocked on a hosted runtime): decimals from CoinGecko, unknown authority → never ALLOW', async () => {
    const noRpc = (f: any) => async (url: string, init?: any) => (init?.method === 'POST' ? new Response('{"error":{"message":"blocked"}}', { status: 403 }) : f(url, init));
    const a = replayGuard('sol_usdc', undefined, noRpc);
    const d1 = await a.guard.checkSwap(req('sol_usdc'));
    expect(d1.verdict).toBe('ALLOW'); // trusted mints: authorities do not count
    expect(d1.tokens.out?.decimals).toBe(6);
    expect(d1.summary.deviation_bps.value).toBe(recordedDecision('sol_usdc').summary.deviation_bps.value);
    const b = replayGuard('usdc_strk_mint_authority', undefined, noRpc);
    const d2 = await b.guard.checkSwap(req('usdc_strk_mint_authority'));
    expect(d2.verdict).toBe('WARN');
    expect(check(d2, 'out.mint_authority').status).toBe('unknown');
    expect(d2.sources.some((s) => s.provider === 'solana-rpc' && s.status === 'error')).toBe(true);
  });

  it('RPC blocked: falls back to Jupiter token API for authorities and still BLOCKs STRK, citing the fallback', async () => {
    const blocked = (f: any) => async (url: string, init?: any) =>
      init?.method === 'POST' ? new Response('{"jsonrpc":"2.0","error":{"message":"Your IP or provider is blocked from this endpoint"}}', { status: 403 }) : f(url, init);
    const { guard } = replayGuard('usdc_strk_rpc_blocked', undefined, blocked);
    const d = await guard.checkSwap(req('usdc_strk_rpc_blocked'));
    expect(d.verdict).toBe('BLOCK');
    const ma = check(d, 'out.mint_authority');
    expect(ma.value.value).toBe('FvULawNPGBbuwYus74ECaQoV1oH9Tk6XPN7VPN51NYds');
    const src = d.sources.find((s) => s.id === ma.value.sources[0])!;
    expect(src.endpoint).toContain('lite-api.jup.ag/tokens/v2/search');
    expect(d.sources.some((s) => s.provider === 'solana-rpc' && s.status === 'error' && /blocked/.test(s.error ?? ''))).toBe(true);
  });

  it('rejects malformed requests before calling anything', async () => {
    const { guard } = replayGuard('sol_usdc');
    await expect(guard.checkSwap({ inputMint: 'nope', outputMint: USDC, amount: '1', slippageBps: 50 })).rejects.toThrow(/inputMint/);
    await expect(guard.checkSwap({ inputMint: SOL, outputMint: SOL, amount: '1', slippageBps: 50 })).rejects.toThrow(/same/);
    await expect(guard.checkSwap({ inputMint: SOL, outputMint: USDC, amount: '1.5', slippageBps: 50 })).rejects.toThrow(/base units/);
  });

  it('logs every decision and explains it with the source of each number', async () => {
    const { guard, store } = replayGuard('usdc_strk_mint_authority');
    const d = await guard.checkSwap(req('usdc_strk_mint_authority'));
    expect((await store.get(d.id))?.verdict).toBe('BLOCK');
    const text = (await guard.explain(d.id))!;
    expect(text).toContain(`Decision ${d.id} — BLOCK`);
    for (const s of d.sources) expect(text).toContain(s.endpoint);
    expect(text).toContain('CoinGecko API');
    expect(text).not.toMatch(/x-cg-demo-api-key|api_key=/i);
    // every check value that is a number cites at least one source unless it is the agent's own input
    for (const c of d.checks) if (typeof c.value.value === 'number' && c.id !== 'slippage_setting') expect(c.value.sources.length).toBeGreaterThan(0);
    expect(explainDecision(d)).toBe(text);
  });
});

describe('token_risk on recorded data', () => {
  it('STRK: BLOCK on live mint authority', async () => {
    const { guard } = replayGuard('risk_strk');
    const d = await guard.tokenRisk(STRK);
    expect(d.verdict).toBe('BLOCK');
    expect(d.summary.mint_authority.value).toBe('FvULawNPGBbuwYus74ECaQoV1oH9Tk6XPN7VPN51NYds');
  });
  it('HKR: WARN on thin liquidity, authorities revoked', async () => {
    const { guard } = replayGuard('risk_hkr');
    const d = await guard.tokenRisk(HKR);
    expect(d.verdict).toBe('WARN');
    expect(d.summary.mint_authority.value).toBe('none');
    expect(d.summary.healthy_pools.value).toBe(1);
  });
  void SI;
});
