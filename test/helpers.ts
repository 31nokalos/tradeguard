import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CoinGecko, Jupiter, SolanaRpc, RateLimiter } from '../src/data/upstream.js';
import { replayFetch, type FixtureFile } from '../src/data/recorder.js';
import { TradeGuard } from '../src/guard.js';
import { DEFAULT_POLICY, parsePolicy, type PolicyInput } from '../src/core/policy.js';
import { MemoryStore } from '../src/core/store.js';
import type { FetchFn } from '../src/data/upstream.js';

export const fixture = (name: string): FixtureFile => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', `${name}.json`), 'utf8'));
export const recordedDecision = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', `${name}.decision.json`), 'utf8'));

/** A TradeGuard wired to recorded mainnet responses, with the clock frozen at recording time. */
export function replayGuard(name: string, policy?: PolicyInput, wrap?: (f: FetchFn) => FetchFn) {
  const fx = fixture(name);
  let f = replayFetch(fx.calls);
  if (wrap) f = wrap(f);
  const now = () => new Date(fx.recordedAt);
  const store = new MemoryStore();
  const guard = new TradeGuard({
    cg: new CoinGecko({ apiKey: 'test', fetch: f, limiter: new RateLimiter(1000, 100000), now }),
    jupiter: new Jupiter({ fetch: f, now }),
    rpc: new SolanaRpc({ fetch: f, now }),
    policy: policy ? parsePolicy(policy) : DEFAULT_POLICY,
    store,
    now,
  });
  return { guard, store, fx };
}

/** The Jupiter quote recorded in a fixture (for the "agent supplies its own quote" case). */
export function recordedQuote(name: string) {
  const c = fixture(name).calls.find((x) => x.url.includes('jup.ag'));
  return JSON.parse(c!.text);
}
