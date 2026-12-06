// TradeGuard: fetch the facts for a swap, run the checks, decide, log. Runtime-agnostic (Node + Workers).
import type { Check, Decision, Fact, JupiterQuote, MintState, SourceRef, SwapRequest, TokenSummary } from './core/types.js';
import { type Policy, policyHash, WSOL, USDC, USDT } from './core/policy.js';
import { classifyPools, healthyTrades15m, pairPool, parsePools, poolUsdPrice, summarizeLiquidity, type LiquiditySummary, type PoolVerdict } from './core/pools.js';
import { quoteHash } from './core/hash.js';
import { parseTokenInfo, parseTokenPrices } from './core/cg-parse.js';
import { cpImpactBps, crossRate, deviationBps, impliedRate, jupiterImpactBps, round, sig, toUi } from './core/math.js';
import { decide, swapChecks, tokenChecks, type Role } from './core/checks.js';
import { explainDecision } from './core/explain.js';
import { newDecisionId, type DecisionStore } from './core/store.js';
import { CoinGecko, Jupiter, SolanaRpc, UpstreamError, type Upstream } from './data/upstream.js';

export const VERSION = '0.1.0';
const KNOWN_SYMBOLS: Record<string, string> = { [WSOL]: 'SOL', [USDC]: 'USDC', [USDT]: 'USDT' };
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Collects the upstream responses one decision used and gives each a short id. */
class SourceLog {
  refs: SourceRef[] = [];
  add(s: Omit<SourceRef, 'id'>): string {
    const same = this.refs.find((r) => r.endpoint === s.endpoint && r.fetchedAt === s.fetchedAt);
    if (same) return same.id;
    const id = `s${this.refs.length + 1}`;
    this.refs.push({ id, ...s });
    return id;
  }
}

type Settled<T> = { ok: true; value: Upstream<T>; src: string } | { ok: false; error: string; src: string | null };

async function settle<T>(log: SourceLog, p: Promise<Upstream<T>>): Promise<Settled<T>> {
  try {
    const value = await p;
    return { ok: true, value, src: log.add(value.source) };
  } catch (e: any) {
    const src = e instanceof UpstreamError ? log.add(e.source) : null;
    return { ok: false, error: String(e?.message ?? e), src };
  }
}

export interface GuardDeps {
  cg: CoinGecko;
  jupiter: Jupiter;
  rpc: SolanaRpc;
  policy: Policy;
  store: DecisionStore;
  now?: () => Date;
}

export class TradeGuard {
  private now: () => Date;
  constructor(private deps: GuardDeps) {
    this.now = deps.now ?? (() => new Date());
  }
  get policy() {
    return this.deps.policy;
  }
  get store() {
    return this.deps.store;
  }
  setPolicy(p: Policy) {
    this.deps.policy = p;
  }

  async checkSwap(req: SwapRequest): Promise<Decision> {
    const t0 = Date.now();
    const policy = this.deps.policy;
    validate(req);
    const log = new SourceLog();
    const { cg, jupiter, rpc } = this.deps;
    const inM = req.inputMint;
    const outM = req.outputMint;
    const trustedIn = policy.trustedMints.includes(inM);
    const trustedOut = policy.trustedMints.includes(outM);

    const quoteP: Promise<Upstream<JupiterQuote | null>> = req.quote
      ? Promise.resolve({ data: req.quote, source: { provider: 'jupiter', endpoint: 'quote supplied by the calling agent', fetchedAt: this.now().toISOString(), cached: false, status: 200 } })
      : jupiter.quote(inM, outM, req.amount, req.slippageBps);
    const [mints, prices, quote, poolsIn, poolsOut, infoIn, infoOut, slot] = await Promise.all([
      this.mintStates(log, [inM, outM]),
      settle(log, cg.tokenPrices([inM, outM])),
      settle(log, quoteP),
      settle(log, cg.tokenPools(inM)),
      settle(log, cg.tokenPools(outM)),
      trustedIn ? Promise.resolve(null) : settle(log, cg.tokenInfo(inM)),
      trustedOut ? Promise.resolve(null) : settle(log, cg.tokenInfo(outM)),
      req.quote ? settle(log, rpc.slot()) : Promise.resolve(null),
    ]);

    const now = this.now();
    const ids = (...xs: Array<Settled<any> | null>) => xs.flatMap((x) => (x && x.src ? [x.src] : []));
    const mintIn = mints.ok ? mints.value.data[inM] : null;
    const mintOut = mints.ok ? mints.value.data[outM] : null;
    const market = prices.ok ? parseTokenPrices(prices.value.data, [inM, outM]) : null;
    const vIn = poolsIn.ok ? classifyPools(parsePools(poolsIn.value.data), inM, undefined, now) : null;
    const vOut = poolsOut.ok ? classifyPools(parsePools(poolsOut.value.data), outM, undefined, now) : null;
    // USD prices: liquidity-weighted median of healthy pools (fresh: pools reprice on every trade); CoinGecko's
    // token_price only when no pool price exists, and checked against it otherwise (see the usd_price checks).
    const poolPxIn = poolUsdPrice(vIn, inM);
    const poolPxOut = poolUsdPrice(vOut, outM);
    const pIn = poolPxIn ?? market?.[inM]?.priceUsd ?? null;
    const pOut = poolPxOut ?? market?.[outM]?.priceUsd ?? null;
    const usdSrcIn = poolPxIn != null ? ids(poolsIn) : ids(prices);
    const usdSrcOut = poolPxOut != null ? ids(poolsOut) : ids(prices);
    const liqIn = vIn ? summarizeLiquidity(vIn, inM) : null;
    const liqOut = vOut ? summarizeLiquidity(vOut, outM) : null;
    const iIn = infoIn?.ok ? parseTokenInfo(infoIn.value.data) : null;
    const iOut = infoOut?.ok ? parseTokenInfo(infoOut.value.data) : null;
    const symIn = KNOWN_SYMBOLS[inM] ?? iIn?.symbol ?? symbolFromPools(vIn, inM) ?? null;
    const symOut = KNOWN_SYMBOLS[outM] ?? iOut?.symbol ?? symbolFromPools(vOut, outM) ?? null;

    // --- Quote math
    const q = quote.ok ? quote.value.data : null;
    // Decimals from the mint account; CoinGecko's token record is the fallback when RPC is unavailable.
    const decIn = mintIn?.decimals ?? decimalsFromPools(vIn, inM);
    const decOut = mintOut?.decimals ?? decimalsFromPools(vOut, outM);
    let quoteMismatch: string | null | undefined = undefined;
    if (req.quote) {
      const problems: string[] = [];
      if (q?.inputMint !== inM) problems.push(`quote.inputMint ${q?.inputMint} ≠ ${inM}`);
      if (q?.outputMint !== outM) problems.push(`quote.outputMint ${q?.outputMint} ≠ ${outM}`);
      if (q?.inAmount !== req.amount) problems.push(`quote.inAmount ${q?.inAmount} ≠ ${req.amount}`);
      if (q?.swapMode && q.swapMode !== 'ExactIn') problems.push(`swapMode ${q.swapMode} (only ExactIn is checked)`);
      // The quote's own slippage decides its minimum output (otherAmountThreshold): it must be the one requested.
      if (q?.slippageBps == null) problems.push('quote.slippageBps missing');
      else if (Number(q.slippageBps) !== req.slippageBps) problems.push(`quote.slippageBps ${q.slippageBps} ≠ requested ${req.slippageBps}`);
      quoteMismatch = problems.length ? problems.join('; ') : null;
    }
    const inUi = q && decIn != null ? toUi(q.inAmount, decIn) : decIn != null ? toUi(req.amount, decIn) : null;
    const outUi = q && decOut != null ? toUi(q.outAmount, decOut) : null;
    const quoteRate = inUi != null && outUi != null ? impliedRate(inUi, outUi) : null;
    // Reference price. Primary: the deepest healthy pool that trades exactly this pair, read natively
    // (CoinGecko base_token_price_quote_token: no USD conversion, no aggregation lag). Fallback / cross-check:
    // CoinGecko's on-chain USD token prices, price_usd(in) / price_usd(out).
    const crossRateV = crossRate(pIn, pOut);
    const pp = (vOut && pairPool(vOut, inM, outM)) || (vIn && pairPool(vIn, inM, outM)) || null;
    const pairSrc = pp ? (vOut?.some((v) => v.pool === pp.pool) ? ids(poolsOut) : ids(poolsIn)) : [];
    const refRate = pp ? pp.rate : crossRateV;
    const refKind: 'pair_pool' | 'usd_cross' | null = pp ? 'pair_pool' : crossRateV != null ? 'usd_cross' : null;
    const refSrc = pp ? [...pairSrc, ...ids(mints)] : [...new Set([...usdSrcIn, ...usdSrcOut, ...ids(mints)])];
    const minOutUi = q?.otherAmountThreshold != null && decOut != null && /^\d+$/.test(String(q.otherAmountThreshold)) ? toUi(String(q.otherAmountThreshold), decOut) : null;
    const worstDev = inUi != null && minOutUi != null ? deviationBps(impliedRate(inUi, minOutUi), refRate) : null;
    const t15In = healthyTrades15m(vIn);
    const t15Out = healthyTrades15m(vOut);
    const refTrades15m = pp ? pp.pool.txM15 : t15In == null || t15Out == null ? null : Math.min(t15In, t15Out);
    const dev = deviationBps(quoteRate, refRate);
    const crossDev = pp ? deviationBps(quoteRate, crossRateV) : null;
    const refGap = pp && crossRateV ? ((pp.rate - crossRateV) / crossRateV) * 10_000 : null;
    const inUsd = inUi != null && pIn != null ? inUi * pIn : null;
    const marketOutUi = inUi != null && refRate != null ? inUi * refRate : null;
    const costUsd = marketOutUi != null && outUi != null && pOut != null ? (marketOutUi - outUi) * pOut : null;

    // Impact: Jupiter's own number and a liquidity-based estimate on the thinner side.
    const jupImp = q ? jupiterImpactBps(q.priceImpactPct) : null;
    let estImp: number | null = null;
    let estSide: string | undefined;
    for (const [liq, sym] of [[liqIn, symIn], [liqOut, symOut]] as Array<[LiquiditySummary | null, string | null]>) {
      if (!liq || inUsd == null) continue;
      const e = cpImpactBps(inUsd, liq.routableLiquidityUsd);
      if (e != null && (estImp == null || e > estImp)) {
        estImp = e;
        estSide = `${fmtUsdShort(inUsd)} into ${fmtUsdShort(liq.routableLiquidityUsd)} of ${sym ?? 'token'} liquidity`;
      }
    }
    const currentSlot = slot && slot.ok ? (slot.value.data as number) : null;
    const quoteAge = req.quote ? (currentSlot != null && q?.contextSlot ? Math.max(0, currentSlot - q.contextSlot) : null) : undefined;
    const quoteAgeReason = !req.quote ? undefined : !q?.contextSlot ? 'quote has no contextSlot' : currentSlot == null ? 'current slot unavailable (Solana RPC)' : undefined;
    const qHash = q ? await quoteHash(q) : undefined;

    const checks: Check[] = [
      ...swapChecks(
        {
          quoteFound: !!q,
          quoteSrc: ids(quote),
          quoteError: quote.ok ? (quote.value.source as any).error : quote.error,
          quoteMismatch,
          quoteAgeSlots: quoteAge,
          quoteAgeReason,
          worstCaseDeviationBps: worstDev,
          refTrades15m,
          slotSrc: ids(slot),
          slippageBps: req.slippageBps,
          deviationBps: dev,
          refKind,
          refLabel: pp ? `${pp.pool.name} on ${pp.pool.dex} (${pp.pool.address}, ${fmtUsdShort(pp.pool.reserveUsd)} liquidity)` : 'USD prices of both tokens (healthy-pool medians)',
          refSrc,
          priceSrc: [...new Set([...usdSrcIn, ...usdSrcOut])],
          costUsd,
          inUsd,
          crossDeviationBps: crossDev,
          refGapBps: refGap,
          jupImpactBps: jupImp,
          estImpactBps: estImp,
          estImpactSide: estSide,
          liqSrc: [...ids(poolsIn, poolsOut), ...usdSrcIn],
        },
        this.deps.policy,
      ),
      ...tokenChecks({ ...this.tokenFacts('in', 'sell', inM, symIn, trustedIn, mints, prices, poolsIn, infoIn, mintIn, iIn, market?.[inM] ?? null, liqIn, now), poolPriceUsd: poolPxIn }, policy),
      ...tokenChecks({ ...this.tokenFacts('out', 'buy', outM, symOut, trustedOut, mints, prices, poolsOut, infoOut, mintOut, iOut, market?.[outM] ?? null, liqOut, now), poolPriceUsd: poolPxOut }, policy),
    ];
    // Upstream failures are facts too: list them so "NO DATA" verdicts explain themselves.
    const { verdict, reasons } = decide(checks, policy);

    const summary: Record<string, Fact<number | string | null>> = {
      amount_in: { value: sig(inUi, 8), unit: symIn ?? '', sources: ids(mints), formula: 'amount / 10^decimals (decimals from the mint account)' },
      value_in_usd: { value: round(inUsd, 2), unit: 'USD', sources: [...usdSrcIn, ...ids(mints)], formula: 'amount_in × price_in_usd' },
      quote_out: { value: sig(outUi, 8), unit: symOut ?? '', sources: ids(quote, mints) },
      min_out: { value: sig(minOutUi, 8), unit: symOut ?? '', sources: ids(quote, mints), formula: 'quote otherAmountThreshold (after slippage)' },
      reference: { value: refKind, sources: refSrc, note: refKind === 'pair_pool' ? 'deepest healthy direct pool, native price' : 'CoinGecko on-chain USD prices' },
      market_rate: { value: sig(refRate, 8), unit: `${symOut ?? 'out'} per ${symIn ?? 'in'}`, sources: refSrc, formula: refKind === 'pair_pool' ? 'pool base_token_price_quote_token (inverted if the pool is out/in)' : 'price_usd(in) / price_usd(out)' },
      quote_rate: { value: sig(quoteRate, 8), unit: `${symOut ?? 'out'} per ${symIn ?? 'in'}`, sources: ids(quote, mints), formula: 'quote_out / amount_in' },
      market_out: { value: sig(marketOutUi, 8), unit: symOut ?? '', sources: refSrc, formula: 'amount_in × market_rate' },
      price_in_usd: { value: sig(pIn, 8), unit: 'USD', sources: usdSrcIn, formula: poolPxIn != null ? 'healthy-pool median' : 'CoinGecko token_price' },
      price_out_usd: { value: sig(pOut, 8), unit: 'USD', sources: usdSrcOut, formula: poolPxOut != null ? 'healthy-pool median' : 'CoinGecko token_price' },
      deviation_bps: { value: round(dev, 1), unit: 'bps', sources: [...ids(quote), ...refSrc], formula: '(market_out − quote_out) / market_out × 10⁴' },
      worst_case_deviation_bps: { value: round(worstDev, 1), unit: 'bps', sources: [...ids(quote), ...refSrc], formula: '(market_out − min_out) / market_out × 10⁴' },
      usd_cross_deviation_bps: { value: round(crossDev, 1), unit: 'bps', sources: [...ids(quote, mints), ...usdSrcIn, ...usdSrcOut], formula: 'same, against price_usd(in) / price_usd(out)' },
      cost_vs_market_usd: { value: round(costUsd, 4), unit: 'USD', sources: [...ids(quote), ...usdSrcOut, ...refSrc], formula: '(market_out − quote_out) × price_out_usd' },
      jupiter_impact_bps: { value: round(jupImp, 1), unit: 'bps', sources: ids(quote) },
      estimated_impact_bps: { value: round(estImp, 1), unit: 'bps', sources: [...ids(poolsIn, poolsOut), ...usdSrcIn], formula: 'x / (L/2 + x)' },
      liquidity_in_usd: { value: round(liqIn?.routableLiquidityUsd ?? null, 0), unit: 'USD', sources: ids(poolsIn) },
      liquidity_out_usd: { value: round(liqOut?.routableLiquidityUsd ?? null, 0), unit: 'USD', sources: ids(poolsOut) },
    };
    if (pp) summary.pair_pool = { value: `${pp.pool.name} ${pp.pool.dex} ${pp.pool.address}`, sources: pairSrc };
    for (const f of Object.values(summary)) f.sources = [...new Set(f.sources)];
    if (qHash) summary.quote_hash = { value: qHash, sources: ids(quote), formula: 'sha256(canonical JSON of the checked quote)' };

    const d: Decision = {
      id: newDecisionId(now),
      kind: 'check_swap',
      createdAt: now.toISOString(),
      verdict,
      reasons,
      request: { inputMint: inM, outputMint: outM, amount: req.amount, slippageBps: req.slippageBps, quoteProvided: !!req.quote, ...(req.agentNote ? { agentNote: req.agentNote.slice(0, 300) } : {}) },
      tokens: {
        in: tokenSummary(inM, symIn, decIn, trustedIn, pIn, usdSrcIn),
        out: tokenSummary(outM, symOut, decOut, trustedOut, pOut, usdSrcOut),
      },
      summary,
      checks,
      sources: log.refs,
      policy: { name: policy.name, hash: policyHash(policy) },
      route: q
        ? { labels: (q.routePlan ?? []).map((r) => r.swapInfo.label ?? '?'), pools: (q.routePlan ?? []).map((r) => r.swapInfo.ammKey), contextSlot: q.contextSlot ?? null }
        : undefined,
      quote: q ?? undefined,
      quoteHash: qHash,
      durationMs: Date.now() - t0,
      version: VERSION,
    };
    await this.deps.store.append(d);
    return d;
  }

  async tokenRisk(mint: string): Promise<Decision> {
    const t0 = Date.now();
    if (!BASE58.test(mint)) throw new Error(`invalid mint address: ${mint}`);
    const policy = this.deps.policy;
    const log = new SourceLog();
    const { cg, rpc } = this.deps;
    const trusted = policy.trustedMints.includes(mint);
    const [mints, prices, pools, info] = await Promise.all([
      this.mintStates(log, [mint]),
      settle(log, cg.tokenPrices([mint])),
      settle(log, cg.tokenPools(mint)),
      settle(log, cg.tokenInfo(mint)),
    ]);
    const now = this.now();
    const ms = mints.ok ? mints.value.data[mint] : null;
    const market = prices.ok ? parseTokenPrices(prices.value.data, [mint])[mint] : null;
    const v = pools.ok ? classifyPools(parsePools(pools.value.data), mint, undefined, now) : null;
    const liq = v ? summarizeLiquidity(v, mint) : null;
    const inf = info.ok ? parseTokenInfo(info.value.data) : null;
    const sym = KNOWN_SYMBOLS[mint] ?? inf?.symbol ?? symbolFromPools(v, mint) ?? null;
    const poolPx = poolUsdPrice(v, mint);
    const checks = tokenChecks({ ...this.tokenFacts('out', 'buy', mint, sym, trusted, mints, prices, pools, info, ms, inf, market, liq, now), poolPriceUsd: poolPx }, policy);
    const { verdict, reasons } = decide(checks, policy);
    const ids = (...xs: Array<Settled<any> | null>) => xs.flatMap((x) => (x && x.src ? [x.src] : []));
    const d: Decision = {
      id: newDecisionId(now),
      kind: 'token_risk',
      createdAt: now.toISOString(),
      verdict,
      reasons,
      request: { mint },
      tokens: { token: tokenSummary(mint, sym, ms?.decimals ?? null, trusted, poolPx ?? market?.priceUsd ?? null, poolPx != null ? ids(pools) : ids(prices)) },
      summary: {
        price_usd: { value: sig(poolPx ?? market?.priceUsd ?? null, 8), unit: 'USD', sources: poolPx != null ? ids(pools) : ids(prices), formula: poolPx != null ? 'healthy-pool median' : 'CoinGecko token_price' },
        liquidity_usd: { value: round(liq?.routableLiquidityUsd ?? null, 0), unit: 'USD', sources: ids(pools) },
        healthy_pools: { value: liq?.healthyPools ?? null, sources: ids(pools) },
        excluded_pools: { value: liq?.excludedPools ?? null, sources: ids(pools) },
        top10_holders_pct: { value: round(inf?.top10HolderPct ?? null, 2), unit: '%', sources: ids(info) },
        gt_score: { value: round(inf?.gtScore ?? null, 1), sources: ids(info) },
        mint_authority: { value: ms && ms.mintAuthority !== undefined ? ms.mintAuthority ?? 'none' : null, sources: ids(mints) },
        freeze_authority: { value: ms && ms.freezeAuthority !== undefined ? ms.freezeAuthority ?? 'none' : null, sources: ids(mints) },
      },
      checks,
      sources: log.refs,
      policy: { name: policy.name, hash: policyHash(policy) },
      durationMs: Date.now() - t0,
      version: VERSION,
    };
    await this.deps.store.append(d);
    return d;
  }

  async explain(id: string): Promise<string | null> {
    const d = await this.deps.store.get(id);
    return d ? explainDecision(d) : null;
  }

  /** Mint accounts from Solana RPC; if RPC is unreachable, Jupiter's token API as a labelled fallback. */
  private async mintStates(log: SourceLog, mints: string[]): Promise<Settled<Record<string, MintState | null>>> {
    const r = await settle(log, this.deps.rpc.mints(mints));
    if (r.ok) return r;
    const j = await settle(log, this.deps.jupiter.tokens(mints));
    return j.ok ? j : r;
  }

  private tokenFacts(side: 'in' | 'out', role: Role, mint: string, symbol: string | null, trusted: boolean, mints: Settled<any>, prices: Settled<any>, pools: Settled<any>, info: Settled<any> | null, mintState: any, inf: any, market: any, liq: LiquiditySummary | null, now: Date) {
    const ids = (x: Settled<any> | null) => (x && x.src ? [x.src] : []);
    return { side, role, mint, symbol, trusted, mintState, mintSrc: ids(mints), info: inf, infoSrc: ids(info), market, marketSrc: ids(prices), liquidity: liq, poolsSrc: ids(pools), now };
  }
}

function validate(req: SwapRequest) {
  if (!BASE58.test(req.inputMint)) throw new Error(`invalid inputMint: ${req.inputMint}`);
  if (!BASE58.test(req.outputMint)) throw new Error(`invalid outputMint: ${req.outputMint}`);
  if (req.inputMint === req.outputMint) throw new Error('inputMint and outputMint are the same');
  if (!/^\d+$/.test(req.amount) || BigInt(req.amount) <= 0n) throw new Error(`amount must be a positive integer in base units, got ${req.amount}`);
  if (!Number.isInteger(req.slippageBps) || req.slippageBps < 0 || req.slippageBps > 10_000) throw new Error(`slippageBps must be an integer 0..10000`);
}

function symbolFromPools(v: PoolVerdict[] | null, mint: string): string | null {
  for (const x of v ?? []) {
    if (x.pool.baseMint === mint && x.pool.baseSymbol) return x.pool.baseSymbol;
    if (x.pool.quoteMint === mint && x.pool.quoteSymbol) return x.pool.quoteSymbol;
  }
  return null;
}

function tokenSummary(mint: string, symbol: string | null, decimals: number | null, trusted: boolean, priceUsd: number | null, src: string[]): TokenSummary {
  return { mint, symbol, decimals, trusted, priceUsd: { value: sig(priceUsd, 8), unit: 'USD', sources: src } };
}

function fmtUsdShort(v: number): string {
  if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}k`;
  return `$${v.toFixed(0)}`;
}

function decimalsFromPools(v: PoolVerdict[] | null, mint: string): number | null {
  for (const x of v ?? []) {
    if (x.pool.baseMint === mint && typeof x.pool.baseDecimals === 'number') return x.pool.baseDecimals;
    if (x.pool.quoteMint === mint && typeof x.pool.quoteDecimals === 'number') return x.pool.quoteDecimals;
  }
  return null;
}
