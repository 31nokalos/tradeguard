// Turning facts into checks and checks into a verdict. Pure functions, no I/O.
import type { Check, CheckStatus, Fact, MintState, TokenInfoCG, TokenMarketCG, Verdict } from './types.js';
import type { FlagName, Policy } from './policy.js';
import type { LiquiditySummary } from './pools.js';
import { hoursBetween, round } from './math.js';

export const fmtUsd = (v: number | null | undefined): string => {
  if (v == null || !Number.isFinite(v)) return 'n/a';
  if (v < 0) return `−${fmtUsd(-v)}`;
  const a = Math.abs(v);
  if (a >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `$${(v / 1e3).toFixed(1)}k`;
  if (a >= 1) return `$${v.toFixed(2)}`;
  return `$${v.toPrecision(3)}`;
};
export const fmtBps = (v: number | null | undefined): string => (v == null || !Number.isFinite(v) ? 'n/a' : `${v.toFixed(1)} bps`);

const fact = <T>(value: T | null, sources: string[], extra: Partial<Fact<T>> = {}): Fact<T> => ({ value, sources, ...extra });

/** How a policy flag maps to a status for this trade direction. */
function flagStatus(flag: FlagName, policy: Policy, role: Role, trusted: boolean): CheckStatus {
  if (trusted) return 'info';
  // When selling, issuer powers over the token no longer threaten the agent (it is reducing exposure);
  // only properties that can stop or tax the transfer itself still matter.
  const sellRelevant: FlagName[] = ['transfer_fee', 'transfer_hook', 'non_transferable', 'pausable', 'default_frozen'];
  if (role === 'sell' && !sellRelevant.includes(flag)) return 'info';
  if (policy.blockFlags.includes(flag)) return 'block';
  if (policy.warnFlags.includes(flag)) return 'warn';
  return 'info';
}

export type Role = 'buy' | 'sell' | 'inspect';

export interface TokenFacts {
  side: 'in' | 'out';
  role: Role;
  mint: string;
  symbol: string | null;
  trusted: boolean;
  mintState: MintState | null;
  mintSrc: string[];
  info: TokenInfoCG | null;
  infoSrc: string[];
  market: TokenMarketCG | null;
  marketSrc: string[];
  liquidity: LiquiditySummary | null;
  poolsSrc: string[];
  now: Date;
}

/** Security, liquidity and holder checks for one token. */
export function tokenChecks(t: TokenFacts, policy: Policy): Check[] {
  const out: Check[] = [];
  const who = t.symbol ?? t.mint.slice(0, 6);
  const side = t.side;
  const missing: CheckStatus = 'unknown';
  const trustedNote = t.trusted ? ' (trusted mint in policy: issuer authority expected, not counted)' : '';

  // --- Mint & freeze authority: on-chain mint account is authoritative; CoinGecko is the cross-check.
  for (const [flag, field, cgField, label, meaning] of [
    ['mint_authority', 'mintAuthority', 'mintAuthority', 'Mint authority', 'new supply can be minted'],
    ['freeze_authority', 'freezeAuthority', 'freezeAuthority', 'Freeze authority', 'token accounts can be frozen'],
  ] as const) {
    const id = `${side}.${flag}`;
    if (!t.mintState) {
      const cg = t.info?.[cgField];
      out.push({
        id, side, label: `${label} (${who})`,
        status: cg === 'yes' ? flagStatus(flag, policy, t.role, t.trusted) : cg === 'no' ? 'pass' : t.role === 'buy' && !t.trusted ? missing : 'info',
        value: fact<string>(cg ?? null, t.infoSrc),
        detail: `Mint account could not be read on-chain; CoinGecko says ${cg ?? 'n/a'}.`,
      });
      continue;
    }
    const authority = t.mintState[field];
    const cg = t.info?.[cgField] ?? 'n/a';
    out.push({
      id, side, label: `${label} (${who})`,
      status: authority ? flagStatus(flag, policy, t.role, t.trusted) : 'pass',
      value: fact<string>(authority ?? 'none', [...t.mintSrc, ...t.infoSrc]),
      threshold: `${flag} in ${policy.blockFlags.includes(flag) ? 'blockFlags' : policy.warnFlags.includes(flag) ? 'warnFlags' : 'no list'}`,
      detail: authority
        ? `Still set to ${authority}: ${meaning}${trustedNote}. CoinGecko: ${cg}.`
        : `Revoked on-chain (null). CoinGecko: ${cg}.`,
    });
  }

  // --- Honeypot flag (CoinGecko).
  {
    const hp = t.info?.isHoneypot ?? null;
    out.push({
      id: `${side}.honeypot`, side, label: `Honeypot flag (${who})`,
      status: hp === 'yes' ? flagStatus('honeypot', policy, t.role, t.trusted) : hp === 'no' ? 'pass' : 'info',
      value: fact<string>(hp ?? 'n/a', t.infoSrc),
      detail: hp === 'yes' ? 'CoinGecko flags this token as a honeypot (sells may fail).' : hp === 'no' ? 'CoinGecko: not a honeypot.' : 'CoinGecko has no honeypot verdict for this token (common; not counted).',
    });
  }

  // --- Token-2022 extensions (on-chain).
  if (t.mintState && t.mintState.extensionsKnown === false && t.mintState.program === 'spl-token-2022') {
    out.push({
      id: `${side}.extensions`, side, label: `Token-2022 extensions (${who})`,
      status: t.role === 'buy' && !t.trusted ? missing : 'info',
      value: fact<string>('not verified', t.mintSrc),
      detail: 'Token-2022 mint, but the mint account could not be read from Solana RPC, so transfer fees, hooks and delegates are unverified.',
    });
  } else if (t.mintState) {
    const ext = t.mintState.extensions;
    const prog = t.mintState.program;
    const extNames = Object.keys(ext);
    const add = (flag: FlagName, label: string, active: boolean, detail: string, value: string) =>
      out.push({ id: `${side}.${flag}`, side, label: `${label} (${who})`, status: active ? flagStatus(flag, policy, t.role, t.trusted) : 'pass', value: fact<string>(value, t.mintSrc), detail });
    if (ext.permanentDelegate) {
      const d = ext.permanentDelegate.delegate ?? null;
      add('permanent_delegate', 'Permanent delegate', !!d, d ? `${d} can transfer or burn tokens from any holder.` : 'Extension present, delegate is null.', d ?? 'none');
    }
    if (ext.nonTransferable) add('non_transferable', 'Non-transferable', true, 'Token-2022 non-transferable: it cannot be moved after you receive it.', 'yes');
    if (ext.defaultAccountState) {
      const st = ext.defaultAccountState.accountState ?? 'unknown';
      add('default_frozen', 'Default account state', st === 'frozen', `New token accounts start ${st}.`, st);
    }
    if (ext.transferHook) {
      const pid = ext.transferHook.programId ?? null;
      add('transfer_hook', 'Transfer hook', !!pid, pid ? `Program ${pid} runs on every transfer and can make transfers fail.` : 'Extension present, no hook program.', pid ?? 'none');
    }
    if (ext.transferFeeConfig) {
      const fee = ext.transferFeeConfig.newerTransferFee?.transferFeeBasisPoints ?? ext.transferFeeConfig.olderTransferFee?.transferFeeBasisPoints ?? 0;
      const auth = ext.transferFeeConfig.transferFeeConfigAuthority;
      out.push({
        id: `${side}.transfer_fee`, side, label: `Transfer fee (${who})`,
        status: fee > policy.maxTransferFeeBps ? flagStatus('transfer_fee', policy, t.role, t.trusted) : 'pass',
        value: fact<number>(fee, t.mintSrc, { unit: 'bps' }),
        threshold: `≤ ${policy.maxTransferFeeBps} bps`,
        detail: `Every transfer pays ${fee} bps to the mint${auth ? `; the fee can be changed by ${auth}` : ''}. The quote may not include it.`,
      });
    }
    if (ext.pausableConfig) {
      const paused = !!ext.pausableConfig.paused;
      add('pausable', 'Pausable', true, `Token-2022 pausable${paused ? ' and currently PAUSED' : ''}: an authority can stop all transfers.`, paused ? 'paused' : 'pausable');
    }
    out.push({
      id: `${side}.token_program`, side, label: `Token program (${who})`, status: 'info',
      value: fact<string>(prog, t.mintSrc),
      detail: prog === 'spl-token-2022' ? `Token-2022 with extensions: ${extNames.join(', ') || 'none'}.` : 'Classic SPL Token (no extensions).',
    });
  }

  // --- Liquidity (healthy pools only).
  if (t.liquidity) {
    const L = t.liquidity.routableLiquidityUsd;
    out.push({
      id: `${side}.liquidity`, side, label: `Routable liquidity (${who})`,
      status: L < policy.minLiquidityUsd ? 'block' : L < policy.warnLiquidityUsd ? 'warn' : 'pass',
      value: fact<number>(round(L, 0), t.poolsSrc, { unit: 'USD', formula: 'sum(reserve_in_usd) over healthy pools' }),
      threshold: `block < ${fmtUsd(policy.minLiquidityUsd)}, warn < ${fmtUsd(policy.warnLiquidityUsd)}`,
      detail: `${fmtUsd(L)} across ${t.liquidity.healthyPools} healthy pool(s); ${t.liquidity.excludedPools} excluded (wash-trade pattern, < $1k, or price outlier). Deepest: ${t.liquidity.deepestPool ? `${t.liquidity.deepestPool.name} on ${t.liquidity.deepestPool.dex} (${fmtUsd(t.liquidity.deepestPool.reserveUsd)})` : 'none'}.`,
    });
    const V = t.liquidity.healthyVolumeH24Usd;
    out.push({
      id: `${side}.volume_24h`, side, label: `24h volume (${who})`,
      status: V < policy.min24hVolumeUsd ? 'warn' : 'pass',
      value: fact<number>(round(V, 0), t.poolsSrc, { unit: 'USD', formula: 'sum(volume_usd.h24) over healthy pools' }),
      threshold: `warn < ${fmtUsd(policy.min24hVolumeUsd)}`,
      detail: `${fmtUsd(V)} in healthy pools${t.market?.volumeH24Usd != null ? `; CoinGecko's token-level figure (all pools, incl. wash-traded) is ${fmtUsd(t.market.volumeH24Usd)}` : ''}.`,
    });
    const created = t.liquidity.oldestPoolCreatedAt;
    const ageH = created ? hoursBetween(created, t.now) : null;
    out.push({
      id: `${side}.pool_age`, side, label: `Market age (${who})`,
      status: ageH == null ? 'info' : ageH < policy.minPoolAgeHours ? (t.trusted ? 'info' : 'warn') : 'pass',
      value: fact<number>(round(ageH, 1), t.poolsSrc, { unit: 'hours', formula: 'now − oldest healthy pool_created_at' }),
      threshold: `warn < ${policy.minPoolAgeHours} h`,
      detail: created ? `Oldest healthy pool created ${created}.` : 'No healthy pool with a creation time.',
    });
  } else {
    out.push({
      id: `${side}.liquidity`, side, label: `Routable liquidity (${who})`, status: missing,
      value: fact<number>(null, t.poolsSrc), detail: 'CoinGecko pool data unavailable; liquidity cannot be verified.',
    });
  }

  // --- Holder concentration and GT score (CoinGecko token info).
  if (!t.trusted) {
    const top10 = t.info?.top10HolderPct ?? null;
    out.push({
      id: `${side}.top10_holders`, side, label: `Top-10 holders (${who})`,
      status: top10 == null ? 'info' : top10 > policy.maxTop10HolderPct && t.role === 'buy' ? 'warn' : 'pass',
      value: fact<number>(round(top10, 2), t.infoSrc, { unit: '%' }),
      threshold: `warn > ${policy.maxTop10HolderPct}%`,
      detail: top10 == null ? 'CoinGecko has no holder distribution for this token.' : `Top 10 wallets hold ${top10.toFixed(1)}% (incl. pool vaults), ${t.info?.holderCount ?? '?'} holders, as of ${t.info?.holdersUpdatedAt ?? '?'}.`,
    });
    const gt = t.info?.gtScore ?? null;
    out.push({
      id: `${side}.gt_score`, side, label: `GeckoTerminal score (${who})`,
      status: gt == null ? 'info' : gt < policy.minGtScore && t.role === 'buy' ? 'warn' : 'pass',
      value: fact<number>(round(gt, 1), t.infoSrc, { unit: '/100' }),
      threshold: `warn < ${policy.minGtScore}`,
      detail: gt == null ? 'No GT score.' : `GT score ${gt.toFixed(1)}/100${t.info?.gtVerified ? ', verified' : ''}.`,
    });
  }
  return out;
}

export interface SwapFacts {
  quoteFound: boolean;
  quoteSrc: string[];
  quoteError?: string;
  quoteMismatch?: string | null;
  quoteAgeSlots?: number | null;
  slotSrc?: string[];
  slippageBps: number;
  /** Quote vs the reference market rate (positive = worse than market). */
  deviationBps: number | null;
  refKind: 'pair_pool' | 'usd_cross' | null;
  refLabel: string;
  refSrc: string[];
  priceSrc: string[];
  costUsd: number | null;
  inUsd: number | null;
  crossDeviationBps: number | null; // quote vs CoinGecko USD cross rate (when the pool is primary)
  refGapBps: number | null; // pair-pool rate vs CoinGecko USD cross rate
  jupImpactBps: number | null;
  estImpactBps: number | null;
  estImpactSide?: string;
  liqSrc: string[];
}

export function swapChecks(s: SwapFacts, policy: Policy): Check[] {
  const out: Check[] = [];
  out.push({
    id: 'route', side: 'pair', label: 'Jupiter route',
    status: s.quoteFound ? 'pass' : 'block',
    value: fact<boolean>(s.quoteFound, s.quoteSrc),
    detail: s.quoteFound ? 'Quote available.' : `No executable route: ${s.quoteError ?? 'no quote'}.`,
  });
  if (s.quoteMismatch !== undefined) {
    out.push({
      id: 'quote_match', side: 'pair', label: 'Supplied quote matches request',
      status: s.quoteMismatch ? 'block' : 'pass',
      value: fact<boolean>(!s.quoteMismatch, s.quoteSrc), detail: s.quoteMismatch ?? 'Mints and amount match.',
    });
  }
  if (s.quoteAgeSlots !== undefined) {
    out.push({
      id: 'quote_age', side: 'pair', label: 'Supplied quote age',
      status: s.quoteAgeSlots == null ? 'info' : s.quoteAgeSlots > policy.maxQuoteAgeSlots ? 'warn' : 'pass',
      value: fact<number>(s.quoteAgeSlots, s.slotSrc ?? [], { unit: 'slots', formula: 'current slot − quote.contextSlot' }),
      threshold: `warn > ${policy.maxQuoteAgeSlots} slots`,
      detail: s.quoteAgeSlots == null ? 'Quote has no contextSlot.' : `Quote is ${s.quoteAgeSlots} slots (~${(s.quoteAgeSlots * 0.4).toFixed(0)} s) old.`,
    });
  }
  if (!s.quoteFound) return out;

  const d = s.deviationBps;
  out.push({
    id: 'price_deviation', side: 'pair', label: 'Quote vs CoinGecko market price',
    status: d == null ? 'unknown' : d > policy.maxDeviationBps ? 'block' : d > policy.warnDeviationBps ? 'warn' : d < -policy.warnDeviationBps ? 'warn' : 'pass',
    value: fact<number>(round(d, 1), [...s.quoteSrc, ...s.refSrc], {
      unit: 'bps',
      formula: `(market_rate − quote_rate) / market_rate × 10⁴; market_rate from ${s.refKind === 'pair_pool' ? 'the pool\'s native price' : 'price_usd(in) / price_usd(out)'}`,
    }),
    threshold: `warn > ${policy.warnDeviationBps} bps, block > ${policy.maxDeviationBps} bps (or better than market by > ${policy.warnDeviationBps} bps: stale data)`,
    detail:
      d == null
        ? 'No CoinGecko price for this pair: the quote cannot be checked against the market.'
        : d < -policy.warnDeviationBps
          ? `Quote is ${fmtBps(-d)} BETTER than the market (${s.refLabel}): the quote or the reference is stale, or a pool is mispriced.`
          : d >= 0
            ? `Quote gives ${fmtBps(d)} less than the market (${s.refLabel})${s.costUsd != null ? `, ≈ ${fmtUsd(s.costUsd)} on ${fmtUsd(s.inUsd)}` : ''}; includes pool fees and price impact.`
            : `Quote is ${fmtBps(-d)} better than the market (${s.refLabel}), within tolerance: prices moved between snapshots.`,
  });
  if (s.refKind === 'pair_pool' && s.crossDeviationBps != null) {
    const gapLimit = Math.max(500, policy.maxDeviationBps * 2);
    const big = s.refGapBps != null && Math.abs(s.refGapBps) > gapLimit;
    out.push({
      id: 'reference_agreement', side: 'pair', label: 'Pool price vs CoinGecko token prices',
      status: big ? 'warn' : 'info',
      value: fact<number>(round(s.refGapBps, 1), [...s.refSrc, ...s.priceSrc], { unit: 'bps', formula: '(pool_rate − usd_cross_rate) / usd_cross_rate × 10⁴' }),
      threshold: `warn if |gap| > ${gapLimit} bps`,
      detail: `Against CoinGecko's USD token prices the quote deviates ${fmtBps(s.crossDeviationBps)}.${big ? ' The direct pool and the broader market disagree: one pool may be pushed or data is stale.' : ''}`,
    });
  }
  const imp = s.jupImpactBps == null && s.estImpactBps == null ? null : Math.max(s.jupImpactBps ?? 0, s.estImpactBps ?? 0);
  out.push({
    id: 'price_impact', side: 'pair', label: 'Price impact',
    status: imp == null ? 'unknown' : imp > policy.maxImpactBps ? 'block' : imp > policy.warnImpactBps ? 'warn' : 'pass',
    value: fact<number>(round(imp, 1), [...s.quoteSrc, ...s.liqSrc], { unit: 'bps', formula: 'max(Jupiter priceImpactPct, x / (L/2 + x)) with x = trade USD, L = routable liquidity of the thinner token' }),
    threshold: `warn > ${policy.warnImpactBps} bps, block > ${policy.maxImpactBps} bps`,
    detail: `Jupiter: ${fmtBps(s.jupImpactBps)}; liquidity estimate${s.estImpactSide ? ` (${s.estImpactSide})` : ''}: ${fmtBps(s.estImpactBps)}.`,
  });
  out.push({
    id: 'slippage_setting', side: 'pair', label: 'Slippage tolerance',
    status: s.slippageBps > policy.maxDeviationBps ? 'warn' : 'pass',
    value: fact<number>(s.slippageBps, [], { unit: 'bps', note: 'from the request' }),
    threshold: `warn > ${policy.maxDeviationBps} bps (wider tolerance = more room for MEV)`,
    detail: `Agent allows ${s.slippageBps} bps of slippage.`,
  });
  return out;
}

const RANK: Record<CheckStatus, number> = { block: 4, unknown: 3, warn: 2, info: 1, pass: 0 };

/** Worst check wins; unknown (ungrounded) counts as WARN or BLOCK per policy.onMissingData. */
export function decide(checks: Check[], policy: Policy): { verdict: Verdict; reasons: string[] } {
  const bad = checks.filter((c) => c.status === 'block' || c.status === 'warn' || c.status === 'unknown').sort((a, b) => RANK[b.status] - RANK[a.status]);
  const hasBlock = bad.some((c) => c.status === 'block' || (c.status === 'unknown' && policy.onMissingData === 'block'));
  const verdict: Verdict = hasBlock ? 'BLOCK' : bad.length ? 'WARN' : 'ALLOW';
  const reasons = bad.map((c) => {
    const tag = c.status === 'unknown' ? 'NO DATA' : c.status.toUpperCase();
    const v = c.value.value;
    const shown = v == null ? '' : typeof v === 'number' ? ` = ${v}${c.value.unit ? ' ' + c.value.unit : ''}` : ` = ${v}`;
    return `${tag} ${c.label}${shown}: ${c.detail}`;
  });
  return { verdict, reasons };
}
