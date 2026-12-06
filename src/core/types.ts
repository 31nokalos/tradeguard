// Shared types. Everything TradeGuard reports is either a fetched fact with a source
// or a computed value whose inputs are listed, so a decision can be audited line by line.

export type Verdict = 'ALLOW' | 'WARN' | 'BLOCK';
export type CheckStatus = 'pass' | 'warn' | 'block' | 'unknown' | 'info';

/** One upstream response that a decision relied on. */
export interface SourceRef {
  id: string; // short id, e.g. "s3", referenced by checks and facts
  provider: 'coingecko' | 'jupiter' | 'solana-rpc';
  /** Endpoint without secrets, e.g. "GET https://api.coingecko.com/api/v3/onchain/…" or "RPC getMultipleAccounts". */
  endpoint: string;
  fetchedAt: string; // ISO timestamp of the upstream response (cache hits keep the original time)
  cached: boolean;
  status: number | 'error';
  error?: string;
}

/** A number with where it came from. `sources` are SourceRef ids; `formula` is set for computed values. */
export interface Fact<T = number> {
  value: T | null;
  unit?: string;
  sources: string[];
  formula?: string;
  note?: string;
}

export interface Check {
  id: string;
  label: string;
  status: CheckStatus;
  /** Which token the check is about, if any ("in" / "out"). */
  side?: 'in' | 'out' | 'pair';
  value: Fact<number | string | boolean>;
  threshold?: string;
  detail: string;
}

export interface MintState {
  mint: string;
  program: 'spl-token' | 'spl-token-2022' | 'other';
  decimals: number;
  supply: string;
  /** null = revoked; undefined = unknown (the source did not report it). */
  mintAuthority: string | null | undefined;
  freezeAuthority: string | null | undefined;
  /** Where this state came from: the mint account via Solana RPC, or Jupiter's token API (fallback). */
  source?: 'rpc' | 'jupiter';
  /** Token-2022 extensions by name with their parsed state. */
  extensions: Record<string, any>;
  /** false when the state came from a fallback source that does not expose Token-2022 extensions. */
  extensionsKnown?: boolean;
}

export interface TokenInfoCG {
  symbol: string | null;
  name: string | null;
  mintAuthority: 'yes' | 'no' | 'unknown';
  freezeAuthority: 'yes' | 'no' | 'unknown';
  isHoneypot: 'yes' | 'no' | 'unknown';
  gtScore: number | null;
  gtVerified: boolean | null;
  top10HolderPct: number | null;
  holderCount: number | null;
  holdersUpdatedAt: string | null;
  coingeckoCoinId: string | null;
}

export interface PoolCG {
  address: string;
  name: string;
  dex: string;
  baseMint: string;
  quoteMint: string;
  baseSymbol?: string;
  quoteSymbol?: string;
  baseDecimals?: number;
  quoteDecimals?: number;
  reserveUsd: number;
  volumeH24Usd: number;
  txH24: number;
  /** Trades in the last 15 min / 1 h: freshness signal for the pool's price. */
  txM15: number;
  txH1: number;
  uniqueTradersH24: number;
  createdAt: string | null;
  basePriceUsd: number | null;
  quotePriceUsd: number | null;
  /** Price of the base token in units of the quote token (CoinGecko "base_token_price_quote_token"). */
  basePriceInQuote: number | null;
}

export interface TokenMarketCG {
  priceUsd: number | null;
  volumeH24Usd: number | null;
  marketCapUsd: number | null;
  totalReserveUsd: number | null;
}

export interface JupiterQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold?: string;
  swapMode?: string;
  slippageBps?: number;
  priceImpactPct?: string;
  routePlan?: Array<{ swapInfo: { ammKey: string; label?: string; inputMint: string; outputMint: string; inAmount: string; outAmount: string }; percent: number }>;
  contextSlot?: number;
  [k: string]: unknown;
}

export interface SwapRequest {
  inputMint: string;
  outputMint: string;
  amount: string; // raw base units of the input token
  slippageBps: number;
  quote?: JupiterQuote;
  /** Free-text label from the calling agent (strategy name, intent). Logged, never used for the decision. */
  agentNote?: string;
}

export interface TokenSummary {
  mint: string;
  symbol: string | null;
  decimals: number | null;
  trusted: boolean;
  priceUsd: Fact;
}

export interface Decision {
  id: string;
  kind: 'check_swap' | 'token_risk';
  createdAt: string;
  verdict: Verdict;
  /** One line per non-passing check, most severe first. */
  reasons: string[];
  request: Omit<SwapRequest, 'quote'> & { quoteProvided: boolean } | { mint: string };
  tokens: { in?: TokenSummary; out?: TokenSummary; token?: TokenSummary };
  /** Headline numbers for quick reading (all also appear in checks). */
  summary: Record<string, Fact<number | string | null>>;
  checks: Check[];
  sources: SourceRef[];
  policy: { name: string; hash: string };
  route?: { labels: string[]; pools: string[]; contextSlot: number | null };
  /** The exact quote that was checked and its SHA-256 (canonical JSON). Execute this quote, nothing else. */
  quote?: JupiterQuote;
  quoteHash?: string;
  /** Hash chain over the decision log (local JSONL / memory): hash of the previous record and of this one. */
  prevHash?: string;
  hash?: string;
  durationMs: number;
  version: string;
}
