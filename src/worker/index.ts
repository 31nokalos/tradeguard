// Cloudflare Worker: hosted streamable-HTTP MCP endpoint (/mcp), JSON API and the dashboard.
// The CoinGecko key is a Worker secret (CG_DEMO_KEY); the decision log lives in D1.
import { CoinGecko, Jupiter, MemoryCache, SolanaRpc } from '../data/upstream.js';
import { TradeGuard } from '../guard.js';
import { DEFAULT_POLICY } from '../core/policy.js';
import type { Decision } from '../core/types.js';
import { MemoryStore, type DecisionStore } from '../core/store.js';
import { handleApi } from '../api.js';

interface Env {
  CG_DEMO_KEY?: string;
  SOLANA_RPC_URL?: string;
  DB: D1Database;
  ASSETS: Fetcher;
}

/** D1-backed log with an in-isolate fallback, so a D1 outage or quota limit never breaks a check. */
class D1Store implements DecisionStore {
  private ready: Promise<unknown> | null = null;
  constructor(private db: D1Database, private mem: MemoryStore) {}
  private init() {
    this.ready ??= this.db
      .prepare('CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, verdict TEXT NOT NULL, json TEXT NOT NULL)')
      .run()
      .catch((e) => {
        this.ready = null;
        throw e;
      });
    return this.ready;
  }
  async append(d: Decision) {
    await this.mem.append(d);
    try {
      await this.init();
      await this.db.prepare('INSERT OR REPLACE INTO decisions (id, created_at, verdict, json) VALUES (?, ?, ?, ?)').bind(d.id, d.createdAt, d.verdict, JSON.stringify(d)).run();
    } catch (e) {
      console.error('D1 write failed, decision kept in memory only', d.id, String(e));
    }
  }
  async get(id: string) {
    try {
      await this.init();
      const r = await this.db.prepare('SELECT json FROM decisions WHERE id = ?').bind(id).first<{ json: string }>();
      if (r) return JSON.parse(r.json) as Decision;
    } catch (e) {
      console.error('D1 read failed', String(e));
    }
    return this.mem.get(id);
  }
  async recent(limit: number) {
    let rows: Decision[] = [];
    try {
      await this.init();
      const r = await this.db.prepare('SELECT json FROM decisions ORDER BY created_at DESC LIMIT ?').bind(limit).all<{ json: string }>();
      rows = (r.results ?? []).map((x) => JSON.parse(x.json) as Decision);
    } catch (e) {
      console.error('D1 read failed', String(e));
    }
    const seen = new Set(rows.map((d) => d.id));
    const extra = (await this.mem.recent(limit)).filter((d) => !seen.has(d.id));
    return [...rows, ...extra].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  }
}

// Module scope = per isolate: shared cache and rate limiter across requests.
const cache = new MemoryCache(1000);
const memLog = new MemoryStore();
let cg: CoinGecko | null = null;
const hits = new Map<string, number[]>();

function limited(ip: string, perMinute: number): boolean {
  const now = Date.now();
  const arr = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > perMinute;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const isCheck = request.method === 'POST' && (url.pathname === '/mcp' || url.pathname === '/api/check_swap' || url.pathname === '/api/token_risk');
    if (isCheck && limited(request.headers.get('cf-connecting-ip') ?? 'anon', 20)) {
      return new Response(JSON.stringify({ error: 'rate limited: 20 requests/min per IP on the public demo; run TradeGuard locally for more' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '30' } });
    }
    cg ??= new CoinGecko({ apiKey: env.CG_DEMO_KEY, cache });
    const guard = new TradeGuard({
      cg,
      jupiter: new Jupiter(),
      rpc: new SolanaRpc({ rpcUrls: env.SOLANA_RPC_URL?.split(','), cache }),
      policy: DEFAULT_POLICY,
      store: new D1Store(env.DB, memLog),
    });
    const r = await handleApi(request, guard, { runtime: 'worker', cgStats: () => cg!.stats });
    if (r) return r;
    return env.ASSETS.fetch(request);
  },
};
