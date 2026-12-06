// Upstream clients: CoinGecko (cached, deduped, rate-limited), Jupiter quote API, Solana JSON-RPC.
// Every call returns the response together with a SourceRef so the decision can cite it.
import type { JupiterQuote, MintState, SourceRef } from '../core/types.js';

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface Upstream<T> {
  data: T;
  source: Omit<SourceRef, 'id'>;
}

export class UpstreamError extends Error {
  constructor(message: string, public source: Omit<SourceRef, 'id'>) {
    super(message);
  }
}

interface CacheEntry {
  expires: number;
  fetchedAt: string;
  status: number;
  json: any;
}

/** Tiny pluggable cache: in-memory by default; the Worker can pass a Cache-API-backed one. */
export interface CacheStore {
  get(key: string): Promise<CacheEntry | undefined>;
  set(key: string, entry: CacheEntry, ttlMs: number): Promise<void>;
}

export class MemoryCache implements CacheStore {
  private m = new Map<string, CacheEntry>();
  constructor(private max = 2000) {}
  async get(key: string) {
    const e = this.m.get(key);
    if (!e) return undefined;
    if (e.expires < Date.now()) {
      this.m.delete(key);
      return undefined;
    }
    return e;
  }
  async set(key: string, entry: CacheEntry) {
    if (this.m.size >= this.max) this.m.delete(this.m.keys().next().value as string);
    this.m.set(key, entry);
  }
}

/** Token bucket: `capacity` burst, then `perMinute` sustained. Shared by all CoinGecko calls of a process. */
export class RateLimiter {
  private tokens: number;
  private last = Date.now();
  private queue: Promise<void> = Promise.resolve();
  constructor(private capacity: number, private perMinute: number, private sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))) {
    this.tokens = capacity;
  }
  take(): Promise<void> {
    const run = async () => {
      for (;;) {
        const now = Date.now();
        this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 60_000) * this.perMinute);
        this.last = now;
        if (this.tokens >= 1) {
          this.tokens -= 1;
          return;
        }
        await this.sleep(Math.ceil(((1 - this.tokens) / this.perMinute) * 60_000));
      }
    };
    const p = this.queue.then(run);
    this.queue = p.catch(() => undefined);
    return p;
  }
}

export interface CoinGeckoOptions {
  apiKey?: string;
  plan?: 'demo' | 'pro';
  fetch?: FetchFn;
  cache?: CacheStore;
  limiter?: RateLimiter;
  now?: () => Date;
  /** Called before every network call (cache misses only). Return false to refuse: a global budget shared
   *  by several processes / isolates (the Worker keeps a per-minute counter in the Cache API). */
  budget?: () => Promise<boolean>;
}

export const CG_DEMO_BASE = 'https://api.coingecko.com/api/v3';
export const CG_PRO_BASE = 'https://pro-api.coingecko.com/api/v3';

export class CoinGecko {
  readonly base: string;
  private fetch: FetchFn;
  private cache: CacheStore;
  private limiter: RateLimiter;
  private inflight = new Map<string, Promise<Upstream<any>>>();
  private now: () => Date;
  stats = { calls: 0, cacheHits: 0, rateLimited: 0 };
  constructor(private opts: CoinGeckoOptions = {}) {
    this.base = opts.plan === 'pro' ? CG_PRO_BASE : CG_DEMO_BASE;
    this.fetch = opts.fetch ?? ((u, i) => fetch(u, i));
    this.cache = opts.cache ?? new MemoryCache();
    // Demo plan: ~30 calls/min. Stay under it with a burst of 6 and 26/min sustained.
    this.limiter = opts.limiter ?? (opts.plan === 'pro' ? new RateLimiter(50, 400) : new RateLimiter(6, 26));
    this.now = opts.now ?? (() => new Date());
  }

  /** GET a CoinGecko path (with query) with cache + in-flight dedupe. */
  async get<T = any>(path: string, ttlMs: number): Promise<Upstream<T>> {
    const url = this.base + path;
    const hit = await this.cache.get(url);
    if (hit) {
      this.stats.cacheHits++;
      return { data: hit.json, source: { provider: 'coingecko', endpoint: `GET ${url}`, fetchedAt: hit.fetchedAt, cached: true, status: hit.status } };
    }
    const running = this.inflight.get(url);
    if (running) return running;
    const p = this.load<T>(url, ttlMs).finally(() => this.inflight.delete(url));
    this.inflight.set(url, p);
    return p;
  }

  private async load<T>(url: string, ttlMs: number): Promise<Upstream<T>> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.opts.apiKey) headers[this.opts.plan === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = this.opts.apiKey;
    let lastStatus: number | 'error' = 'error';
    let lastErr = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.limiter.take();
      if (this.opts.budget && !(await this.opts.budget())) {
        this.stats.rateLimited++;
        throw new UpstreamError('CoinGecko call budget for this minute is used up', {
          provider: 'coingecko', endpoint: `GET ${url}`, fetchedAt: this.now().toISOString(), cached: false, status: 'error', error: 'global per-minute CoinGecko budget exhausted (try again in a minute)',
        });
      }
      this.stats.calls++;
      let res: Response;
      try {
        res = await this.fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
      } catch (e: any) {
        lastErr = String(e?.message ?? e);
        continue;
      }
      lastStatus = res.status;
      const fetchedAt = this.now().toISOString();
      if (res.status === 429) {
        this.stats.rateLimited++;
        const ra = Number(res.headers.get('retry-after'));
        await new Promise((r) => setTimeout(r, Math.min(30, Number.isFinite(ra) && ra > 0 ? ra : 5 * (attempt + 1)) * 1000));
        continue;
      }
      const text = await res.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {
        lastErr = `non-JSON response (${res.status})`;
      }
      const source = { provider: 'coingecko' as const, endpoint: `GET ${url}`, fetchedAt, cached: false, status: res.status };
      if (res.status === 404) {
        // "not found" is a fact (token unknown to CoinGecko) — cache briefly and return null data.
        await this.cache.set(url, { expires: Date.now() + 60_000, fetchedAt, status: 404, json: null }, 60_000);
        return { data: null as T, source };
      }
      if (!res.ok || json == null) {
        lastErr = json?.status?.error_message ?? json?.error ?? (lastErr || `HTTP ${res.status}`);
        if (res.status >= 500) continue;
        throw new UpstreamError(`CoinGecko ${res.status}: ${lastErr}`, { ...source, status: res.status, error: lastErr });
      }
      await this.cache.set(url, { expires: Date.now() + ttlMs, fetchedAt, status: res.status, json }, ttlMs);
      return { data: json as T, source };
    }
    throw new UpstreamError(`CoinGecko unavailable: ${lastErr || lastStatus}`, {
      provider: 'coingecko',
      endpoint: `GET ${url}`,
      fetchedAt: this.now().toISOString(),
      cached: false,
      status: lastStatus,
      error: lastErr || String(lastStatus),
    });
  }

  /** On-chain USD price, 24h volume, market cap and total reserve for up to 30 mints in one call. */
  tokenPrices(mints: string[]) {
    const list = [...new Set(mints)].sort().join(',');
    return this.get(
      `/onchain/simple/networks/solana/token_price/${list}?include_market_cap=true&include_24hr_vol=true&include_total_reserve_in_usd=true`,
      30_000,
    );
  }
  /** Top pools of a token (CoinGecko's default sort mixes volume and liquidity). */
  tokenPools(mint: string) {
    return this.get(`/onchain/networks/solana/tokens/${mint}/pools?include=base_token,quote_token`, 120_000);
  }
  /** Token info: mint/freeze authority, honeypot flag, GT score, holder distribution. */
  tokenInfo(mint: string) {
    return this.get(`/onchain/networks/solana/tokens/${mint}/info`, 3_600_000);
  }
  trendingPools() {
    return this.get(`/onchain/networks/solana/trending_pools?include=base_token,quote_token`, 300_000);
  }
  newPools() {
    return this.get(`/onchain/networks/solana/new_pools?include=base_token,quote_token`, 120_000);
  }
}

// ---------------------------------------------------------------------------------------------

export interface JupiterOptions {
  fetch?: FetchFn;
  apiKey?: string;
  now?: () => Date;
}

/** Jupiter Swap API v1 quote. The keyless lite endpoint first, then api.jup.ag (with a key if given). */
export class Jupiter {
  private fetch: FetchFn;
  private now: () => Date;
  constructor(private opts: JupiterOptions = {}) {
    this.fetch = opts.fetch ?? ((u, i) => fetch(u, i));
    this.now = opts.now ?? (() => new Date());
  }
  /**
   * Fallback mint state from Jupiter's token API (mint/freeze authority, decimals, token program) for
   * runtimes where public Solana RPC is blocked. It does not expose Token-2022 extensions.
   */
  async tokens(mints: string[]): Promise<Upstream<Record<string, MintState | null>>> {
    const url = `https://lite-api.jup.ag/tokens/v2/search?query=${mints.join(',')}`;
    const res = await this.fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(12_000) });
    const fetchedAt = this.now().toISOString();
    const source = { provider: 'jupiter' as const, endpoint: `GET ${url}`, fetchedAt, cached: false, status: res.status };
    const json: any = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(json)) throw new UpstreamError(`Jupiter tokens API ${res.status}`, { ...source, error: `HTTP ${res.status}` });
    const out: Record<string, MintState | null> = {};
    for (const m of mints) {
      const t = json.find((x: any) => x.id === m);
      out[m] = t
        ? {
            mint: m,
            program: t.tokenProgram === 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' ? 'spl-token-2022' : t.tokenProgram === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' ? 'spl-token' : 'other',
            decimals: t.decimals,
            supply: '',
            // A field missing from Jupiter's JSON is unknown, not revoked.
            mintAuthority: 'mintAuthority' in t ? (t.mintAuthority ?? null) : undefined,
            freezeAuthority: 'freezeAuthority' in t ? (t.freezeAuthority ?? null) : undefined,
            source: 'jupiter',
            extensions: {},
            extensionsKnown: false,
          }
        : null;
    }
    return { data: out, source };
  }

  async quote(inputMint: string, outputMint: string, amount: string, slippageBps: number): Promise<Upstream<JupiterQuote | null>> {
    const qs = `inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=${slippageBps}&restrictIntermediateTokens=true`;
    const bases = ['https://lite-api.jup.ag/swap/v1/quote', 'https://api.jup.ag/swap/v1/quote'];
    let last: Omit<SourceRef, 'id'> | null = null;
    for (const base of bases) {
      const url = `${base}?${qs}`;
      const headers: Record<string, string> = { accept: 'application/json' };
      if (this.opts.apiKey && base.includes('api.jup.ag/')) headers['x-api-key'] = this.opts.apiKey;
      try {
        const res = await this.fetch(url, { headers, signal: AbortSignal.timeout(12_000) });
        const fetchedAt = this.now().toISOString();
        const json: any = await res.json().catch(() => null);
        const source = { provider: 'jupiter' as const, endpoint: `GET ${url}`, fetchedAt, cached: false, status: res.status };
        if (res.ok && json?.outAmount) return { data: json as JupiterQuote, source };
        // 400 with "no route" style errors is an answer (no route), not an outage.
        if (res.status === 400 || res.status === 404) return { data: null, source: { ...source, error: json?.error ?? json?.errorCode ?? 'no route' } };
        last = { ...source, error: json?.error ?? `HTTP ${res.status}` };
      } catch (e: any) {
        last = { provider: 'jupiter', endpoint: `GET ${url}`, fetchedAt: this.now().toISOString(), cached: false, status: 'error', error: String(e?.message ?? e) };
      }
    }
    throw new UpstreamError(`Jupiter quote unavailable: ${last?.error}`, last!);
  }
}

// ---------------------------------------------------------------------------------------------

export interface SolanaOptions {
  rpcUrls?: string[];
  fetch?: FetchFn;
  cache?: CacheStore;
  now?: () => Date;
}

export const DEFAULT_RPCS = ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'];

export class SolanaRpc {
  private fetch: FetchFn;
  private urls: string[];
  private cache: CacheStore;
  private now: () => Date;
  constructor(opts: SolanaOptions = {}) {
    this.fetch = opts.fetch ?? ((u, i) => fetch(u, i));
    this.urls = opts.rpcUrls?.length ? opts.rpcUrls : DEFAULT_RPCS;
    this.cache = opts.cache ?? new MemoryCache();
    this.now = opts.now ?? (() => new Date());
  }

  async call<T>(method: string, params: unknown[], ttlMs = 0): Promise<Upstream<T>> {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const key = `rpc:${body}`;
    if (ttlMs > 0) {
      const hit = await this.cache.get(key);
      if (hit) return { data: hit.json, source: { provider: 'solana-rpc', endpoint: `RPC ${method} ${JSON.stringify(params[0])}`, fetchedAt: hit.fetchedAt, cached: true, status: 200 } };
    }
    let lastErr = '';
    for (const url of this.urls) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await this.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(12_000) });
          const json: any = await res.json().catch(() => null);
          if (res.ok && json && 'result' in json) {
            const fetchedAt = this.now().toISOString();
            if (ttlMs > 0) await this.cache.set(key, { expires: Date.now() + ttlMs, fetchedAt, status: 200, json: json.result }, ttlMs);
            return { data: json.result as T, source: { provider: 'solana-rpc', endpoint: `RPC ${method} ${JSON.stringify(params[0])} @ ${new URL(url).host}`, fetchedAt, cached: false, status: 200 } };
          }
          lastErr = json?.error?.message ?? `HTTP ${res.status}`;
          if (res.status !== 429 && res.status < 500) break;
        } catch (e: any) {
          lastErr = String(e?.message ?? e);
        }
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
    throw new UpstreamError(`Solana RPC ${method} failed: ${lastErr}`, {
      provider: 'solana-rpc',
      endpoint: `RPC ${method}`,
      fetchedAt: this.now().toISOString(),
      cached: false,
      status: 'error',
      error: lastErr,
    });
  }

  /** Parsed mint accounts (SPL Token and Token-2022) for up to 10 mints. */
  async mints(mints: string[]): Promise<Upstream<Record<string, MintState | null>>> {
    const r = await this.call<any>('getMultipleAccounts', [mints, { encoding: 'jsonParsed', commitment: 'confirmed' }], 30_000);
    const out: Record<string, MintState | null> = {};
    mints.forEach((m, i) => (out[m] = parseMintAccount(m, r.data?.value?.[i])));
    return { data: out, source: r.source };
  }

  slot() {
    return this.call<number>('getSlot', [{ commitment: 'confirmed' }]);
  }
}

export function parseMintAccount(mint: string, acc: any): MintState | null {
  const parsed = acc?.data?.parsed;
  if (!parsed || parsed.type !== 'mint') return null;
  const info = parsed.info ?? {};
  const extensions: Record<string, any> = {};
  for (const e of info.extensions ?? []) extensions[e.extension] = e.state ?? true;
  return {
    mint,
    program: acc.data.program === 'spl-token-2022' ? 'spl-token-2022' : acc.data.program === 'spl-token' ? 'spl-token' : 'other',
    decimals: info.decimals,
    supply: info.supply,
    mintAuthority: info.mintAuthority ?? null,
    freezeAuthority: info.freezeAuthority ?? null,
    extensions,
    extensionsKnown: true,
    source: 'rpc',
  };
}
