// Record / replay upstream HTTP traffic so tests run on real mainnet responses without network or keys.
import type { FetchFn } from './upstream.js';

export interface Recorded {
  method: string;
  url: string;
  body?: string;
  status: number;
  headers: Record<string, string>;
  text: string;
}

export interface FixtureFile {
  name: string;
  recordedAt: string;
  note?: string;
  calls: Recorded[];
}

const keyOf = (method: string, url: string, body?: string) => `${method} ${url}${body ? ' ' + body : ''}`;

/** Wraps fetch and keeps every response. Request headers (where the API key lives) are never stored. */
export function recordingFetch(inner: FetchFn = (u, i) => fetch(u, i)) {
  const calls: Recorded[] = [];
  const f: FetchFn = async (url, init) => {
    const res = await inner(url, init);
    const text = await res.text();
    const headers: Record<string, string> = {};
    for (const h of ['content-type', 'retry-after']) {
      const v = res.headers.get(h);
      if (v) headers[h] = v;
    }
    calls.push({ method: init?.method ?? 'GET', url, body: typeof init?.body === 'string' ? init.body : undefined, status: res.status, headers, text });
    return new Response(text, { status: res.status, headers });
  };
  return { fetch: f, calls };
}

/** Serves recorded responses; unknown requests fail loudly so tests never silently hit the network. */
export function replayFetch(calls: Recorded[]): FetchFn {
  const map = new Map<string, Recorded>();
  for (const c of calls) map.set(keyOf(c.method, c.url, c.body), c);
  return async (url, init) => {
    const k = keyOf(init?.method ?? 'GET', url, typeof init?.body === 'string' ? init.body : undefined);
    const c = map.get(k);
    if (!c) throw new Error(`no recorded response for ${k.slice(0, 300)}`);
    return new Response(c.text, { status: c.status, headers: c.headers });
  };
}
