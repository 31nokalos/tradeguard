import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Decision } from '../core/types.js';
import { GENESIS, seal, type DecisionStore } from '../core/store.js';

/**
 * Append-only JSONL decision log: one decision per line, never rewritten. Each record carries `prevHash` and `hash`
 * (SHA-256 chain), so edits or deletions of earlier lines are detectable with `npm run verify-log`.
 * This makes tampering evident to someone who kept a later hash; it is not a defense against an attacker who
 * rewrites the whole file.
 */
export class JsonlStore implements DecisionStore {
  private lastHash: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly path: string) {}
  append(d: Decision) {
    const run = async () => {
      if (this.lastHash == null) this.lastHash = (await this.all()).at(-1)?.hash ?? GENESIS;
      await seal(d, this.lastHash);
      await mkdir(dirname(this.path), { recursive: true });
      await appendFile(this.path, JSON.stringify(d) + '\n', 'utf8');
      this.lastHash = d.hash!;
    };
    const p = this.queue.then(run);
    this.queue = p.catch(() => undefined);
    return p;
  }
  async all(): Promise<Decision[]> {
    let text = '';
    try {
      text = await readFile(this.path, 'utf8');
    } catch {
      return [];
    }
    const out: Decision[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        /* skip a torn line */
      }
    }
    return out;
  }
  async get(id: string) {
    return (await this.all()).find((d) => d.id === id) ?? null;
  }
  async recent(limit: number) {
    return (await this.all()).slice(-limit).reverse();
  }
}
