// End-to-end: start the real MCP servers (stdio and streamable HTTP) and call check_swap on LIVE mainnet data.
// Needs COINGECKO_API_KEY (env or .env) and network. Run: npm run test:e2e
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HKR, SOL, STRK, USDC } from '../cases.js';

const root = resolve(import.meta.dirname, '../..');
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));
const hasKey = !!(process.env.COINGECKO_API_KEY || process.env.CG_DEMO_KEY);
const logDir = mkdtempSync(join(tmpdir(), 'tradeguard-e2e-'));
const LOG = join(logDir, 'decisions.jsonl');
const env = { ...process.env, TRADEGUARD_LOG: LOG } as Record<string, string>;

const parse = (r: any) => {
  const t: string = r.content[0].text;
  return { headline: t.slice(0, t.indexOf('\n')), body: JSON.parse(t.slice(t.indexOf('\n') + 1)) };
};
const num = (s: string | undefined) => (s == null ? NaN : Number(String(s).split(' ')[0]));

describe.skipIf(!hasKey)('live MCP end-to-end (stdio)', () => {
  let client: Client;
  beforeAll(async () => {
    client = new Client({ name: 'e2e', version: '0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'dist/src/node/stdio.js')], env, stderr: 'ignore' }));
  });
  afterAll(async () => client?.close());

  it('1 SOL → USDC (liquid) → ALLOW', async () => {
    const { headline, body } = parse(await client.callTool({ name: 'check_swap', arguments: { inputMint: SOL, outputMint: USDC, amount: '1000000000', slippageBps: 50 } }));
    console.log(headline, JSON.stringify(body.numbers));
    expect(body.verdict).toBe('ALLOW');
    expect(Math.abs(num(body.numbers.deviation_bps))).toBeLessThan(100);
    expect(body.sources.some((s: any) => s.endpoint.includes('api.coingecko.com/api/v3/onchain'))).toBe(true);
  }, 90_000);

  it('50 SOL → HKR (thin long-tail pool, high impact) → WARN or BLOCK', async () => {
    const { headline, body } = parse(await client.callTool({ name: 'check_swap', arguments: { inputMint: SOL, outputMint: HKR, amount: '50000000000', slippageBps: 100 } }));
    console.log(headline, JSON.stringify(body.numbers));
    expect(['WARN', 'BLOCK']).toContain(body.verdict);
    const impact = body.checks.find((c: any) => c.id === 'price_impact');
    const liq = body.checks.find((c: any) => c.id === 'out.liquidity');
    // the reason must be grounded in impact or liquidity, not a missing-data fallback
    expect(['warn', 'block']).toContain(impact?.status ?? liq?.status);
  }, 90_000);

  it('100 USDC → STRK (mint authority live on-chain) → BLOCK', async () => {
    const { headline, body } = parse(await client.callTool({ name: 'check_swap', arguments: { inputMint: USDC, outputMint: STRK, amount: '100000000', slippageBps: 100 } }));
    console.log(headline, JSON.stringify(body.numbers));
    expect(body.verdict).toBe('BLOCK');
    const ma = body.checks.find((c: any) => c.id === 'out.mint_authority');
    expect(ma.status).toBe('block');
    expect(typeof ma.value).toBe('string');
    const ex = await client.callTool({ name: 'explain_decision', arguments: { id: body.id } });
    expect((ex as any).content[0].text).toContain('getMultipleAccounts');
  }, 90_000);

  it('wrote every decision to the JSONL log', () => {
    const lines = readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((d) => d.verdict).slice(0, 3)).toEqual(['ALLOW', expect.stringMatching(/WARN|BLOCK/), 'BLOCK']);
  });
});

describe.skipIf(!hasKey)('live MCP end-to-end (streamable HTTP)', () => {
  let proc: ChildProcess;
  const PORT = 8803;
  beforeAll(async () => {
    proc = spawn(process.execPath, [join(root, 'dist/src/node/http.js')], { env: { ...env, PORT: String(PORT) }, stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('http server did not start');
  });
  afterAll(() => proc?.kill());

  it('token_risk(STRK) over HTTP → BLOCK, and the dashboard API shows it', async () => {
    const client = new Client({ name: 'e2e-http', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`)));
    const { body } = parse(await client.callTool({ name: 'token_risk', arguments: { mint: STRK } }));
    expect(body.verdict).toBe('BLOCK');
    await client.close();
    const list = await (await fetch(`http://127.0.0.1:${PORT}/api/decisions?limit=1`)).json();
    expect(list[0].id).toBe(body.id);
    const html = await (await fetch(`http://127.0.0.1:${PORT}/`)).text();
    expect(html).toContain('CoinGecko');
  }, 90_000);
});
