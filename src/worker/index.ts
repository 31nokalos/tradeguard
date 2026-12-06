// Cloudflare Worker: hosted streamable-HTTP MCP endpoint (/mcp), JSON API and the dashboard.
// The CoinGecko key is a Worker secret (CG_DEMO_KEY); the decision log lives in D1.
import { CoinGecko, Jupiter, MemoryCache, SolanaRpc } from '../data/upstream.js';
import { TradeGuard } from '../guard.js';
import { DEFAULT_POLICY } from '../core/policy.js';
import type { Decision } from '../core/types.js';
import { GENESIS, MemoryStore, seal, type DecisionStore } from '../core/store.js';
import type { CacheStore } from '../data/upstream.js';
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
    let prev = this.mem.items.at(-1)?.hash ?? GENESIS;
    try {
      await this.init();
      const last = await this.db.prepare('SELECT json FROM decisions ORDER BY rowid DESC LIMIT 1').first<{ json: string }>();
      if (last) prev = (JSON.parse(last.json) as Decision).hash ?? prev;
    } catch {
      /* fall back to the in-memory chain head */
    }
    await seal(d, prev);
    this.mem.items.push(d);
    if (this.mem.items.length > 500) this.mem.items.shift();
    try {
      await this.init();
      // Plain INSERT: an id collision fails instead of overwriting an earlier decision.
      await this.db.prepare('INSERT INTO decisions (id, created_at, verdict, json) VALUES (?, ?, ?, ?)').bind(d.id, d.createdAt, d.verdict, JSON.stringify(d)).run();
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

const edge = () => (caches as unknown as { default: Cache }).default;

/** CoinGecko/RPC response cache shared across isolates in a colo (Cache API), with an in-isolate layer in front. */
class EdgeCache implements CacheStore {
  constructor(private mem: MemoryCache) {}
  private req(key: string) {
    return new Request(`https://cache.tradeguard.internal/${encodeURIComponent(key).slice(0, 1800)}`);
  }
  async get(key: string) {
    const m = await this.mem.get(key);
    if (m) return m;
    const r = await edge().match(this.req(key));
    if (!r) return undefined;
    const e = (await r.json()) as any;
    if (e.expires < Date.now()) return undefined;
    await this.mem.set(key, e);
    return e;
  }
  async set(key: string, entry: any, ttlMs: number) {
    await this.mem.set(key, entry);
    await edge().put(this.req(key), new Response(JSON.stringify(entry), { headers: { 'cache-control': `max-age=${Math.max(1, Math.ceil(ttlMs / 1000))}` } }));
  }
}

/**
 * Global CoinGecko budget per minute, shared by isolates through the Cache API (no Durable Object needed).
 * The counter is best-effort (read-then-write, per colo), so the cap is set well below the Demo plan's ~30/min.
 */
const CG_BUDGET_PER_MIN = 20;
async function cgBudget(): Promise<boolean> {
  const minute = Math.floor(Date.now() / 60_000);
  const key = new Request(`https://cache.tradeguard.internal/cg-budget/${minute}`);
  const hit = await edge().match(key);
  const used = hit ? Number(await hit.text()) || 0 : 0;
  if (used >= CG_BUDGET_PER_MIN) return false;
  await edge().put(key, new Response(String(used + 1), { headers: { 'cache-control': 'max-age=90' } }));
  return true;
}

// Module scope = per isolate: shared cache and rate limiter across requests.
const cache = new MemoryCache(1000);
const edgeCache = new EdgeCache(cache);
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
    let isCheck = request.method === 'POST' && (url.pathname === '/api/check_swap' || url.pathname === '/api/token_risk');
    if (request.method === 'POST' && url.pathname === '/mcp') {
      // Only tool calls that reach CoinGecko count against the per-IP limit (not initialize / tools/list).
      const body: any = await request.clone().json().catch(() => null);
      const msgs = Array.isArray(body) ? body : [body];
      isCheck = msgs.some((m) => m?.method === 'tools/call' && ['check_swap', 'token_risk'].includes(m?.params?.name));
    }
    // A check costs up to ~5 CoinGecko calls: 6 checks/min per IP, plus the global CoinGecko budget above.
    if (isCheck && limited(request.headers.get('cf-connecting-ip') ?? 'anon', 6)) {
      return new Response(JSON.stringify({ error: 'rate limited: 6 checks/min per IP on the public demo; run TradeGuard locally for more' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '30' } });
    }
    cg ??= new CoinGecko({ apiKey: env.CG_DEMO_KEY, cache: edgeCache, budget: cgBudget });
    const guard = new TradeGuard({
      cg,
      jupiter: new Jupiter(),
      rpc: new SolanaRpc({ rpcUrls: env.SOLANA_RPC_URL?.split(','), cache }),
      policy: DEFAULT_POLICY,
      store: new D1Store(env.DB, memLog),
    });
    const r = await handleApi(request, guard, { runtime: 'worker', cgStats: () => cg!.stats, redactNotes: true });
    if (r) return r;
    return env.ASSETS.fetch(request);
  },
};
