#!/usr/bin/env node
// Streamable HTTP MCP endpoint (/mcp) + JSON API + the decision-log dashboard, in one small Node server.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createGuard, APP_ROOT } from './config.js';
import { handleApi } from '../api.js';

const { guard, cg, logPath, policyPath, hasKey } = createGuard();
const PORT = Number(process.env.PORT || 8801);
const HOST = process.env.HOST || '127.0.0.1';

async function toRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
  return new Request(`http://${req.headers.host ?? `${HOST}:${PORT}`}${req.url}`, { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body });
}

async function send(res: ServerResponse, r: Response) {
  res.statusCode = r.status;
  r.headers.forEach((v, k) => res.setHeader(k, v));
  if (!r.body) return res.end();
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
}

const server = createServer(async (req, res) => {
  try {
    const request = await toRequest(req);
    const url = new URL(request.url);
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = await readFile(join(APP_ROOT, 'web', 'index.html'), 'utf8');
      return send(res, new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
    }
    if (request.method === 'GET' && url.pathname === '/cg-logo.svg') {
      const svg = await readFile(join(APP_ROOT, 'web', 'cg-logo.svg'), 'utf8').catch(() => '');
      return send(res, new Response(svg, { headers: { 'content-type': 'image/svg+xml' } }));
    }
    const r = await handleApi(request, guard, { runtime: 'node', cgStats: () => cg.stats });
    return send(res, r ?? new Response('not found', { status: 404 }));
  } catch (e: any) {
    res.statusCode = 500;
    res.end(String(e?.message ?? e));
  }
});
server.listen(PORT, HOST, () => {
  console.error(`[tradeguard] http://${HOST}:${PORT}  (MCP: /mcp, dashboard: /, API: /api/*)`);
  console.error(`[tradeguard] policy ${policyPath ?? '(defaults)'} · decision log ${logPath}${hasKey ? '' : ' · WARNING: no COINGECKO_API_KEY'}`);
});
