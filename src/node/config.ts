// Node runtime wiring: env, policy file, decision log path.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePolicy, type Policy } from '../core/policy.js';
import { CoinGecko, Jupiter, SolanaRpc } from '../data/upstream.js';
import { TradeGuard } from '../guard.js';
import { JsonlStore } from './jsonl-store.js';

export const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), existsSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json')) ? '../..' : '../../..');

export function loadEnv() {
  for (const p of [resolve(process.cwd(), '.env'), join(APP_ROOT, '.env')]) {
    if (existsSync(p)) {
      try {
        process.loadEnvFile(p);
      } catch {
        /* ignore malformed .env */
      }
      break;
    }
  }
}

export function loadPolicy(): { policy: Policy; path: string | null } {
  const candidates = [process.env.TRADEGUARD_POLICY, resolve(process.cwd(), 'policy.json'), join(APP_ROOT, 'policy.json')].filter(Boolean) as string[];
  for (const p of candidates) {
    if (existsSync(p)) return { policy: parsePolicy(JSON.parse(readFileSync(p, 'utf8'))), path: p };
  }
  return { policy: parsePolicy({}), path: null };
}

export function createGuard() {
  loadEnv();
  const key = process.env.COINGECKO_API_KEY || process.env.CG_DEMO_KEY || undefined;
  const plan = process.env.COINGECKO_PLAN === 'pro' ? 'pro' : 'demo';
  const { policy, path: policyPath } = loadPolicy();
  const logPath = process.env.TRADEGUARD_LOG || join(homedir(), '.tradeguard', 'decisions.jsonl');
  const store = new JsonlStore(logPath);
  const rpcUrls = process.env.SOLANA_RPC_URL ? process.env.SOLANA_RPC_URL.split(',').map((s) => s.trim()) : undefined;
  const cg = new CoinGecko({ apiKey: key, plan });
  const guard = new TradeGuard({
    cg,
    jupiter: new Jupiter({ apiKey: process.env.JUPITER_API_KEY || undefined }),
    rpc: new SolanaRpc({ rpcUrls }),
    policy,
    store,
  });
  return { guard, cg, store, policyPath, logPath, hasKey: !!key };
}
