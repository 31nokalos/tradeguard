import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/mcp.js';
import { handleApi } from '../../src/api.js';
import { replayGuard } from '../helpers.js';
import { SOL, STRK, USDC } from '../cases.js';

async function connect(fx: string) {
  const { guard, store } = replayGuard(fx);
  const server = createMcpServer(guard);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
  return { client, guard, store };
}
const text = (r: any) => r.content[0].text as string;

describe('MCP tools', () => {
  it('lists the tools', async () => {
    const { client } = await connect('sol_usdc');
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(['check_swap', 'explain_decision', 'get_policy', 'recent_decisions', 'token_risk']);
  });

  it('check_swap → explain_decision round trip', async () => {
    const { client } = await connect('usdc_strk_mint_authority');
    const r = await client.callTool({ name: 'check_swap', arguments: { inputMint: USDC, outputMint: STRK, amount: '100000000', slippageBps: 100 } });
    expect(text(r)).toMatch(/^BLOCK: USDC → STRK/);
    const body = JSON.parse(text(r).slice(text(r).indexOf('\n') + 1));
    expect(body.verdict).toBe('BLOCK');
    expect(body.attribution).toContain('CoinGecko');
    const e = await client.callTool({ name: 'explain_decision', arguments: { id: body.id } });
    expect(text(e)).toContain('Mint authority (STRK)');
  });

  it('accepts a numeric amount and reports bad input as a tool error', async () => {
    const { client } = await connect('sol_usdc');
    const ok = await client.callTool({ name: 'check_swap', arguments: { inputMint: SOL, outputMint: USDC, amount: 1000000000, slippageBps: 50 } });
    expect(text(ok)).toMatch(/^ALLOW/);
    const bad = await client.callTool({ name: 'explain_decision', arguments: { id: 'tg_nope' } });
    expect(bad.isError).toBe(true);
  });

  it('get_policy is read-only and recent_decisions reads the log', async () => {
    const { client } = await connect('sol_usdc');
    await client.callTool({ name: 'check_swap', arguments: { inputMint: SOL, outputMint: USDC, amount: '1000000000', slippageBps: 50 } });
    const p = await client.callTool({ name: 'get_policy', arguments: {} });
    expect(text(p)).toContain('maxDeviationBps');
    const r = await client.callTool({ name: 'recent_decisions', arguments: { limit: 5 } });
    expect(text(r)).toContain('SOL → USDC');
  });
});

describe('HTTP API (shared by Node server and Worker)', () => {
  it('serves streamable HTTP MCP statelessly and the decision log', async () => {
    const { guard } = replayGuard('sol_usdc');
    const post = (body: unknown) =>
      handleApi(new Request('http://x/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) }), guard, { runtime: 'node' });
    const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    expect(init!.status).toBe(200);
    expect((await init!.json()).result.serverInfo.name).toBe('tradeguard');
    const call = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'check_swap', arguments: { inputMint: SOL, outputMint: USDC, amount: '1000000000', slippageBps: 50 } } });
    const res = await call!.json();
    expect(res.result.content[0].text).toMatch(/^ALLOW/);
    const list = await handleApi(new Request('http://x/api/decisions'), guard, { runtime: 'node' });
    const items = await list!.json();
    expect(items[0].verdict).toBe('ALLOW');
    const ex = await handleApi(new Request(`http://x/api/decisions/${items[0].id}/explain`), guard, { runtime: 'node' });
    expect(await ex!.text()).toContain('Sources');
    expect((await handleApi(new Request('http://x/other'), guard, { runtime: 'node' }))).toBeNull();
  });
});
