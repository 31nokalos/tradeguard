// Records real mainnet responses (CoinGecko, Jupiter, Solana RPC) for the unit tests.
// Usage: COINGECKO_API_KEY=... npx tsx scripts/record-fixtures.ts [caseName...]
// The API key is sent as a header and never written to the fixture files.
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CoinGecko, Jupiter, SolanaRpc, RateLimiter } from '../src/data/upstream.js';
import { recordingFetch, type FixtureFile } from '../src/data/recorder.js';
import { TradeGuard } from '../src/guard.js';
import { DEFAULT_POLICY, WSOL, USDC } from '../src/core/policy.js';
import { MemoryStore } from '../src/core/store.js';
import { loadEnv } from '../src/node/config.js';
import { CASES } from '../test/cases.js';

loadEnv();
const key = process.env.COINGECKO_API_KEY || process.env.CG_DEMO_KEY;
if (!key) throw new Error('set COINGECKO_API_KEY');
const only = process.argv.slice(2);
const dir = join(import.meta.dirname, '..', 'test', 'fixtures');
mkdirSync(dir, { recursive: true });
const limiter = new RateLimiter(4, 20);

for (const c of CASES) {
  if (only.length && !only.includes(c.name)) continue;
  const rec = recordingFetch();
  const store = new MemoryStore();
  const guard = new TradeGuard({
    cg: new CoinGecko({ apiKey: key, fetch: rec.fetch, limiter }),
    jupiter: new Jupiter({ fetch: rec.fetch }),
    rpc: new SolanaRpc({ fetch: c.rpcDown ? async () => new Response('{"jsonrpc":"2.0","error":{"message":"Your IP or provider is blocked from this endpoint"}}', { status: 403 }) : rec.fetch }),
    policy: DEFAULT_POLICY,
    store,
  });
  const recordedAt = new Date().toISOString();
  let quote: any;
  if (c.supplyQuote) {
    // Fetch the quote the "agent" would execute, then let TradeGuard check exactly that quote.
    const j = new Jupiter({ fetch: rec.fetch });
    quote = (await j.quote(c.inputMint!, c.outputMint!, c.amount!, c.slippageBps!)).data;
  }
  const d = c.kind === 'token_risk' ? await guard.tokenRisk(c.mint!) : await guard.checkSwap({ inputMint: c.inputMint!, outputMint: c.outputMint!, amount: c.amount!, slippageBps: c.slippageBps!, quote });
  const file: FixtureFile = { name: c.name, recordedAt, note: `${c.note} → recorded verdict ${d.verdict}`, calls: rec.calls };
  writeFileSync(join(dir, `${c.name}.json`), JSON.stringify(file, null, 1));
  writeFileSync(join(dir, `${c.name}.decision.json`), JSON.stringify(d, null, 1));
  console.log(`${c.name}: ${d.verdict} (${rec.calls.length} calls)`);
  for (const r of d.reasons) console.log('   ', r.slice(0, 160));
}
void WSOL;
void USDC;
