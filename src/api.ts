// Request handling shared by the Node HTTP server and the Cloudflare Worker.
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createMcpServer, compactDecision } from './mcp.js';
import { policyHash } from './core/policy.js';
import { explainDecision } from './core/explain.js';
import { VERSION, type TradeGuard } from './guard.js';

const json = (x: unknown, status = 200) =>
  new Response(JSON.stringify(x, null, 1), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' } });

export interface ApiOptions {
  runtime: 'node' | 'worker';
  cgStats?: () => unknown;
}

/** Returns a Response for /mcp and /api/* paths, or null if the path is not handled here. */
export async function handleApi(request: Request, guard: TradeGuard, opts: ApiOptions): Promise<Response | null> {
  const url = new URL(request.url);
  const p = url.pathname;

  if (p === '/mcp') {
    if (request.method === 'OPTIONS') return cors();
    if (request.method !== 'POST') return json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: this is a stateless MCP endpoint, use POST.' }, id: null }, 405);
    // Stateless streamable HTTP: a fresh server + transport per request, JSON responses (no SSE needed).
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = createMcpServer(guard);
    await server.connect(transport);
    const r = await transport.handleRequest(request);
    const h = new Headers(r.headers);
    h.set('access-control-allow-origin', '*');
    return new Response(r.body, { status: r.status, headers: h });
  }
  if (!p.startsWith('/api/')) return null;
  if (request.method === 'OPTIONS') return cors();

  if (p === '/api/health') return json({ ok: true, version: VERSION, runtime: opts.runtime, coingecko: opts.cgStats?.() ?? null });
  if (p === '/api/policy') return json({ hash: policyHash(guard.policy), policy: guard.policy });
  if (p === '/api/decisions') {
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 50)));
    return json(await guard.store.recent(limit));
  }
  const m = p.match(/^\/api\/decisions\/(tg_\w+)(\/explain)?$/);
  if (m) {
    const d = await guard.store.get(m[1]);
    if (!d) return json({ error: 'not found' }, 404);
    return m[2] ? new Response(explainDecision(d), { headers: { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' } }) : json(d);
  }
  if (p === '/api/check_swap' && request.method === 'POST') {
    try {
      const b: any = await request.json();
      const d = await guard.checkSwap({ inputMint: b.inputMint, outputMint: b.outputMint, amount: String(b.amount), slippageBps: Number(b.slippageBps ?? 50), quote: b.quote, agentNote: b.agentNote });
      return json(compactDecision(d));
    } catch (e: any) {
      return json({ error: String(e?.message ?? e) }, 400);
    }
  }
  if (p === '/api/token_risk' && request.method === 'POST') {
    try {
      const b: any = await request.json();
      return json(compactDecision(await guard.tokenRisk(String(b.mint))));
    } catch (e: any) {
      return json({ error: String(e?.message ?? e) }, 400);
    }
  }
  return json({ error: 'not found' }, 404);
}

function cors() {
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type, mcp-session-id, mcp-protocol-version, accept',
    },
  });
}
