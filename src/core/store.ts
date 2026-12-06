// Decision log. Node uses an append-only, hash-chained JSONL file; the Worker uses D1; tests use memory.
import type { Decision } from './types.js';
import { canonicalJson, sha256Hex } from './hash.js';

export interface DecisionStore {
  append(d: Decision): Promise<void>;
  get(id: string): Promise<Decision | null>;
  recent(limit: number): Promise<Decision[]>;
}

export const GENESIS = '0'.repeat(64);

/** Link a decision to the previous record: hash = sha256(canonical JSON of the decision incl. prevHash, excl. hash). */
export async function seal(d: Decision, prevHash: string): Promise<Decision> {
  d.prevHash = prevHash;
  delete d.hash;
  d.hash = await sha256Hex(canonicalJson(d));
  return d;
}

/** Verify a log in append order. Returns the index of the first record that does not match, or -1. */
export async function verifyChain(log: Decision[]): Promise<number> {
  let prev = GENESIS;
  for (let i = 0; i < log.length; i++) {
    const { hash, ...rest } = log[i];
    if (rest.prevHash !== prev || hash !== (await sha256Hex(canonicalJson(rest)))) return i;
    prev = hash!;
  }
  return -1;
}

export class MemoryStore implements DecisionStore {
  items: Decision[] = [];
  async append(d: Decision) {
    await seal(d, this.items.at(-1)?.hash ?? GENESIS);
    this.items.push(d);
    if (this.items.length > 500) this.items.shift();
  }
  async get(id: string) {
    return this.items.find((d) => d.id === id) ?? null;
  }
  async recent(limit: number) {
    return this.items.slice(-limit).reverse();
  }
}

/** tg_<UTC yyyymmddHHMMSS>_<10 random base32 chars> (≈ 50 bits, so ids do not collide). */
export function newDecisionId(now: Date): string {
  const ts = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(10));
  const r = [...bytes].map((b) => 'abcdefghijklmnopqrstuvwxyz234567'[b & 31]).join('');
  return `tg_${ts}_${r}`;
}
