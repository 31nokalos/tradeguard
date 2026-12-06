import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Decision } from '../core/types.js';
import type { DecisionStore } from '../core/store.js';

/** Append-only JSONL decision log: one decision per line, never rewritten, easy to grep and audit. */
export class JsonlStore implements DecisionStore {
  constructor(readonly path: string) {}
  async append(d: Decision) {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, JSON.stringify(d) + '\n', 'utf8');
  }
  private async all(): Promise<Decision[]> {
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
