// Re-derive test/fixtures/*.decision.json from the recorded raw responses with the current code (no network).
// Usage: npx tsx scripts/replay-fixtures.ts
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CASES } from '../test/cases.js';
import { recordedQuote, replayGuard } from '../test/helpers.js';

const blockedRpc = (f: any) => async (u: string, i?: any) => (i?.method === 'POST' ? new Response('{"jsonrpc":"2.0","error":{"message":"Your IP or provider is blocked from this endpoint"}}', { status: 403 }) : f(u, i));
for (const c of CASES) {
  const { guard } = replayGuard(c.name, undefined, c.rpcDown ? blockedRpc : undefined);
  const d =
    c.kind === 'token_risk'
      ? await guard.tokenRisk(c.mint!)
      : await guard.checkSwap({ inputMint: c.inputMint!, outputMint: c.outputMint!, amount: c.amount!, slippageBps: c.slippageBps!, quote: c.supplyQuote ? recordedQuote(c.name) : undefined });
  writeFileSync(join(import.meta.dirname, '..', 'test', 'fixtures', `${c.name}.decision.json`), JSON.stringify(d, null, 1));
  const s = d.summary;
  console.log(c.name.padEnd(26), d.verdict.padEnd(5), ['deviation_bps', 'worst_case_deviation_bps', 'jupiter_impact_bps', 'estimated_impact_bps', 'value_in_usd', 'price_in_usd', 'liquidity_out_usd'].map((k) => `${k.replace('_bps', '')}=${s[k]?.value ?? '-'}`).join(' '));
  for (const r of d.reasons) console.log('     ', r.slice(0, 150));
}
