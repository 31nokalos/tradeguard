// Human-readable explanation of a logged decision. Every number is printed with the source it came from.
import type { Decision } from './types.js';

const ICON: Record<string, string> = { pass: 'ok  ', info: 'info', warn: 'WARN', block: 'BLCK', unknown: '??? ' };

export function explainDecision(d: Decision): string {
  const lines: string[] = [];
  const t = d.tokens;
  const sym = (x?: { symbol: string | null; mint: string }) => (x ? x.symbol ?? x.mint.slice(0, 6) : '?');
  const req: any = d.request;
  lines.push(`Decision ${d.id} — ${d.verdict}`);
  lines.push(`Made ${d.createdAt} by TradeGuard ${d.version} under policy "${d.policy.name}" (hash ${d.policy.hash}) in ${d.durationMs} ms.`);
  if (d.kind === 'check_swap') {
    lines.push(`Request: swap ${req.amount} base units of ${sym(t.in)} (${req.inputMint}) for ${sym(t.out)} (${req.outputMint}), slippage ${req.slippageBps} bps, quote ${req.quoteProvided ? 'supplied by the agent' : 'fetched by TradeGuard'}.`);
    if (req.agentNote) lines.push(`Agent note: ${req.agentNote}`);
    if (d.route) lines.push(`Route: ${d.route.labels.join(' → ') || 'n/a'} (context slot ${d.route.contextSlot ?? 'n/a'}).`);
  } else {
    lines.push(`Request: token risk for ${sym(t.token)} (${req.mint}).`);
  }
  lines.push('');
  if (d.reasons.length) {
    lines.push('Why:');
    for (const r of d.reasons) lines.push(`  - ${r}`);
  } else lines.push('Why: every check passed.');
  lines.push('');
  lines.push('Key numbers:');
  for (const [k, f] of Object.entries(d.summary)) {
    if (f.value == null) continue;
    lines.push(`  ${k} = ${f.value}${f.unit ? ' ' + f.unit : ''}${f.sources.length ? ` [${f.sources.join(',')}]` : ''}${f.formula ? `  (${f.formula})` : ''}`);
  }
  lines.push('');
  lines.push('All checks:');
  for (const c of d.checks) {
    const v = c.value.value;
    lines.push(`  [${ICON[c.status]}] ${c.label}: ${v == null ? 'n/a' : `${v}${c.value.unit ? ' ' + c.value.unit : ''}`}${c.threshold ? ` | policy: ${c.threshold}` : ''}${c.value.sources.length ? ` | src ${c.value.sources.join(',')}` : ''}`);
    lines.push(`         ${c.detail}`);
  }
  lines.push('');
  lines.push('Sources (upstream responses this decision used):');
  for (const s of d.sources) {
    lines.push(`  ${s.id}: ${s.endpoint} — ${s.status}${s.error ? ` (${s.error})` : ''} at ${s.fetchedAt}${s.cached ? ' (cache)' : ''}`);
  }
  lines.push('');
  lines.push('Market data by CoinGecko API (https://www.coingecko.com/en/api). Quotes by Jupiter. Mint state from Solana mainnet RPC.');
  return lines.join('\n');
}
