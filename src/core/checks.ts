// Turning facts into checks and checks into a verdict. Pure functions, no I/O.
import type { Check, CheckStatus, Fact, MintState, TokenInfoCG, TokenMarketCG, Verdict } from './types.js';
import type { FlagName, Policy } from './policy.js';
import type { LiquiditySummary } from './pools.js';
import { hoursBetween, round, sig } from './math.js';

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
export const fmtPx = (v: number): string => (v >= 1 ? `$${v.toFixed(4)}` : `$${v.toPrecision(4)}`);
export const fmtBps = (v: number | null | undefined): string => (v == null || !Number.isFinite(v) ? 'n/a' : `${v.toFixed(1)} bps`);

const fact = <T>(value: T | null, sources: string[], extra: Partial<Fact<T>> = {}): Fact<T> => ({ value, sources: [...new Set(sources)], ...extra });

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
  /** Liquidity-weighted median USD price over healthy pools. */
  poolPriceUsd?: number | null;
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
  const srcName = t.mintState?.source === 'jupiter' ? "Jupiter's token API (Solana RPC unavailable)" : 'the on-chain mint account';
  for (const [flag, field, cgField, label, meaning] of [
    ['mint_authority', 'mintAuthority', 'mintAuthority', 'Mint authority', 'new supply can be minted'],
    ['freeze_authority', 'freezeAuthority', 'freezeAuthority', 'Freeze authority', 'token accounts can be frozen'],
  ] as const) {
    const id = `${side}.${flag}`;
    const cg = t.info?.[cgField];
    const authority = t.mintState ? t.mintState[field] : undefined;
    if (authority === undefined) {
      // Neither RPC nor the fallback reported it: CoinGecko's yes/no is the only (weaker) evidence.
      out.push({
        id, side, label: `${label} (${who})`,
        status: cg === 'yes' ? flagStatus(flag, policy, t.role, t.trusted) : cg === 'no' ? 'pass' : t.role === 'buy' && !t.trusted ? missing : 'info',
        value: fact<string>(cg ?? null, t.infoSrc),
        detail: `${t.mintState ? `${srcName} did not report it` : 'Mint account could not be read'}; CoinGecko says ${cg ?? 'n/a'}.`,
      });
      continue;
    }
    out.push({
      id, side, label: `${label} (${who})`,
      status: authority ? flagStatus(flag, policy, t.role, t.trusted) : 'pass',
      value: fact<string>(authority ?? 'none', [...t.mintSrc, ...t.infoSrc]),
      threshold: `${flag} in ${policy.blockFlags.includes(flag) ? 'blockFlags' : policy.warnFlags.includes(flag) ? 'warnFlags' : 'no list'}`,
      detail: authority
        ? `Still set to ${authority} (per ${srcName}): ${meaning}${trustedNote}. CoinGecko: ${cg ?? 'n/a'}.`
        : `Not set (null) per ${srcName}. CoinGecko: ${cg ?? 'n/a'}.`,
    });
  }

  // --- Honeypot flag (CoinGecko). "unknown" from CoinGecko is common and informational; but if the token-info
  // call itself failed, the flag is unverified, and honeypot is a block flag → unknown (never ALLOW on a buy).
  {
    const hp = t.info?.isHoneypot ?? null;
    const infoMissing = t.info == null && !t.trusted;
    out.push({
      id: `${side}.honeypot`, side, label: `Honeypot flag (${who})`,
      status: hp === 'yes' ? flagStatus('honeypot', policy, t.role, t.trusted) : hp === 'no' ? 'pass' : infoMissing && t.role === 'buy' ? missing : 'info',
      value: fact<string>(hp ?? 'n/a', t.infoSrc),
      detail:
        hp === 'yes' ? 'CoinGecko flags this token as a honeypot (sells may fail).'
        : hp === 'no' ? 'CoinGecko: not a honeypot.'
        : infoMissing ? 'CoinGecko token info unavailable (request failed or token unknown): honeypot status unverified.'
        : t.trusted ? 'Trusted mint: not checked.'
        : 'CoinGecko has no honeypot verdict for this token (common; not counted).',
    });
  }

  // --- Token program and Token-2022 extensions (on-chain).
  if (t.mintState && t.mintState.program === 'other') {
    out.push({
      id: `${side}.token_program`, side, label: `Token program (${who})`, status: t.trusted ? 'info' : 'warn',
      value: fact<string>('unknown program', t.mintSrc), detail: 'Not an SPL Token or Token-2022 mint: TradeGuard cannot judge its transfer rules.',
    });
  } else if (t.mintState && t.mintState.extensionsKnown === false && t.mintState.program === 'spl-token-2022') {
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
      add('default_frozen', 'Default account state', st !== 'initialized', `New token accounts start ${st}.`, st);
    }
    if (ext.transferHook) {
      const pid = ext.transferHook.programId ?? null;
      add('transfer_hook', 'Transfer hook', !!pid, pid ? `Program ${pid} runs on every transfer and can make transfers fail.` : 'Extension present, no hook program.', pid ?? 'none');
    }
    if (ext.mintCloseAuthority) {
      const ca = ext.mintCloseAuthority.closeAuthority ?? null;
      add('mint_close_authority', 'Mint close authority', !!ca, ca ? `${ca} can close the mint account (once supply is 0) and re-create it.` : 'Extension present, close authority is null.', ca ?? 'none');
    }
    if (ext.transferFeeConfig) {
      // The newer fee activates at its epoch; until then the older one applies. Take the worse of both.
      const fee = Math.max(
        Number(ext.transferFeeConfig.newerTransferFee?.transferFeeBasisPoints ?? 0),
        Number(ext.transferFeeConfig.olderTransferFee?.transferFeeBasisPoints ?? 0),
      );
      const auth = ext.transferFeeConfig.transferFeeConfigAuthority;
      out.push({
        id: `${side}.transfer_fee`, side, label: `Transfer fee (${who})`,
        status: fee > policy.maxTransferFeeBps ? flagStatus('transfer_fee', policy, t.role, t.trusted) : 'pass',
        value: fact<number>(fee, t.mintSrc, { unit: 'bps', formula: 'max(older, newer transferFeeBasisPoints)' }),
        threshold: `≤ ${policy.maxTransferFeeBps} bps`,
        detail: `Every transfer pays up to ${fee} bps to the mint${auth ? `; the fee can be changed by ${auth}` : ''}. The quote may not include it.`,
      });
    }
    if (ext.pausableConfig) {
      const paused = !!ext.pausableConfig.paused;
      add('pausable', 'Pausable', true, `Token-2022 pausable${paused ? ' and currently PAUSED' : ''}: an authority can stop all transfers.`, paused ? 'paused' : 'pausable');
    }
    for (const [name, what] of [['scaledUiAmountConfig', 'scaled UI amount'], ['interestBearingConfig', 'interest-bearing']] as const) {
      if (!ext[name]) continue;
      out.push({
        id: `${side}.ui_amount_extension`, side, label: `UI amount ≠ raw amount (${who})`, status: t.trusted ? 'info' : 'warn',
        value: fact<string>(name, t.mintSrc),
        detail: `Token-2022 ${what} extension: displayed amounts and prices are scaled from raw amounts, so quote-vs-market math on raw amounts may be off. Not verified.`,
      });
    }
    out.push({
      id: `${side}.token_program`, side, label: `Token program (${who})`, status: 'info',
      value: fact<string>(prog, t.mintSrc),
      detail: prog === 'spl-token-2022' ? `Token-2022 with extensions: ${extNames.join(', ') || 'none'}.` : 'Classic SPL Token (no extensions).',
    });
  }

  // --- USD price: healthy-pool median vs CoinGecko token_price. Stale or inconsistent → unknown.
  {
    const pool = t.poolPriceUsd ?? null;
    const api = t.market?.priceUsd ?? null;
    const gap = pool && api ? (Math.abs(api - pool) / pool) * 10_000 : null;
    let status: CheckStatus = 'pass';
    let detail = '';
    if (pool && api) {
      if (gap! <= policy.warnDeviationBps) detail = `Pool median ${fmtPx(pool)} and CoinGecko token_price ${fmtPx(api)} agree (${fmtBps(gap)} apart).`;
      else if (gap! <= policy.maxDeviationBps) {
        status = 'info';
        detail = `CoinGecko token_price ${fmtPx(api)} is ${fmtBps(gap)} off the healthy-pool median ${fmtPx(pool)} (lagging aggregate); the pool median is used.`;
      } else {
        status = 'unknown';
        detail = `Pool median ${fmtPx(pool)} and CoinGecko token_price ${fmtPx(api)} disagree by ${fmtBps(gap)} (> ${policy.maxDeviationBps} bps): USD values are unreliable.`;
      }
    } else if (pool) detail = `Healthy-pool median ${fmtPx(pool)}; CoinGecko token_price unavailable.`;
    else {
      status = 'unknown';
      detail = api ? `Only CoinGecko token_price ${fmtPx(api)}; no healthy pool confirms it.` : 'No USD price from CoinGecko pools or token_price.';
    }
    out.push({
      id: `${side}.usd_price`, side, label: `USD price (${who})`, status,
      value: fact<number>(sig(pool ?? api, 8), [...t.poolsSrc, ...t.marketSrc], { unit: 'USD', formula: 'liquidity-weighted median of healthy pools; token_price as cross-check' }),
      threshold: `token_price within ${policy.maxDeviationBps} bps of the pool median`,
      detail,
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
  quoteAgeReason?: string;
  /** Quote's otherAmountThreshold vs the reference market rate (positive = worse). */
  worstCaseDeviationBps: number | null;
  /** Trades in the last 15 min in the reference pool (or the thinner token's healthy pools). */
  refTrades15m: number | null;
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
      value: fact<boolean>(!s.quoteMismatch, s.quoteSrc), detail: s.quoteMismatch ?? 'Mints, amount, swap mode and slippage match the request.',
    });
  }
  if (s.quoteAgeSlots !== undefined) {
    out.push({
      id: 'quote_age', side: 'pair', label: 'Supplied quote age',
      status: s.quoteAgeSlots == null ? 'unknown' : s.quoteAgeSlots > policy.maxQuoteAgeSlots ? 'warn' : 'pass',
      value: fact<number>(s.quoteAgeSlots, s.slotSrc ?? [], { unit: 'slots', formula: 'current slot − quote.contextSlot' }),
      threshold: `warn > ${policy.maxQuoteAgeSlots} slots`,
      detail: s.quoteAgeSlots == null ? `Quote age unknown (${s.quoteAgeReason ?? 'no contextSlot or current slot'}): a stale quote cannot be ruled out.` : `Quote is ${s.quoteAgeSlots} slots (~${(s.quoteAgeSlots * 0.4).toFixed(0)} s) old.`,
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
  // Worst case: the quote's otherAmountThreshold is the minimum the swap may fill at after slippage.
  {
    const w = s.worstCaseDeviationBps;
    out.push({
      id: 'worst_case_deviation', side: 'pair', label: 'Worst-case fill vs market (after slippage)',
      status: w == null ? 'unknown' : w > policy.maxWorstCaseDeviationBps ? 'block' : w > policy.maxDeviationBps ? 'warn' : 'pass',
      value: fact<number>(round(w, 1), [...s.quoteSrc, ...s.refSrc], { unit: 'bps', formula: '(market_rate − otherAmountThreshold / amount_in) / market_rate × 10⁴' }),
      threshold: `warn > ${policy.maxDeviationBps} bps, block > ${policy.maxWorstCaseDeviationBps} bps`,
      detail: w == null ? 'Quote has no otherAmountThreshold (minimum output): the worst-case fill is unknown.' : `If the swap fills at the quote's minimum output it gets ${fmtBps(w)} less than the market.`,
    });
  }
  // Freshness of the reference: CoinGecko gives no price timestamp, so recent trades in the reference pool(s) are the signal.
  {
    const n = s.refTrades15m;
    out.push({
      id: 'reference_freshness', side: 'pair', label: 'Reference price freshness',
      status: n == null || n <= 0 ? 'unknown' : 'pass',
      value: fact<number>(n, s.refSrc, { unit: 'trades in 15 min', formula: s.refKind === 'pair_pool' ? 'reference pool transactions.m15 (buys + sells)' : 'min over both tokens of healthy-pool transactions.m15' }),
      threshold: '≥ 1 trade in the last 15 min',
      detail: n == null ? 'No pool activity data: the reference price may be stale.' : n <= 0 ? 'No trades in the last 15 minutes: the reference price may be stale.' : `${n} trades in the last 15 minutes.`,
    });
  }
  if (s.refKind === 'pair_pool' && s.crossDeviationBps != null) {
    const gapLimit = policy.maxDeviationBps;
    const big = s.refGapBps != null && Math.abs(s.refGapBps) > gapLimit;
    out.push({
      id: 'reference_agreement', side: 'pair', label: 'Pair pool vs USD cross rate',
      status: big ? 'warn' : 'info',
      value: fact<number>(round(s.refGapBps, 1), [...s.refSrc, ...s.priceSrc], { unit: 'bps', formula: '(pool_rate − usd_cross_rate) / usd_cross_rate × 10⁴' }),
      threshold: `warn if |gap| > ${gapLimit} bps (policy maxDeviationBps)`,
      detail: `Against the tokens' USD prices the quote deviates ${fmtBps(s.crossDeviationBps)}.${big ? ' The direct pool and the broader market disagree: one pool may be pushed or data is stale.' : ''}`,
    });
  }
  // Both figures are needed: Jupiter's keyless quote often reports 0, so without the liquidity estimate impact is unknown.
  const imp = s.estImpactBps == null ? null : Math.max(s.jupImpactBps ?? 0, s.estImpactBps);
  out.push({
    id: 'price_impact', side: 'pair', label: 'Price impact',
    status: imp == null ? 'unknown' : imp > policy.maxImpactBps ? 'block' : imp > policy.warnImpactBps ? 'warn' : 'pass',
    value: fact<number>(round(imp, 1), [...s.quoteSrc, ...s.liqSrc], { unit: 'bps', formula: 'max(Jupiter priceImpactPct, x / (L/2 + x)) with x = trade USD, L = routable liquidity of the thinner token' }),
    threshold: `warn > ${policy.warnImpactBps} bps, block > ${policy.maxImpactBps} bps`,
    detail: s.estImpactBps == null
      ? `Jupiter: ${fmtBps(s.jupImpactBps)}; no liquidity estimate (trade USD value or pool liquidity unavailable), so impact is unverified.`
      : `Jupiter: ${fmtBps(s.jupImpactBps)}; liquidity estimate${s.estImpactSide ? ` (${s.estImpactSide})` : ''}: ${fmtBps(s.estImpactBps)}.`,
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
