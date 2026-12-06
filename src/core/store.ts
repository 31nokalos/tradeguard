// Decision log. Node uses an append-only JSONL file; the Worker uses KV; tests use memory.
import type { Decision } from './types.js';

export interface DecisionStore {
  append(d: Decision): Promise<void>;
  get(id: string): Promise<Decision | null>;
  recent(limit: number): Promise<Decision[]>;
}

export class MemoryStore implements DecisionStore {
  items: Decision[] = [];
  async append(d: Decision) {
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

export function newDecisionId(now: Date, rand: () => number = Math.random): string {
  const ts = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const r = Math.floor(rand() * 36 ** 4).toString(36).padStart(4, '0');
  return `tg_${ts}_${r}`;
}
