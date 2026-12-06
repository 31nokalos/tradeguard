import { describe, expect, it, vi } from 'vitest';
import { createTradeGuardPlugin } from '../../src/plugin/solana-agent-kit.js';
import { replayGuard } from '../helpers.js';
import { SOL, STRK, USDC } from '../cases.js';

describe('Solana Agent Kit plugin', () => {
  it('exposes actions with schemas and a check handler', async () => {
    const { guard } = replayGuard('sol_usdc');
    const p = createTradeGuardPlugin(() => guard);
    expect(p.name).toBe('tradeguard');
    expect(p.actions.map((a) => a.name)).toEqual(['TRADEGUARD_CHECK_SWAP', 'TRADEGUARD_TOKEN_RISK', 'TRADEGUARD_GUARDED_TRADE']);
    const input = p.actions[0].schema.parse({ inputMint: SOL, outputMint: USDC, amount: '1000000000' });
    const r = await p.actions[0].handler({}, input);
    expect(r.verdict).toBe('ALLOW');
  });

  it('guardedTrade calls the kit trade method only on ALLOW', async () => {
    const trade = vi.fn(async () => 'SIG');
    const ok = replayGuard('sol_usdc');
    const p1 = createTradeGuardPlugin(() => ok.guard);
    const r1 = await p1.methods.guardedTrade({ methods: { trade } }, USDC, 1, SOL, 50);
    expect(r1.executed).toBe(true);
    expect(trade).toHaveBeenCalledWith(expect.anything(), USDC, 1, SOL, 50);

    trade.mockClear();
    const bad = replayGuard('usdc_strk_mint_authority');
    // USDC decimals come from token_risk; the fixture has no USDC token_risk calls, so stub decimals via a 6-decimal amount path:
    const p2 = createTradeGuardPlugin(() => ({ ...bad.guard, tokenRisk: async () => ({ tokens: { token: { decimals: 6 } } }) , checkSwap: bad.guard.checkSwap.bind(bad.guard) }) as any);
    const r2 = await p2.methods.guardedTrade({ methods: { trade } }, STRK, 100, USDC, 100);
    expect(r2.executed).toBe(false);
    expect(r2.decision.verdict).toBe('BLOCK');
    expect(trade).not.toHaveBeenCalled();
  });
});
