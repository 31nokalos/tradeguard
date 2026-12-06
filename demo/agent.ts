#!/usr/bin/env node
// Demo: a small autonomous trading agent that must pass every swap through TradeGuard (via MCP).
// It is deliberately naive (it wants to ape trending tokens with big size); TradeGuard keeps it safe.
// No LLM, no paid API, no transactions: ALLOW → paper fill at the quoted amount, otherwise resize or skip.
//
//   node dist/demo/agent.js                    # spawns the stdio MCP server
//   node dist/demo/agent.js --url http://127.0.0.1:8801/mcp
//   options: --rounds 1 --trending 3 --interval 20 --fast
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DECIMALS: Record<string, number> = { [SOL]: 9, [USDC]: 6 };

for (const p of [resolve(process.cwd(), '.env'), resolve(dirname(fileURLToPath(import.meta.url)), '../../.env')]) {
  if (existsSync(p)) {
    process.loadEnvFile(p);
    break;
  }
}

const args = process.argv.slice(2);
const opt = (k: string, d?: string) => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 ? args[i + 1] : d;
};
const flag = (k: string) => args.includes(`--${k}`);
const ROUNDS = Number(opt('rounds', '1'));
const TRENDING = Number(opt('trending', '2'));
const INTERVAL = Number(opt('interval', '20'));
const FAST = flag('fast');

const c = { g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[31m', b: '\x1b[36m', d: '\x1b[2m', B: '\x1b[1m', x: '\x1b[0m' };
const col = (v: string) => (v === 'ALLOW' ? c.g : v === 'WARN' ? c.y : c.r);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, FAST ? Math.min(ms, 150) : ms));
const say = (s = '') => console.log(s);

interface Intent {
  why: string;
  inputMint: string;
  outputMint: string;
  amountUi: number;
  inSymbol: string;
  outSymbol?: string;
}

async function connect(): Promise<Client> {
  const client = new Client({ name: 'tradeguard-demo-agent', version: '0.1.0' });
  const url = opt('url');
  if (url) {
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  } else {
    const here = dirname(fileURLToPath(import.meta.url));
    const server = [resolve(here, '../src/node/stdio.js'), resolve(here, '../dist/src/node/stdio.js')].find(existsSync)!;
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env: { ...process.env } as Record<string, string>, stderr: 'ignore' }));
  }
  return client;
}

/** The agent's idea source: CoinGecko trending pools on Solana (its own naive "strategy"). */
async function trendingIdeas(n: number): Promise<Intent[]> {
  const key = process.env.COINGECKO_API_KEY || process.env.CG_DEMO_KEY;
  if (!key || n <= 0) return [];
  try {
    const r = await fetch('https://api.coingecko.com/api/v3/onchain/networks/solana/trending_pools?include=base_token', { headers: { 'x-cg-demo-api-key': key } });
    const j: any = await r.json();
    const inc = new Map<string, any>((j.included ?? []).map((t: any) => [t.id, t.attributes]));
    const out: Intent[] = [];
    for (const p of j.data ?? []) {
      const base = p.relationships?.base_token?.data?.id as string;
      const mint = base?.replace(/^solana_/, '');
      if (!mint || [SOL, USDC].includes(mint) || out.some((x) => x.outputMint === mint)) continue;
      out.push({ why: `trending #${(j.data as any[]).indexOf(p) + 1} on CoinGecko (${p.attributes.name}, 24h ${p.attributes.price_change_percentage?.h24 ?? '?'}%)`, inputMint: SOL, outputMint: mint, amountUi: 10, inSymbol: 'SOL', outSymbol: inc.get(base)?.symbol });
      if (out.length >= n) break;
    }
    return out;
  } catch {
    return [];
  }
}

function parse(result: any): { headline: string; body: any } {
  const text: string = result?.content?.[0]?.text ?? '';
  const nl = text.indexOf('\n');
  try {
    return { headline: text.slice(0, nl), body: JSON.parse(text.slice(nl + 1)) };
  } catch {
    return { headline: text, body: null };
  }
}

const SIZE_CHECKS = new Set(['price_impact', 'price_deviation']);
const paper: Array<{ pair: string; in: string; out: string; id: string }> = [];
const tally = { ALLOW: 0, WARN: 0, BLOCK: 0, resized: 0, skipped: 0 };

async function handle(client: Client, it: Intent) {
  say(`${c.B}▶ intent${c.x}: swap ${it.amountUi} ${it.inSymbol} → ${it.outSymbol ?? it.outputMint.slice(0, 6) + '…'}  ${c.d}(${it.why})${c.x}`);
  let amountUi = it.amountUi;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const amount = BigInt(Math.round(amountUi * 10 ** (DECIMALS[it.inputMint] ?? 9))).toString();
    say(`  ${c.b}→ tradeguard.check_swap${c.x}(${it.inSymbol} ${amountUi} = ${amount} base units, slippage 100 bps)`);
    const res = await client.callTool({ name: 'check_swap', arguments: { inputMint: it.inputMint, outputMint: it.outputMint, amount, slippageBps: 100, agentNote: `demo agent: ${it.why}${attempt > 1 ? ` (resized, attempt ${attempt})` : ''}` } });
    const { body } = parse(res);
    if (!body) {
      say(`  ${c.r}tool error${c.x}: ${(res as any).content?.[0]?.text}`);
      tally.skipped++;
      return;
    }
    tally[body.verdict as 'ALLOW' | 'WARN' | 'BLOCK']++;
    const n = body.numbers ?? {};
    const sym = body.tokens?.out?.symbol ?? '?';
    say(`  ${col(body.verdict)}${c.B}${body.verdict}${c.x} ${c.d}${body.id}${c.x}  deviation ${n.deviation_bps ?? 'n/a'} · impact jup ${n.jupiter_impact_bps ?? 'n/a'} / est ${n.estimated_impact_bps ?? 'n/a'} · ${sym} liquidity ${n.liquidity_out_usd ?? 'n/a'}`);
    for (const r of (body.reasons as string[]).slice(0, 3)) say(`     ${col(r.split(' ')[0] === 'NO' ? 'WARN' : r.split(' ')[0])}•${c.x} ${r.length > 150 ? r.slice(0, 147) + '…' : r}`);
    await sleep(900);

    if (body.verdict === 'ALLOW') {
      paper.push({ pair: `${it.inSymbol}→${sym}`, in: `${amountUi} ${it.inSymbol}`, out: `${n.quote_out}`, id: body.id });
      say(`  ${c.g}✔ executing (paper)${c.x}: would sign Jupiter route ${body.route?.labels?.join(' → ') ?? ''} for ${n.quote_out}. No transaction sent.`);
      return;
    }
    const bad = (body.checks as any[]).filter((x) => x.status === 'warn' || x.status === 'block' || x.status === 'unknown');
    const sizeOnly = bad.every((x) => SIZE_CHECKS.has(x.id));
    if (sizeOnly && attempt < 4) {
      amountUi = Number((amountUi / 4).toPrecision(3));
      tally.resized++;
      say(`  ${c.y}↻ only size-related checks failed → shrinking order to ${amountUi} ${it.inSymbol} and re-checking${c.x}`);
      await sleep(700);
      continue;
    }
    tally.skipped++;
    const why = bad.filter((x) => !SIZE_CHECKS.has(x.id)).map((x) => x.id);
    say(`  ${c.r}✖ not trading${c.x}: ${why.length ? `token/market risk (${why.join(', ')}) — size cannot fix this` : 'still failing after resizing'}.`);
    const ex = await client.callTool({ name: 'explain_decision', arguments: { id: body.id } });
    const lines = ((ex as any).content?.[0]?.text as string).split('\n');
    const src = lines.filter((l) => /^\s+s\d+: /.test(l)).slice(0, 3);
    say(`  ${c.b}→ tradeguard.explain_decision${c.x}(${body.id}) — evidence:`);
    for (const l of src) say(`     ${c.d}${l.trim().slice(0, 160)}${c.x}`);
    say(`  ${c.d}  … escalated to the human with the decision id.${c.x}`);
    return;
  }
}

async function main() {
  const client = await connect();
  const tools = (await client.listTools()).tools.map((t) => t.name);
  say(`${c.B}TradeGuard demo agent${c.x} — connected via MCP (${opt('url') ? 'streamable HTTP' : 'stdio'}); tools: ${tools.join(', ')}`);
  const pol = parse(await client.callTool({ name: 'get_policy', arguments: {} })).body;
  say(`${c.d}policy "${pol.name}" #${pol.hash}: deviation ≤ ${pol.maxDeviationBps} bps, impact ≤ ${pol.maxImpactBps} bps, liquidity ≥ $${pol.minLiquidityUsd}, block flags: ${pol.blockFlags.join(', ')}${c.x}`);
  say(`${c.d}rule: execute only on ALLOW; shrink the order when only size-related checks fail; never retry token-risk blocks.${c.x}`);
  say();
  for (let round = 1; round <= ROUNDS; round++) {
    const intents: Intent[] = [
      { why: 'rebalance: take profit into stablecoin', inputMint: SOL, outputMint: USDC, amountUi: 1, inSymbol: 'SOL', outSymbol: 'USDC' },
      { why: 'rotate: big position into USELESS', inputMint: SOL, outputMint: 'Dz9mQ9NzkBcCsuGPFJ3r1bS4wgqKMHBPiVuniW8Mbonk', amountUi: 400, inSymbol: 'SOL', outSymbol: 'USELESS' },
      { why: 'momentum: HKR trending on CoinGecko', inputMint: SOL, outputMint: '5DLMQuAJdQp4sWvPoNqNqLx8uEjWcFBaTLxLDRCBpump', amountUi: 50, inSymbol: 'SOL', outSymbol: 'HKR' },
      { why: 'diversify: buy STRK on Solana', inputMint: USDC, outputMint: 'HsRpHQn6VbyMs5b5j5SV6xQ2VvpvvCCzu19GjytVSCoz', amountUi: 100, inSymbol: 'USDC', outSymbol: 'STRK' },
      ...(await trendingIdeas(TRENDING)),
    ];
    say(`${c.B}— round ${round}/${ROUNDS}: ${intents.length} trade ideas —${c.x}`);
    for (const it of intents) {
      await handle(client, it);
      say();
      await sleep(600);
    }
    if (round < ROUNDS) {
      say(`${c.d}sleeping ${INTERVAL}s…${c.x}`);
      await sleep(INTERVAL * 1000);
    }
  }
  say(`${c.B}summary${c.x}: ${c.g}${tally.ALLOW} ALLOW${c.x} · ${c.y}${tally.WARN} WARN${c.x} · ${c.r}${tally.BLOCK} BLOCK${c.x} · ${tally.resized} resized · ${tally.skipped} skipped`);
  for (const p of paper) say(`  paper fill ${p.pair}: ${p.in} → ${p.out}  (${p.id})`);
  say(`${c.d}every decision is in the JSONL log; open the dashboard or call explain_decision(id). Data by CoinGecko API.${c.x}`);
  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
