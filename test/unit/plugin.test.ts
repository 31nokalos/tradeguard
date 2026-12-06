import { describe, expect, it, vi } from 'vitest';
import { createTradeGuardPlugin } from '../../src/plugin/solana-agent-kit.js';
import { quoteHash } from '../../src/core/hash.js';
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
    expect(r.quoteHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await quoteHash(r.quote)).toBe(r.quoteHash);
  });

  it('guardedTrade executes exactly the checked quote, and only on ALLOW (never trade(), which re-quotes)', async () => {
    const execute = vi.fn(async (_agent: any, _q: any) => 'SIG');
    const trade = vi.fn(async () => 'UNCHECKED');
    const ok = replayGuard('sol_usdc');
    const p1 = createTradeGuardPlugin(() => ok.guard, { execute });
    const r1 = await p1.methods.guardedTrade({ methods: { trade } }, USDC, 1, SOL, 50);
    expect(r1.executed).toBe(true);
    expect(r1.signature).toBe('SIG');
    expect(trade).not.toHaveBeenCalled();
    const executedQuote = execute.mock.calls[0][1];
    expect(await quoteHash(executedQuote)).toBe(r1.quoteHash);
    const logged = (await ok.store.recent(1))[0];
    expect(logged.quoteHash).toBe(r1.quoteHash); // decisionId → quoteHash in the log

    execute.mockClear();
    const bad = replayGuard('usdc_strk_mint_authority');
    const p2 = createTradeGuardPlugin(() => ({ ...bad.guard, tokenRisk: async () => ({ tokens: { token: { decimals: 6 } } }), checkSwap: bad.guard.checkSwap.bind(bad.guard) }) as any, { execute });
    const r2 = await p2.methods.guardedTrade({}, STRK, 100, USDC, 100);
    expect(r2.executed).toBe(false);
    expect(r2.decision.verdict).toBe('BLOCK');
    expect(execute).not.toHaveBeenCalled();
  });
});
